import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as storage from "../packages/storage-manager/src/index.ts";
import path from "node:path";
import clientPaths from "../apps/desktop/src/client-paths.cjs";
import { createRequire } from "node:module";
import childProcess from "node:child_process";
import ts from "typescript";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";

// 真实 SQLite、策略模块和路由；只替换登录身份和 Docker 进程，不访问实际用户库或 Docker。
const data = storage.createTestDirectory(clientPaths.temporaryDirectory("tests"), "aai-network");
const savedEnv = { data: process.env.A_DATA_DIR, mode: process.env.A_SANDBOX, network: process.env.A_SANDBOX_NETWORK };
process.env.A_DATA_DIR = data;
process.env.A_SANDBOX = "docker";
process.env.A_SANDBOX_NETWORK = "0";
const require = createRequire(import.meta.url);
const root = path.resolve(".");
const cache = new Map();
const commands = [];
const children = [];
const execs = [];
const spawns = new EventEmitter();
let actor = { id: "owner" };
const overrides = {
  "packages/storage-manager/src/index.ts": storage,
  "packages/application/users/src/auth.ts": { currentUser: async () => actor, notFound: () => new Response(null, { status: 404 }), unauthorized: () => Response.json({}, { status: 401 }) },
  "node:child_process": { ...childProcess,
    execFile: (bin, args, opts, callback) => {
      commands.push(args);
      if (args[0] === "cp") writeFileSync(args.at(-1), "已交付");
      callback(null, "", "");
    },
    spawn: (_bin, args) => {
      execs.push(args);
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
      children.push(child);
      spawns.emit("spawn");
      return child;
    },
  },
};
function load(name) {
  name = name.split(path.sep).join("/");
  if (overrides[name]) return overrides[name];
  if (cache.has(name)) return cache.get(name).exports;
  const module = { exports: {} }; cache.set(name, module);
  const js = ts.transpileModule(readFileSync(path.join(root, name), "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  }).outputText;
  new Function("require", "module", "exports", js)((id) => {
    if (id === "server-only") return {};
    if (overrides[id]) return overrides[id];
    if (id.startsWith("@/")) return load(id.slice(2) + ".ts");
    if (id.startsWith(".")) return load(path.relative(root, path.resolve(root, path.dirname(name), id)) + ".ts");
    return require(id);
  }, module, module.exports);
  return module.exports;
}
const { db } = load("packages/storage/src/db.ts");
const policy = load("packages/sandbox/src/sandbox-network.ts");
db().exec("INSERT INTO users VALUES('owner','owner','x',1); INSERT INTO users VALUES('other','other','x',2)");
after(() => {
  db().close(); delete globalThis.__aDb;
  for (const [key, value] of [["A_DATA_DIR", savedEnv.data], ["A_SANDBOX", savedEnv.mode], ["A_SANDBOX_NETWORK", savedEnv.network]]) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

test("默认沿用部署配置；全局修改需管理账号，关闭也持久保存，重开数据库不丢失", () => {
  assert.deepEqual(policy.networkPolicy(), { enabled: false, revision: 0 });
  process.env.A_SANDBOX_NETWORK = "1";
  assert.equal(policy.networkPolicy().enabled, true);
  assert.throws(() => policy.saveNetworkPolicy("other", false));
  policy.saveNetworkPolicy("owner", false);
  assert.equal(policy.networkPolicy().enabled, false);
  db().close(); delete globalThis.__aDb;
  assert.deepEqual(policy.networkPolicy(), { enabled: false, revision: 1 });
});

test("路由拒绝未登录、普通账号及错误参数；保存后查询返回新状态", async () => {
  const route = load("apps/server/src/routes/api/sandbox/route.ts");
  const request = (network) => new Request("http://test/api/sandbox", { method: "PUT", body: JSON.stringify({ network }) });
  actor = null; assert.equal((await route.PUT(request(true))).status, 401);
  actor = { id: "other" }; assert.equal((await route.PUT(request(true))).status, 403);
  actor = { id: "owner" }; assert.equal((await route.PUT(request("true"))).status, 400);
  assert.equal((await route.PUT(request(true))).status, 200);
  const response = await (await route.GET()).json();
  assert.equal(response.info.network, true);
  assert.equal(response.canManageNetwork, true);
});

test("同会话按策略版本创建 bridge/none 容器，重复执行复用，不强制终止旧容器", async () => {
  const sandbox = load("packages/sandbox/src/sandbox.ts");
  const opts = { sessionId: "session", workspace: data, cwd: "/workspace", script: "true", env: {} };
  await sandbox.sandboxExec(opts);
  await sandbox.sandboxExec(opts);
  policy.saveNetworkPolicy("owner", false);
  assert.equal(sandbox.sandboxInfo().network, false);
  await sandbox.sandboxExec(opts);
  policy.saveNetworkPolicy("owner", true);
  await sandbox.sandboxExec(opts);
  const starts = commands.filter((args) => args[0] === "run" && args.includes("-d"));
  assert.deepEqual(starts.map((args) => args[args.indexOf("--network") + 1]), ["bridge", "none", "bridge"]);
  const names = starts.map((args) => args[args.indexOf("--name") + 1]);
  assert.equal(new Set(names).size, 3);
  // 创建前只清理目标新容器，没有因切换设置而删除上一个容器。
  for (const name of names) assert.equal(commands.filter((args) => args[0] === "rm" && args.includes(name)).length, 1);
});

test("Docker 沙箱联网开启时自动改写回环代理并注入 host-gateway，禁用代理时保持直连公网", async (t) => {
  const savedProxy = { A_HTTP_PROXY: process.env.A_HTTP_PROXY, A_AUTO_DETECT_PROXY: process.env.A_AUTO_DETECT_PROXY };
  const publicFetch = load("packages/sandbox/src/public-fetch.ts");
  t.after(() => {
    publicFetch.resetProxyCache();
    for (const [k, v] of Object.entries(savedProxy)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });
  const sandbox = load("packages/sandbox/src/sandbox.ts");
  policy.saveNetworkPolicy("owner", true);

  process.env.A_AUTO_DETECT_PROXY = "0";
  process.env.A_HTTP_PROXY = "http://127.0.0.1:7897";
  const envWithProxy = sandbox.sandboxEnv("/workspace");
  assert.equal(envWithProxy.HTTPS_PROXY, "http://host.docker.internal:7897");
  assert.match(envWithProxy.NO_PROXY, /host\.docker\.internal/);
  const start = commands.length;
  await sandbox.sandboxExec({ sessionId: "proxy-on", workspace: path.join(data, "proxy-on"), cwd: "/workspace", script: "true", env: envWithProxy });
  const runWithProxy = commands.slice(start).find((args) => args[0] === "run" && args.includes("-d"));
  assert.ok(runWithProxy.some((v, i) => v === "--add-host" && runWithProxy[i + 1] === "host.docker.internal:host-gateway"));

  process.env.A_HTTP_PROXY = "off";
  const envDirect = sandbox.sandboxEnv("/workspace");
  assert.equal(envDirect.HTTPS_PROXY, undefined);
  const startDirect = commands.length;
  await sandbox.sandboxExec({ sessionId: "proxy-off", workspace: path.join(data, "proxy-off"), cwd: "/workspace", script: "true", env: envDirect });
  const runDirect = commands.slice(startDirect).find((args) => args[0] === "run" && args.includes("-d"));
  assert.ok(!runDirect.includes("--add-host"));
});

test("Docker 执行并发达上限时拒绝分配，命令退出后可以继续执行", async () => {
  const saved = process.env.A_SANDBOX_MAX_CONCURRENT;
  process.env.A_SANDBOX_MAX_CONCURRENT = "1";
  try {
    const { runInSandbox } = load("packages/sandbox/src/sandbox.ts");
    const opts = { sessionId: "quota", workspace: data, cwd: "/workspace", script: "true", env: {}, timeoutMs: 5000, onData() {} };
    const first = runInSandbox(opts);
    await assert.rejects(runInSandbox({ ...opts, sessionId: "other-quota" }), /并发上限/);
    await new Promise(setImmediate);
    children.at(-1).emit("close", 0, null);
    assert.equal((await first).code, 0);
    const second = runInSandbox(opts);
    await new Promise(setImmediate);
    children.at(-1).emit("close", 0, null);
    assert.equal((await second).code, 0);
  } finally {
    if (saved === undefined) delete process.env.A_SANDBOX_MAX_CONCURRENT;
    else process.env.A_SANDBOX_MAX_CONCURRENT = saved;
  }
});

test("同账号的两段对话使用各自挂载，容器不会挂载主服务的应用库", async () => {
  const { sandboxExec } = load("packages/sandbox/src/sandbox.ts");
  const start = commands.length;
  const account = path.join(data, "users", "account-one");
  const workspace = path.join(account, "session-workspaces", "chat-one");
  const otherWorkspace = path.join(account, "session-workspaces", "chat-two");
  const opts = { sessionId: "chat-one", workspace, cwd: "/workspace", script: "true", env: {} };
  await sandboxExec(opts);
  await sandboxExec(opts);
  await sandboxExec({ ...opts, sessionId: "chat-two", workspace: otherWorkspace });
  const created = commands.slice(start).filter((args) => args[0] === "run" && args.includes("-d"));
  assert.equal(created.length, 2);
  assert.equal(new Set(created.map((args) => args[args.indexOf("--name") + 1])).size, 2);
  for (const [args, dir] of created.map((args, index) => [args, [workspace, otherWorkspace][index]])) {
    assert.equal(args[args.indexOf("--mount") + 1], `type=bind,src=${dir},dst=/workspace`);
    assert.ok(!args.some((arg) => arg.includes("workspace-apps")));
  }
});

test("Docker 临时验证与账号工作区分开，Python 源码通过标准输入，调用结束后分别回收", async () => {
  const { runPython } = load("packages/tools/src/run-python.ts");
  const { runCommand } = load("packages/tools/src/run-command.ts");
  const workspace = path.join(data, "temporary-tools");
  const context = { sessionId: "temporary-tools", userId: "owner", workspace };
  const start = commands.length;
  const code = "print('temporary source')";

  const pythonSpawned = once(spawns, "spawn");
  const python = runPython.run({ code, temporary: true }, context);
  await Promise.race([pythonSpawned, python.then(() => assert.fail("Python 应启动 Docker 子进程"))]);
  const pythonArgs = execs.at(-1);
  assert.match(pythonArgs.at(-1), /exec python3 -c .*runpy\.run_path.*"\$TMPDIR\/run\.py"/);
  const pythonChild = children.at(-1);
  let received = "";
  for await (const chunk of pythonChild.stdin) received += chunk.toString();
  assert.equal(received, code);
  assert.ok(!pythonArgs.join(" ").includes(code));
  assert.equal(existsSync(path.join(workspace, ".runs")), false);
  pythonChild.emit("close", 0, null);
  assert.equal(JSON.parse((await python).content).exitCode, 0);

  const terminalSpawned = once(spawns, "spawn");
  const terminal = runCommand.run({ command: "pwd", temporary: true }, context);
  await Promise.race([terminalSpawned, terminal.then(() => assert.fail("终端应启动 Docker 子进程"))]);
  const terminalScript = execs.at(-1).at(-1);
  const temporaryPath = /export TMPDIR=(\S+)/.exec(terminalScript)?.[1];
  assert.ok(temporaryPath?.startsWith("/tmp/aai-run-"));
  assert.match(terminalScript, /cd -- \/tmp\/aai-run-/);
  assert.ok(execs.at(-1).includes("XDG_CACHE_HOME=/tmp/aai-cache"));
  assert.ok(execs.at(-1).includes("HOME=/workspace"));
  children.at(-1).emit("close", 3, null);
  const result = JSON.parse((await terminal).content);
  assert.equal(result.exitCode, 3);
  assert.match(result.cwd, /临时目录/);

  const cleanup = commands.slice(start).filter((args) => args.at(-1)?.includes("rm -rf -- /tmp/aai-run-"));
  assert.equal(cleanup.length, 2);
  assert.ok(cleanup[1].at(-1).includes(temporaryPath));
  assert.ok(!cleanup[0].at(-1).includes(temporaryPath));
  assert.ok(commands.slice(start).some((args) => args.includes("/tmp:rw,exec,size=512m")));
});

test("子任务 Python 只接收所选文件，不挂载工作区，断网且退出后回收容器", async () => {
  const { runPython } = load("packages/tools/src/run-python.ts");
  const workspace = path.join(data, "isolated-python");
  mkdirSync(workspace, { recursive: true });
  writeFileSync(path.join(workspace, "allowed.txt"), "核验内容");
  writeFileSync(path.join(workspace, "private.txt"), "未授权内容");
  const code = "from pathlib import Path\nprint(Path('allowed.txt').read_text())";
  const context = { sessionId: "isolated-python", userId: "owner", workspace,
    readPath: (shown) => ({ shown, full: path.join(workspace, shown), inWorkspace: true }),
    isolatedPython: { inputs: ["allowed.txt"], optionalOutputs: ["not-written.txt"] } };
  const start = commands.length;
  const ready = once(spawns, "spawn");
  const running = runPython.run({ code }, context);
  await Promise.race([ready, running.then(() => assert.fail("Python 应启动隔离进程"))]);
  const child = children.at(-1);
  const dockerArgs = commands.slice(start).find(([action]) => action === "create");
  assert.equal(dockerArgs[dockerArgs.indexOf("--network") + 1], "none");
  assert.ok(dockerArgs.includes("--read-only"));
  assert.ok(!dockerArgs.includes("--mount"));
  assert.ok(!dockerArgs.includes("--volume"));
  assert.ok(!dockerArgs.join(" ").includes(code));
  const name = dockerArgs[dockerArgs.indexOf("--name") + 1];
  assert.deepEqual(execs.at(-1), ["start", "-ai", name]);
  let input = "";
  for await (const chunk of child.stdin) input += chunk.toString();
  assert.deepEqual(JSON.parse(input), { code, files: [["allowed.txt", Buffer.from("核验内容").toString("base64")]] });
  child.stdout.write("核验内容\n");
  child.emit("close", 0, null);
  assert.match(JSON.parse((await running).content).stdout, /核验内容/);
  assert.ok(commands.slice(start).some(([action, flag, target]) => action === "rm" && flag === "-f" && target === name));
  await assert.rejects(runPython.run({ code, temporary: false }, context), /隔离计算/);
  await assert.rejects(runPython.run({ code, cwd: "." }, context), /隔离目录/);
  await assert.rejects(runPython.run({ code, outputs: ["new.txt"] }, context), /隔离计算/);
});

test("Docker 取消先通知进程组，收尾只回收对应调用的临时文件", async () => {
  const { runInSandbox } = load("packages/sandbox/src/sandbox.ts");
  const abort = new AbortController();
  const start = commands.length;
  const run = runInSandbox({ sessionId: "cancel", workspace: data, cwd: "/workspace", script: "true", env: {},
    temporary: true, timeoutMs: 5000, signal: abort.signal, onData() {} });
  await new Promise(setImmediate);
  const temporaryPath = /export TMPDIR=(\S+)/.exec(execs.at(-1).at(-1))?.[1];
  assert.ok(temporaryPath);
  abort.abort();
  children.at(-1).emit("close", 130, null);
  assert.equal((await run).code, 130);
  const actions = commands.slice(start).map((args) => args.at(-1)).filter((script) => script?.includes(temporaryPath));
  assert.equal(actions.length, 2);
  assert.match(actions[0], /\.cancelled[\s\S]*kill -KILL/);
  assert.match(actions[1], /kill -KILL[\s\S]*rm -rf/);
  assert.ok(!actions[1].includes("/workspace"));
});

test("执行分支终端只挂载项目副本，成功时提交获准文件，失败和版本冲突时保留原工作区", async () => {
  const { runCommand } = load("packages/tools/src/run-command.ts");
  const { realpathSync } = await import("node:fs");
  const workspace = path.join(data, "isolated-project");
  mkdirSync(path.join(workspace, "src"), { recursive: true });
  const source = path.join(workspace, "src", "math.cjs");
  writeFileSync(source, "旧实现");
  writeFileSync(path.join(workspace, "src", ".env"), "示例私密输入");
  writeFileSync(path.join(workspace, "outside.txt"), "范围之外");
  const changes = [];
  const approvals = [];
  const ctx = { sessionId: "isolated-project", userId: "owner", workspace,
    isolatedCommand: { inputs: ["src"], ownedFiles: ["src/math.cjs"] },
    readPath: (shown) => ({ shown, inWorkspace: true, full: path.join(workspace, shown) }),
    writePath(shown) {
      if (shown !== "src/math.cjs") throw new Error("超出写入范围");
      return { shown, full: source, inWorkspace: true };
    },
    checkpointFileWrite: (file, old, next) => changes.push([file, old, next]),
    confirm: async (request) => { approvals.push(request); return true; },
  };
  const args = { command: "node --test", outputs: ["src/math.cjs"] };
  await assert.rejects(runCommand.run({ ...args, outputs: ["outside.txt"] }, ctx), /超出写入范围/);
  assert.equal(approvals.length, 0);

  async function execute({ exitCode = 0, conflict = false } = {}) {
    const from = commands.length;
    const spawned = once(spawns, "spawn");
    const operation = runCommand.run(args, ctx);
    const completion = operation.then((value) => ({ value }), (error) => ({ error }));
    await Promise.race([spawned, completion.then(() => assert.fail("应在隔离副本启动命令"))]);
    await new Promise(setImmediate);
    const create = commands.slice(from).find(([action]) => action === "create");
    const mounts = create.flatMap((arg, i) => arg === "--mount" ? [create[i + 1]] : []);
    assert.equal(mounts.length, 1);
    const copy = /^type=bind,src=(.*),dst=\/workspace$/.exec(mounts[0])[1];
    assert.notEqual(copy, realpathSync(workspace));
    assert.equal(create[create.indexOf("--network") + 1], "none");
    assert.deepEqual(execs.at(-1).slice(0, 2), ["start", "-a"]);
    assert.equal(readFileSync(path.join(copy, "src", "math.cjs"), "utf8"), readFileSync(source, "utf8"));
    assert.ok(!existsSync(path.join(copy, "src", ".env")));
    assert.ok(!existsSync(path.join(copy, "outside.txt")));
    writeFileSync(path.join(copy, "src", "math.cjs"), "修改后的实现");
    writeFileSync(path.join(copy, "src", "scratch.txt"), "之于测试副本");
    if (conflict) writeFileSync(source, "用户更新");
    children.at(-1).emit("close", exitCode, null);
    const result = await completion;
    assert.ok(!existsSync(copy));
    assert.ok(!existsSync(path.join(workspace, "src", "scratch.txt")));
    return result;
  }

  assert.equal(JSON.parse((await execute({ exitCode: 1 })).value.content).exitCode, 1);
  assert.equal(readFileSync(source, "utf8"), "旧实现");
  assert.match((await execute({ conflict: true })).error.message, /执行期间发生变化/);
  assert.equal(readFileSync(source, "utf8"), "用户更新");
  assert.deepEqual(JSON.parse((await execute()).value.content).outputs, ["src/math.cjs"]);
  assert.equal(readFileSync(source, "utf8"), "修改后的实现");
  assert.equal(changes.length, 1);
  assert.ok(approvals.every(({ readonly, reason }) => !readonly && reason.includes("src/math.cjs")));
});

test("同轮临时命令复用只读工作区容器，配额来自服务，正式产出经服务交付", async () => {
  const { runCommand } = load("packages/tools/src/run-command.ts");
  const workspace = path.join(data, "scoped-account");
  mkdirSync(workspace);
  const manager = new storage.StorageManager(path.join(data, "scoped-manager"));
  manager.setRunLimit(128);
  const context = { sessionId: "scoped", userId: "owner", workspace };
  const start = commands.length;
  let files;
  await manager.withRun("owner", async () => {
    for (const args of [{ command: "pwd", temporary: false }, { command: "pwd", outputs: ["ok.txt"] }]) {
      const spawned = once(spawns, "spawn");
      const running = runCommand.run(args, context);
      await Promise.race([spawned, running.then(() => assert.fail("必须通过 Docker 执行"))]);
      assert.match(execs.at(-1).at(-1), /cd -- \/tmp\/aai-scratch/);
      children.at(-1).emit("close", 0, null);
      files = JSON.parse((await running).content).outputs;
    }
  });
  const creates = commands.slice(start).filter((args) => args[0] === "run");
  assert.equal(creates.length, 1);
  assert.ok(creates[0].some((value) => value.includes("dst=/workspace,readonly")));
  assert.ok(creates[0].includes("/tmp:rw,exec,mode=1777,size=128m"));
  assert.match(files[0], /^output\/.+\/ok\.txt$/);
  assert.equal(readFileSync(path.join(workspace, files[0]), "utf8"), "已交付");
  const name = creates[0][creates[0].indexOf("--name") + 1];
  assert.ok(commands.slice(start).at(-1).includes(name));
  assert.equal(commands.slice(start).at(-1)[0], "rm");
});

test("临时后台终端独立计数、输入重新审批，前台显式 cwd 在临时切换之后生效", async () => {
  const { runCommand } = load("packages/tools/src/run-command.ts");
  const { readTerminal, writeStdin, listTerminals, stopTerminal } = load("packages/tools/src/terminals.ts");
  const manager = new storage.StorageManager(path.join(data, "term-manager"));
  const ctx = { userId: "owner", sessionId: "test-term", workspace: path.join(data, "term-ws"), confirm: async () => true };
  const route = load("apps/server/src/routes/api/sessions/[id]/agent/terminal/route.ts");
  const controls = load("apps/server/src/routes/api/sessions/[id]/agent/controls/route.ts");
  db().exec("INSERT INTO sessions(id,user_id,title,created_at,updated_at) VALUES('test-term','owner','test',0,0)");
  const target = { params: Promise.resolve({ id: "test-term" }) };
  const request = () => new Request(`http://test/api/sessions/test-term/agent/terminal?id=${terminal_id}`);
  const old = process.env.A_TERMINAL_MAX_BACKGROUND;
  process.env.A_TERMINAL_MAX_BACKGROUND = "1";
  let terminal_id;
  try {
    await manager.withRun("owner", async () => {
      const args = { command: "bash -i", tty: true, mode: "background", yield_time_ms: 0 };
      const launched = once(spawns, "spawn");
      const job = JSON.parse((await runCommand.run(args, ctx)).content);
      terminal_id = job.terminal_id;
      assert.equal(job.status, "running");
      assert.equal(job.input_ready, false);
      await launched;
      // 假子进程在 spawn 返回前就发出通知，让执行器先绑定 stdin 和 close。
      await new Promise(setImmediate);
      const child = children.at(-1);
      try {
        assert.ok(execs.at(-1).includes("-i"));
        assert.match(execs.at(-1).at(-1), /\/usr\/bin\/script -qefc/);
        assert.equal(JSON.parse((await listTerminals.run({}, ctx)).content).terminals.length, 1);
        await assert.rejects(readTerminal.run({ terminal_id }, { ...ctx, userId: "other" }), /本人/);
        await assert.rejects(readTerminal.run({ terminal_id }, { ...ctx, sessionId: "other" }), /当前会话/);
        const full = JSON.parse((await runCommand.run({ ...args, yield_time_ms: 100 }, ctx)).content);
        assert.match(full.error, /并发上限/);
        const input = { terminal_id, chars: "echo ok\n", wait_ms: 0 };
        // 即使 CLI 已绑定 stdin，容器中真实 PTY 的回执仍可能分两次到达。
        const marker = "AAI_PTY_READY_" + terminal_id;
        assert.ok(execs.some(args => args.at(-1).includes(marker)));
        child.stdout.write(marker.slice(0, 9));
        await assert.rejects(writeStdin.run(input, ctx), /input_ready/);
        assert.equal(child.stdin.read(), null);
        child.stdout.write(marker.slice(9));
        assert.equal(JSON.parse((await readTerminal.run({ terminal_id }, ctx)).content).input_ready, true);
        await assert.rejects(writeStdin.run({ ...input, wait_ms: -1 }, ctx), /wait_ms/);
        await assert.rejects(readTerminal.run({ terminal_id, wait_ms: 0.1 }, ctx), /wait_ms/);
        await assert.rejects(writeStdin.run({ ...input, chars: "sudo ls\n" }, ctx), /不允许输入/);
        assert.equal(JSON.parse((await writeStdin.run(input, { ...ctx, confirm: async () => false })).content).denied, true);
        assert.equal(child.stdin.read(), null);
        await writeStdin.run(input, ctx);
        assert.equal(child.stdin.read().toString(), input.chars);
        const waiting = readTerminal.run({ terminal_id, search: "ok", wait_ms: 2000 }, ctx);
        child.stdout.write("o");
        await new Promise(resolve => setTimeout(resolve, 120));
        child.stdout.write("k\n");
        const matched = JSON.parse((await waiting).content);
        assert.equal(matched.found, true);
        assert.equal(matched.status, "running");
        const summary = await (await controls.GET(request(), target)).json();
        assert.equal(summary.terminals[0].id, terminal_id);
        assert.ok(!("command" in summary.terminals[0]));
        const output = JSON.parse((await readTerminal.run({ terminal_id }, ctx)).content);
        assert.equal(output.output, "ok\n");
        const snapshot = await (await route.GET(request(), target)).json();
        assert.equal(snapshot.final_status, "running");
        assert.equal(snapshot.output, "ok\n");
        actor = null;
        assert.equal((await route.GET(request(), target)).status, 401);
        assert.equal((await controls.GET(request(), target)).status, 401);
        actor = { id: "other" };
        assert.equal((await route.GET(request(), target)).status, 404);
        assert.equal((await controls.GET(request(), target)).status, 404);
        assert.equal((await controls.DELETE(request(), target)).status, 404);
        assert.equal((await route.DELETE(request(), target)).status, 404);
        actor = { id: "owner" };
        const spawned = once(spawns, "spawn");
        const foreground = runCommand.run({ command: "pwd", cwd: "a'b" }, ctx);
        await spawned;
        await new Promise(setImmediate);
        const script = execs.at(-1).at(-1);
        assert.ok(script.indexOf("cd -- /tmp/aai-scratch") < script.indexOf("builtin cd -P"));
        assert.match(script, /AAI_CWD_INVALID/);
        children.at(-1).emit("close", 0, null);
        assert.equal(JSON.parse((await foreground).content).exitCode, 0);
      } finally {
        actor = { id: "owner" };
        const stopping = route.DELETE(request(), target);
        await new Promise(setImmediate);
        const stopped = stopTerminal.run({ terminal_id }, ctx);
        child.emit("close", 137, null);
        const receipt = JSON.parse((await stopped).content);
        assert.equal(receipt.final_status, "cancelled");
        assert.equal(receipt.input_ready, false);
        assert.equal((await stopping).status, 204);
      }
    });
    const saved = await (await route.GET(request(), target)).json();
    assert.equal(saved.output, "ok\n");
    assert.equal(saved.final_status, "cancelled");
    assert.deepEqual((await (await controls.GET(request(), target)).json()).terminals, []);
    assert.equal((await route.DELETE(request(), target)).status, 404);
    await manager.withRun("owner", async () => {
      await assert.rejects(readTerminal.run({ terminal_id }, ctx), /当前会话/);
    });
  } finally {
    if (old === undefined) delete process.env.A_TERMINAL_MAX_BACKGROUND;
    else process.env.A_TERMINAL_MAX_BACKGROUND = old;
  }
});

test("真实审批和会话控制路由共享授权，其他账号不能撤销", async () => {
  const controls = load("apps/server/src/routes/api/sessions/[id]/agent/controls/route.ts");
  const { answerApproval, requestOperationApproval } = load("packages/permissions/src/approvals.ts");
  const sessionId = "control-grant";
  db().prepare("INSERT INTO sessions(id,user_id,title,created_at,updated_at) VALUES(?,?,?,0,0)").run(sessionId, "owner", "tool");
  const target = { params: Promise.resolve({ id: sessionId }) };
  const request = new Request("http://test/controls?tool=file_op", { method: "DELETE" });
  const approve = decision => requestOperationApproval({ userId: "owner", sessionId, tool: "file_op", mode: "auto",
    request: { command: "删除 示例", reason: "测试", readonly: false },
    opened: ({ approvalId }) => answerApproval("owner", approvalId, decision), closed() {} });
  assert.ok(await approve("allow_session"));
  try {
    actor = { id: "other" };
    assert.equal((await controls.DELETE(request, target)).status, 404);
  } finally { actor = { id: "owner" }; }
  const before = await (await controls.GET(request, target)).json();
  assert.equal(before.grants[0].tool, "file_op");
  assert.deepEqual((await (await controls.DELETE(request, target)).json()).grants, []);
  assert.equal(await approve("deny"), false);
});

test("管理员修改网络策略后后台任务停止，旧交互输入不能在新策略下继续", async () => {
  const { runCommand } = load("packages/tools/src/run-command.ts");
  const { readTerminal, writeStdin } = load("packages/tools/src/terminals.ts");
  const manager = new storage.StorageManager(path.join(data, "policy-manager"));
  const ctx = { userId: "owner", sessionId: "policy-session", workspace: path.join(data, "policy-ws"), confirm: async () => true };
  await manager.withRun("owner", async () => {
    const spawned = once(spawns, "spawn");
    const started = await runCommand.run({ command: "bash -i", mode: "background", tty: true, yield_time_ms: 0 }, ctx);
    const { terminal_id } = JSON.parse(started.content);
    await spawned;
    await new Promise(setImmediate);
    const child = children.at(-1);
    try {
      child.stdout.write("AAI_PTY_READY_" + terminal_id);
      assert.equal(JSON.parse((await readTerminal.run({ terminal_id }, ctx)).content).input_ready, true);
      const start = commands.length;
      policy.saveNetworkPolicy("owner", false);
      assert.ok(commands.slice(start).some(args => args.at(-1).includes(".cancelled")));
      await assert.rejects(writeStdin.run({ terminal_id, chars: "echo ok\n" }, ctx), /失效/);
    } finally { child.emit("close", 137, null); }
    const r = await readTerminal.run({ terminal_id, wait_ms: 500 }, ctx);
    assert.equal(JSON.parse(r.content).status, "cancelled");
  });
});

test("终端先自然退出再停止，回执保留失败证据", async () => {
  const { runCommand } = load("packages/tools/src/run-command.ts");
  const { stopTerminal, readTerminal } = load("packages/tools/src/terminals.ts");
  const manager = new storage.StorageManager(path.join(data, "late-stop-manager"));
  const ctx = { userId: "owner", sessionId: "late-stop", workspace: path.join(data, "late-stop-ws"), confirm: async () => true };
  await manager.withRun("owner", async () => {
    const spawned = once(spawns, "spawn");
    const started = await runCommand.run({ command: "npm test", mode: "background", yield_time_ms: 0 }, ctx);
    const { terminal_id } = JSON.parse(started.content);
    await spawned;
    await new Promise(setImmediate);
    children.at(-1).emit("close", 2, null);
    await readTerminal.run({ terminal_id, wait_ms: 500 }, ctx);
    const result = JSON.parse((await stopTerminal.run({ terminal_id }, ctx)).content);
    assert.equal(result.final_status, "failed");
    assert.equal(result.status, "failed");
    assert.equal(result.exitCode, 2);
    assert.equal(result.error_kind, "test_failed");
  });
});
