import { test, before } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdirSync, symlinkSync } from "node:fs";
import { data, db, load } from "../../../tests/fixtures/agent-runtime.mjs";

process.env.A_SANDBOX = process.platform === "darwin" ? "seatbelt" : "local";
process.env.A_SANDBOX_DIRS = "";
const { prepare } = load("packages/tool-runtime/src/validate.ts");
const command = prepare(load("packages/tools/src/run-command.ts").runCommand);
const { getEnvironment } = load("packages/tools/src/get-environment.ts");
const { readTerminal } = load("packages/tools/src/terminals.ts");
const { TerminalOutput, diagnose } = load("packages/terminal-runtime/src/output.ts");
const { inferStatus } = load("packages/protocol/src/lib/shared.ts");
const { CallGuard } = load("packages/agent-loop/src/guard.ts");
const { Verifier } = load("packages/verifier/src/verify.ts");
const workspace = path.join(data, "terminal");
const ctx = { workspace, sessionId: "term", userId: "u", confirm: async () => true };
const run = async (cmd, args = {}) => JSON.parse((await command.run({ command: cmd, ...args }, ctx)).content);
const call = (cmd, extra) => ({ name: "run_command", arguments: JSON.stringify({ command: cmd, ...extra }) });
const unix = process.platform === "win32" ? { skip: "真实 Bash 在 Linux/macOS 验证" } : {};

before(() => {
  mkdirSync(path.join(workspace, "a b"), { recursive: true });
  db().exec("INSERT INTO sessions(id,user_id,title,created_at,updated_at) VALUES('term','u','test',1,1)");
});

test("真实 Bash：显式 cwd 不污染旧目录，管道前段失败不会报成功", unix, async () => {
  assert.equal((await run("cd 'a b'")).cwd, "a b");
  const result = await run("pwd", { cwd: "." });
  assert.equal(result.ranIn, ".");
  assert.match(result.output, /\/terminal$/);
  assert.equal((await run("pwd")).ranIn, "a b");
  assert.equal((await run("false | tail -n 1")).exitCode, 1);
  assert.equal((await run("git --version")).exitCode, 0);
  assert.equal((await run("cd ..")).cwd, ".");
});

test("未知参数、越界目录、目录软链和后台模式在启动前被拒绝", unix, async () => {
  await assert.rejects(run("pwd", { workdir: "." }), /不认识的参数/);
  await assert.rejects(run("pwd", { cwd: ".." }), /超出/);
  symlinkSync(data, path.join(workspace, "outside"));
  await assert.rejects(run("pwd", { cwd: "outside" }), /超出/);
  await assert.rejects(run("pwd", { mode: "background" }), /Docker/);
  await assert.rejects(run("pwd", { tty: true }), /仅用于后台/);
  assert.equal((await run("pwd", { description: "旧参数" })).exitCode, 0);
});

test("真实 Bash：程序发现不执行输入，非零、超时、拒绝互相独立", unix, async () => {
  const env = JSON.parse((await getEnvironment.run({ tools: ["bash", "aai_no_such_tool"] }, ctx)).content);
  assert.equal(env.tools.bash, true);
  assert.equal(env.tools.aai_no_such_tool, false);
  await assert.rejects(getEnvironment.run({ tools: ["bash; pwd"] }, ctx), /程序名/);
  assert.equal((await run("aai_no_such_command")).error_kind, "command_not_found");
  assert.equal((await run("sleep 3", { timeout_ms: 1000 })).timedOut, true);
  assert.equal(JSON.parse((await command.run({ command: "pwd" }, { ...ctx, confirm: async () => false })).content).denied, true);
});

test("长日志中间的错误可检索分页，跨账号、跨对话和过期读取均拒绝", unix, async () => {
  const result = await run("printf '%05000d关键错误%09000d' 1 2");
  assert.equal(result.truncated, true);
  assert.ok(result.log_id);
  assert.doesNotMatch(result.output, /关键错误/);
  const args = { log_id: result.log_id, search: "关键错误", limit: 4 };
  const first = JSON.parse((await readTerminal.run(args, ctx)).content);
  assert.equal(first.output, "关键错误");
  const next = JSON.parse((await readTerminal.run({ log_id: result.log_id, cursor: first.next_cursor, limit: 2 }, ctx)).content);
  assert.equal(next.output, "00");
  await assert.rejects(readTerminal.run(args, { ...ctx, userId: "other" }), /不可用/);
  await assert.rejects(readTerminal.run(args, { ...ctx, sessionId: "other" }), /不可用/);
  db().prepare("UPDATE terminal_logs SET created_at=0 WHERE id=?").run(result.log_id);
  await assert.rejects(readTerminal.run(args, ctx), /不可用/);
});

test("超额日志只留有界正文和末尾，报告缺失字符", () => {
  const out = new TerminalOutput();
  out.push("x".repeat(2 * 1024 * 1024));
  out.push("末尾");
  assert.equal(out.page({}).log_dropped_chars, 2);
  assert.ok(out.text().endsWith("末尾"));
  assert.throws(() => out.page({ cursor: -1 }), /cursor/);
  assert.throws(() => out.page({ limit: 9000 }), /limit/);
});

test("摘要中间被省略的首条诊断随失败结果返回", unix, async () => {
  const r = await run("printf '%04000dModuleNotFoundError: example%09000d' 1 2; exit 1");
  assert.equal(r.error_kind, "dependency_missing");
  assert.match(r.error_excerpt, /ModuleNotFoundError/);
  assert.doesNotMatch(r.output, /ModuleNotFoundError/);
});

test("诊断依据错误证据，成功输出中提到 error 不能算失败", () => {
  for (const [text, kind] of [["No space left", "disk_full"], ["EROFS", "readonly_filesystem"], ["ModuleNotFoundError", "dependency_missing"],
    ["EADDRINUSE", "port_in_use"], ["out of memory", "out_of_memory"], ["ENOTFOUND", "network_disabled"], ["EACCES", "permission_denied"]]) {
    assert.equal(diagnose("test", 1, false, text, false), kind);
    assert.equal(diagnose("test", 0, false, text, false), undefined);
  }
});

test("终端失败保留 JSON，换目的不重置，修复后可复测，拒绝仍保留", () => {
  const guard = new CallGuard();
  const task = call("pnpm test");
  const failure = { content: '{"exitCode":1}', status: "error" };
  for (let i = 0; i < 2; i++) assert.equal(JSON.parse(guard.after(task, failure).content).exitCode, 1);
  assert.ok(guard.before(call("pnpm test", { purpose: "再试" })));
  guard.after(call("pnpm build"), { status: "denied" });
  guard.after({ name: "edit_file" }, { status: "ok" });
  assert.equal(guard.before(task), null);
  assert.ok(guard.before(call("pnpm build")));
});

test("构建和测试分开追踪，普通查询不触发修复", () => {
  for (const cmd of ["node --test", "pnpm test", "npm run build", "go test ./...", "cargo check", "mvn test", "tsc --noEmit", "ctest", "bash -n x.sh"]) {
    const v = new Verifier(3);
    v.observe(call(cmd), { content: '{"exitCode":1}' });
    v.observe(call("pnpm typecheck"), { content: '{"exitCode":0}' });
    assert.equal(v.check()?.feedback.kind, "retry", cmd);
    v.observe(call(cmd), { content: '{"exitCode":0}' });
    assert.equal(v.check(), null);
  }
  for (const cmd of ["echo npm test", "git status", "node --version", "python3 -m pip list", "grep x y"]) {
    const v = new Verifier(3);
    v.observe(call(cmd), { content: '{"exitCode":1}' });
    assert.equal(v.check(), null, cmd);
  }
});

test("后台启动不算验证成功，回读终态后才结算", () => {
  const v = new Verifier(3);
  const content = '{"terminal_id":"job","status":"running","exitCode":null}';
  assert.equal(inferStatus(content).status, "running");
  v.observe(call("npm test"), { content });
  assert.match(v.check().content, /read_terminal/);
  v.observe({ name: "read_terminal", arguments: '{"terminal_id":"job"}' }, { content: '{"terminal_id":"job","status":"completed","exitCode":0}' });
  assert.equal(v.check(), null);
});
