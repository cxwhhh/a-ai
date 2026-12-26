import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { data, load } from "../../../tests/fixtures/agent-runtime.mjs";

const { Verifier } = load("packages/verifier/src/verify.ts");
const { workspaceVerification } = load("packages/verifier/src/workspace.ts");
const { hashFileBytes } = load("packages/workspace/src/file-fingerprint.ts");
const call = (name, args, id = name) => ({ name, id, arguments: JSON.stringify(args) });
const result = (extra = {}) => ({ content: JSON.stringify({ exitCode: 0, ...extra }) });
const write = (v, p, content = "print(1)") => {
  mkdirSync(path.dirname(path.join(data, p)), { recursive: true });
  writeFileSync(path.join(data, p), content);
  v.observe(call("write_file", { path: p, content }), result());
};

test("执行证据按真实目录和完整脚本参数核验，标题、打印、命令参数都不能代替执行", () => {
  const v = new Verifier(3, workspaceVerification(data));
  write(v, "one/a.py");
  write(v, "two/a.py");
  for (const command of ['echo "python one/a.py"', "python other.py one/a.py", "python one/a.py || true", "python -c 'print(1)'"]) {
    v.observe(call("run_command", { command }), result());
  }
  v.observe(call("run_python", { code: 'print("a.py")' }), result());
  assert.equal(v.snapshot().verified.length, 0);
  v.observe(call("run_command", { command: 'python3 "./a.py"', cwd: "two" }, "exact"), result({ ranIn: "one" }));
  const state = v.snapshot();
  assert.deepEqual(state.unverified, ["two/a.py"]);
  const e = state.verified[0];
  assert.equal(e.targetPath, "one/a.py");
  assert.equal(e.verifiedHash, hashFileBytes(Buffer.from("print(1)")));
  assert.equal(e.verifierCallId, "exact");
  assert.equal(e.scope, "exact-path");
  e.targetPath = "forged";
  assert.equal(v.snapshot().verified[0].targetPath, "one/a.py");
});

test("文件再次编辑、执行中变化、验证后删除都撤销旧证据", () => {
  const v = new Verifier(4, workspaceVerification(data));
  const p = "versions/a.py";
  const command = call("run_command", { command: "python versions/a.py" });
  write(v, p);
  v.observe(command, result());
  assert.equal(v.snapshot().verified.length, 1);
  writeFileSync(path.join(data, p), "print(2)");
  v.observe(call("edit_file", { path: p }), result());
  assert.equal(v.snapshot().verified.length, 0);
  v.begin(command);
  writeFileSync(path.join(data, p), "print(3)");
  v.observe(command, result());
  assert.deepEqual(v.snapshot().unverified, [p]);
  v.begin(command);
  v.observe(command, result());
  assert.equal(v.snapshot().verified[0].verifiedHash, hashFileBytes(Buffer.from("print(3)")));
  unlinkSync(path.join(data, p));
  assert.equal(v.check()?.feedback.kind, "unverified");
  v.observe(command, result());
  assert.equal(v.snapshot().verified.length, 0);
});

test("后台验证绑定启动时的文件版本，等待期间的修改不能被迟到回执覆盖", () => {
  const v = new Verifier(3, workspaceVerification(data));
  const p = "background/task.py";
  write(v, p);
  const job = call("run_command", { command: "python task.py" }, "original");
  v.begin(job);
  v.observe(job, result({ terminal_id: "id", status: "running", ranIn: "background" }));
  assert.deepEqual(v.snapshot().pending, ["id"]);
  write(v, p, "print(4)");
  v.observe(call("read_terminal", { terminal_id: "id" }), result({ terminal_id: "id", status: "completed" }));
  assert.deepEqual(v.snapshot(), { verified: [], unverified: [p], pending: [] });
  v.observe(job, result({ terminal_id: "id2", status: "running", ranIn: "background" }));
  v.observe(call("read_terminal", { terminal_id: "id2" }), result({ terminal_id: "id2", status: "completed" }));
  assert.equal(v.snapshot().verified[0].verifierCallId, "original");
});

test("pytest 只按指定测试目录记录套件证据，保留普通模块和其他目录", () => {
  const v = new Verifier(3);
  for (const p of ["tests/test_a.py", "tests/a.py", "other/test_a.py"]) {
    v.observe(call("edit_file", { path: p }), result());
  }
  v.observe(call("run_command", { command: "pytest --collect-only tests" }), result());
  assert.equal(v.snapshot().verified.length, 0);
  v.observe(call("run_command", { command: "python -m pytest -q tests" }), result());
  assert.deepEqual(v.snapshot().unverified, ["tests/a.py", "other/test_a.py"]);
  assert.equal(v.snapshot().verified[0].scope, "test-suite");
});

test("仅完整内联代码产生证据，兼容先运行再保存和无磁盘上下文", () => {
  const v = new Verifier(3);
  v.observe(call("run_python", { code: "print(2)" }, "before"), result());
  v.observe(call("create_artifact", { title: "脚本", kind: "code", language: "python", content: "print(2)" }), result());
  assert.equal(v.snapshot().verified[0].scope, "inline-code");
  assert.equal(v.snapshot().verified[0].verifierCallId, "before");
  const real = new Verifier(3, workspaceVerification(data));
  write(real, "inline.py", "print(5)");
  real.observe(call("run_python", { code: 'print("inline.py")' }), result());
  assert.equal(real.snapshot().verified.length, 0);
  real.observe(call("run_python", { code: "print(5)" }), result());
  assert.equal(real.snapshot().verified[0].scope, "inline-code");
});

test("内联全文保留 Python 缩进，未落盘的标题和临时目录不能冒充工作区文件", () => {
  const v = new Verifier(3, workspaceVerification(data));
  v.observe(call("run_python", { code: "print(1)" }), result());
  write(v, "indent.py", "  print(1)");
  assert.deepEqual(v.snapshot().unverified, ["indent.py"]);
  write(v, "临时目录/example.py", "print(2)");
  v.observe(call("run_command", { command: "python example.py" }), result({ ranIn: "临时目录" }));
  assert.equal(v.snapshot().verified.length, 0);
  const read = [];
  const noFile = new Verifier(3, { hashFile(key) { read.push(key); return "hash"; } });
  noFile.observe(call("create_artifact", { title: "example.py", kind: "code", language: "python", content: "print(3)" }), result());
  noFile.observe(call("run_command", { command: "python example.py" }), result());
  assert.deepEqual(noFile.snapshot().unverified, ["example.py"]);
  assert.deepEqual(read, []);
});
