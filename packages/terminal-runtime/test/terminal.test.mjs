import { test, before } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { existsSync, mkdirSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { data, db, load } from "../../../tests/fixtures/agent-runtime.mjs";

process.env.A_SANDBOX = process.platform === "darwin" ? "seatbelt" : "local";
process.env.A_SANDBOX_DIRS = "";
process.env.A_SANDBOX_NETWORK = "0";
const { prepare } = load("packages/tool-runtime/src/validate.ts");
const command = prepare(load("packages/tools/src/run-command.ts").runCommand);
const { getEnvironment } = load("packages/tools/src/get-environment.ts");
const { runPython } = load("packages/tools/src/run-python.ts");
const sandbox = load("packages/sandbox/src/sandbox.ts");
const { readTerminal, listTerminalLogs } = load("packages/tools/src/terminals.ts");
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
  const failure = await run("aai_no_such_command");
  assert.equal(failure.error_kind, "command_not_found");
  assert.match(failure.note, /get_environment/);
  assert.equal((await run("sleep 3", { timeout_ms: 1000 })).timedOut, true);
  assert.equal(JSON.parse((await command.run({ command: "pwd" }, { ...ctx, confirm: async () => false })).content).denied, true);
});

test("长日志中间的错误可检索分页，跨账号、跨对话和过期读取均拒绝", unix, async () => {
  const result = await run("printf '%05000d关键错误%09000d' 1 2");
  assert.equal(result.truncated, true);
  assert.ok(result.log_id);
  assert.doesNotMatch(result.output, /关键错误/);
  const logs = async owner => JSON.parse((await listTerminalLogs.run({}, owner)).content).logs;
  assert.equal((await logs(ctx))[0].log_id, result.log_id);
  assert.equal((await logs(ctx))[0].final_status, "completed");
  assert.deepEqual(await logs({ ...ctx, userId: "other" }), []);
  const args = { log_id: result.log_id, search: "关键错误", limit: 4 };
  const first = JSON.parse((await readTerminal.run(args, ctx)).content);
  assert.equal(first.output, "关键错误");
  const next = JSON.parse((await readTerminal.run({ log_id: result.log_id, cursor: first.next_cursor, limit: 2 }, ctx)).content);
  assert.equal(next.output, "00");
  await assert.rejects(readTerminal.run(args, { ...ctx, userId: "other" }), /不可用/);
  await assert.rejects(readTerminal.run(args, { ...ctx, sessionId: "other" }), /不可用/);
  db().prepare("UPDATE terminal_logs SET created_at=0 WHERE id=?").run(result.log_id);
  assert.ok(!(await logs(ctx)).some(item => item.log_id === result.log_id));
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

test("项目清单只认普通文件，不跟随软链，多个管理器不自动选择", unix, async () => {
  const { inspectProject } = load("packages/tools/src/inspect-project.ts");
  const dir = path.join(workspace, "markers");
  mkdirSync(dir);
  writeFileSync(path.join(dir, "pnpm-lock.yaml"), "示例正文不应出现");
  writeFileSync(path.join(dir, "package-lock.json"), "");
  symlinkSync(path.join(dir, "pnpm-lock.yaml"), path.join(dir, "Cargo.toml"));
  const { content } = await inspectProject.run({}, { ...ctx, workspace: dir });
  assert.doesNotMatch(content, /示例正文|Cargo/);
  assert.deepEqual(JSON.parse(content).candidates, ["npm", "pnpm"]);
  assert.equal(JSON.parse(content).conflict, true);
});

test("拒绝操作后修改用途或等待预算不能重复提交", () => {
  for (const name of ["file_op", "http_request", "write_stdin"]) {
    const guard = new CallGuard();
    guard.after({ name, arguments: '{"purpose":"一次"}' }, { status: "denied" });
    const args = name === "write_stdin" ? { wait_ms: 200 } : {};
    assert.match(guard.before({ name, arguments: JSON.stringify({ ...args, purpose: "两次" }) }), /拒绝/);
  }
});

test("预加载只用当前用户任务与后台参数，忽略工具正文与过往轮次", () => {
  const { suggestedTools } = load("packages/tool-runtime/src/selection.ts");
  const user = content => ({ role: "user", content });
  const tools = suggestedTools([user("生成 Word"), user("项目构建，查看终端日志"),
    { role: "tool", content: "制作饼图" }, { role: "assistant", toolCalls: [call("bash", { mode: "background", tty: true })] }]);
  assert.deepEqual([...tools].sort(), ["inspect_project", "list_terminal_logs", "list_terminals", "stop_terminal", "write_stdin"]);
  assert.deepEqual([...suggestedTools([user("分析 a.csv 绘制柱状图")])].sort(), ["make_chart", "query_data"]);
});

test("按需工具显式加载也要过滤本轮禁用项", async () => {
  const { makeLoadTools } = load("packages/tool-runtime/src/load-tools.ts");
  const loader = makeLoadTools(() => ["inspect_project", "write_stdin"].map(name => ({ spec: { name } })));
  const state = { ...ctx, disabledTools: { write_stdin: "后台关闭" } };
  await assert.rejects(loader.run({ names: ["write_stdin"] }, state), /不能按需加载|禁用原因/);
  const result = await loader.run({ names: ["inspect_project", "write_stdin"] }, state);
  assert.deepEqual(JSON.parse(result.content).loaded, ["inspect_project"]);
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

test("终端观测或输入失败不结算进程，允许同一 ID 继续报告真实终态", () => {
  for (const name of ["read_terminal", "write_stdin", "stop_terminal"]) {
    const v = new Verifier(4);
    const read = { name: "read_terminal", arguments: '{"terminal_id":"job"}' };
    v.observe(call("npm test"), { content: '{"terminal_id":"job","status":"running","exitCode":null}' });
    v.observe({ ...read, name }, { isError: true, content: "参数错误" });
    v.observe(read, { content: "无效响应" });
    v.observe(read, { content: '{"terminal_id":"other","status":"completed","exitCode":0}' });
    assert.match(v.check().content, /read_terminal/);
    v.observe(read, { content: '{"terminal_id":"job","status":"completed","exitCode":0}' });
    assert.equal(v.check(), null);
  }
});

test("后台进程失败与超时仍由验证器报告，停止和取消不冒充测试通过", () => {
  for (const status of ["failed", "timeout", "cancelled"]) {
    const v = new Verifier(3);
    v.observe(call("npm test"), { content: '{"terminal_id":"job","status":"running","exitCode":null}' });
    v.observe({ name: "read_terminal", arguments: '{"terminal_id":"job"}' }, {
      content: JSON.stringify({ terminal_id: "job", status, exitCode: null, timedOut: status === "timeout" }),
    });
    if (status === "cancelled") assert.equal(v.check(), null);
    else assert.match(v.check().content, /超时|退出码/);
  }
});

test("晚到的停止回执根据原进程退出码结算", () => {
  const v = new Verifier(3);
  v.observe(call("npm test"), { content: '{"terminal_id":"job","status":"running","exitCode":null}' });
  v.observe({ name: "stop_terminal", arguments: '{"terminal_id":"job"}' }, {
    content: '{"terminal_id":"job","stopped":true,"status":"failed","final_status":"failed","exitCode":2}',
  });
  assert.match(v.check().content, /退出码 2/);
});

test("跨工具共享工作区内的会话目录，显式目录与其他会话互不污染", unix, async () => {
  const dir = "a b";
  writeFileSync(path.join(workspace, dir, "probe_sample.py"), "value = 42\n");
  await run("cd 'a b'");
  const env = JSON.parse((await getEnvironment.run({ tools: ["bash"] }, ctx)).content);
  assert.equal(path.basename(env.cwd), dir);
  assert.equal(JSON.parse((await getEnvironment.run({ cwd: "." }, ctx)).content).ranIn, ".");
  const python = async (args) => JSON.parse((await runPython.run(args, ctx)).content);
  const result = await python({ code: "import probe_sample; print(probe_sample.value)" });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout.trim(), "42");
  assert.equal(result.ranIn, dir);
  assert.equal((await python({ cwd: ".", code: "print(1)" })).ranIn, ".");
  await assert.rejects(python({ cwd: "..", code: "print(1)" }), /授权|工作区/);
  assert.equal((await run("pwd")).ranIn, dir);
  const other = JSON.parse((await getEnvironment.run({}, { ...ctx, sessionId: "other" })).content);
  assert.equal(path.basename(other.cwd), path.basename(workspace));
  await run("cd ..");
});

test("失效目录不会让待写入文件静默落入根目录", unix, async () => {
  mkdirSync(path.join(workspace, "vanished"));
  await run("cd vanished");
  rmdirSync(path.join(workspace, "vanished"));
  await assert.rejects(run("touch wrong-place"), /已失效/);
  assert.equal(existsSync(path.join(workspace, "wrong-place")), false);
  assert.equal((await run("pwd")).ranIn, ".");
});

test("目录回执跨块传输时不截断目录名或泄露标记", unix, async (t) => {
  t.mock.method(sandbox, "runInSandbox", async (opts) => {
    opts.onData("out", "ok\n\x1eA_");
    opts.onData("out", "AI_CWD:" + workspace + "/a");
    opts.onData("out", " b\n");
    return { code: 0, timedOut: false };
  });
  const result = JSON.parse((await command.run({ command: "pwd" }, { ...ctx, sessionId: "split" })).content);
  assert.equal(result.output, "ok");
  assert.equal(result.cwd, "a b");
});

test("程序发现只检查路径，受控版本命令的真实结果决定可用性", unix, async () => {
  const bin = path.join(workspace, ".local/bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, "aai_probe"), "#!/bin/bash\ntouch executed\necho ENOTFOUND >&2\nexit 1\n", { mode: 0o755 });
  const probe = async () => JSON.parse((await getEnvironment.run({ tools: ["aai_probe", "nothing_here", "git"] }, ctx)).content);
  const first = await probe();
  assert.equal(first.tools.aai_probe, true);
  assert.equal(first.capabilities.aai_probe.status, "unknown");
  assert.equal(first.capabilities.aai_probe.readonlyPath, false);
  assert.equal(first.capabilities.nothing_here.status, "missing");
  assert.equal((await run("test ! -f executed")).exitCode, 0);
  await run("git --version");
  assert.equal((await probe()).capabilities.git.status, "available");
  const failed = await run("aai_probe --version");
  assert.equal(failed.exitCode, 1);
  assert.doesNotMatch(failed.note ?? "", /Docker/);
  assert.equal((await probe()).capabilities.aai_probe.status, process.platform === "darwin" ? "restricted" : "broken");
  const other = JSON.parse((await getEnvironment.run({ tools: ["git"] }, { ...ctx, sessionId: "other" })).content);
  assert.equal(other.capabilities.git.status, "unknown");
});

test("Seatbelt 启动异常保留故障层级和退出码，网络诊断区分后端", async (t) => {
  t.mock.method(sandbox, "runInSandbox", async (opts) => {
    opts.onData("err", "sandbox-exec: sandbox_apply: Operation not permitted");
    return { code: 71, timedOut: false };
  });
  await assert.rejects(getEnvironment.run({}, ctx), /Seatbelt.*71/);
  assert.equal(diagnose("pwd", 71, false, "sandbox-exec: sandbox_apply: Operation not permitted", false), "sandbox_error");
  for (const mode of ["docker", "seatbelt", "bwrap", "local"]) {
    const note = sandbox.networkHint("ENOTFOUND", { ...sandbox.sandboxInfo(), mode, network: false });
    if (mode === "docker") assert.match(note, /Docker/);
    if (mode === "seatbelt") assert.match(note, /Seatbelt/);
    if (mode === "bwrap") assert.match(note, /Bubblewrap/);
    if (mode === "local") assert.equal(note, undefined);
  }

  // 验证 bwrap 参数构造：只读挂载运行时、断网 --unshare-net、屏蔽敏感目录、可选 seccomp fd，且不挂载 DATA_DIR
  const existing = new Set(["/usr", "/bin", "/lib", "/etc/ssl", "/etc/resolv.conf", "/data/ro", "/data/ro/.ssh", "/data/rw"]);
  const bwrapNetOff = sandbox.bwrapArgs("/ws/session-1", {
    mode: "bwrap", isolated: true, network: false,
    dirs: [{ path: "/data/ro", mode: "ro" }, { path: "/data/rw", mode: "rw" }],
    warnings: [],
  }, { cwd: "/ws/session-1", script: "echo hi", existingPaths: (p) => existing.has(p), seccompFd: 3 });
  assert.ok(bwrapNetOff.includes("--unshare-net"));
  assert.ok(bwrapNetOff.includes("--unshare-pid"));
  assert.ok(bwrapNetOff.includes("--die-with-parent"));
  assert.ok(bwrapNetOff.includes("--new-session"));
  assert.ok(bwrapNetOff.includes("--seccomp"));
  assert.ok(!bwrapNetOff.includes("/etc/resolv.conf"));
  assert.ok(bwrapNetOff.some((v, i) => v === "--ro-bind" && bwrapNetOff[i + 1] === "/data/ro"));
  assert.ok(bwrapNetOff.some((v, i) => v === "--bind" && bwrapNetOff[i + 1] === "/data/rw"));
  assert.ok(bwrapNetOff.some((v, i) => v === "--tmpfs" && bwrapNetOff[i + 1] === "/data/ro/.ssh"));

  const bwrapNetOn = sandbox.bwrapArgs("/ws/session-1", {
    mode: "bwrap", isolated: true, network: true, dirs: [{ path: "/data/ro", mode: "ro" }], warnings: [],
  }, { cwd: "/ws/session-1", script: "curl https://example.com", existingPaths: (p) => existing.has(p) });
  assert.ok(!bwrapNetOn.includes("--unshare-net"));
  assert.ok(bwrapNetOn.includes("/etc/resolv.conf"));

  const bwrapIsolated = sandbox.bwrapArgs("/ws/copy", {
    mode: "bwrap", isolated: true, network: true, dirs: [{ path: "/data/rw", mode: "rw" }], warnings: [],
  }, { cwd: "/ws/copy", script: "npm test", isolatedWorkspace: true, existingPaths: (p) => existing.has(p) });
  assert.ok(bwrapIsolated.includes("--unshare-net"));
  assert.ok(!bwrapIsolated.includes("/data/rw"));

  // get_environment 返回明确区分沙箱网络与宿主联网工具的字段
  t.mock.method(sandbox, "runInSandbox", async (opts) => {
    opts.onData("out", "Linux\nx86_64\n/ws\nyes\n");
    return { code: 0, timedOut: false };
  });
  const envOut = JSON.parse((await getEnvironment.run({ tools: ["bash"] }, ctx)).content);
  assert.equal(envOut.webToolsAvailable, true);
  assert.equal("sandboxNetwork" in envOut, true);
  assert.match(envOut.networkNote, /web_search/);
});
