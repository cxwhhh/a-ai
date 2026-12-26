import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { data, load, overrides, runAgent, store } from "../../../tests/fixtures/agent-runtime.mjs";

// 仅在本测试进程恢复真实内置目录。模型仍为受控流，不发送网络请求。
const index = "packages/tool-runtime/src/index.ts";
delete overrides[index];
const registry = load(index);
const { prepare, checkArgs } = load("packages/tool-runtime/src/validate.ts");
const { resolveToolMeta } = load("packages/tool-runtime/src/types.ts");
const { AgentTools } = load("packages/tool-runtime/src/agent-tools.ts");
const { Context } = load("vendor/cordis/src/index.ts");
const { WriteLockCoordinator } = load("packages/subagent/subagent-orchestration/src/write-lock.ts");
const { explainSuggestedTools, suggestedTools } = load("packages/tool-runtime/src/selection.ts");
const { createConversationTrace } = load("packages/conversation-trace/src/recorder.ts");
const { listTraceEntries, readTraceEntry } = load("packages/conversation-trace/src/store.ts");
const { requestOperationApproval, answerApproval } = load("packages/permissions/src/approvals.ts");
const spec = { name: "demo_write", parameters: { type: "object", required: ["path"], properties: { path: { type: "string" } } } };
const call = (name, args, id = name) => ({ name, id, arguments: JSON.stringify(args) });

test("内置工具全部声明副作用，写工具拒绝并发，旧工具仍可注册", () => {
  for (const entry of registry.toolSpecs()) {
    const tool = registry.findTool(entry.name);
    assert.ok(tool.meta, entry.name);
    if (tool.meta.effect !== "readonly") assert.ok(!tool.parallelSafe, entry.name);
    assert.equal(registry.isDeferred(entry.name), !!tool.meta.deferredBrief);
  }
  assert.equal(resolveToolMeta({}).strictArgs, true);
  assert.equal(resolveToolMeta({ parallelSafe: true }).strictArgs, false);
  assert.equal(resolveToolMeta(registry.findTool("make_chart")).auditExecution, true);
  assert.throws(() => prepare({ spec, parallelSafe: true, meta: { effect: "exec" } }), /parallelSafe/);
  assert.throws(() => prepare({ spec, meta: { effect: "invalid" } }), /元数据/);
});

test("未知参数在别名消费后核验，旧 description 可传，严格写入拒绝猜测和额外字段", async () => {
  assert.deepEqual(checkArgs(spec, { file_path: "a" }, { rejectUnknown: true }), { path: "a" });
  assert.throws(() => checkArgs(spec, { pa: "a" }), /缺少必填/);
  const input = JSON.parse('{"path":"a","__proto__":{"unsafe":1},"constructor":"x"}');
  assert.deepEqual(checkArgs(spec, input), { path: "a" });
  assert.throws(() => checkArgs(spec, input, { rejectUnknown: true }), /__proto__/);
  assert.equal({}.unsafe, undefined);
  const cmd = registry.findTool("run_command");
  const checked = prepare({ ...cmd, run: async a => a });
  assert.equal((await checked.run({ command: "pwd", description: "兼容" }, {})).description, "兼容");
  await assert.rejects(checked.run({ command: "pwd", workdir: "x" }, {}), /workdir.*cwd/);
  for (const name of ["edit_file", "write_file", "http_request", "file_op", "download_file", "run_python"]) {
    await assert.rejects(registry.findTool(name).run({ headers_json: "x" }, {}), /不认识的参数：headers_json/);
  }
  await assert.rejects(registry.findTool("create_artifact").run({ title: "x", kind: "code", text: "x" }, {}), /缺少必填参数 content/);
});

test("扩展写目标函数可复制，按实例加载、禁用、卸载且不污染内置目录", async () => {
  const ctx = new Context();
  const tools = new AgentTools(ctx, registry);
  const meta = { effect: "workspace_write", deferredBrief: "自定义写入", compatUnknownKeys: ["legacy"],
    writeTargets: args => [{ raw: args.path }] };
  const tool = { spec, meta, run: async () => ({ content: "done" }) };
  assert.throws(() => tools.register({ ...tool, parallelSafe: true }), /parallelSafe/);
  const dispose = tools.register(tool);
  const get = () => tools.findTool(spec.name);
  meta.compatUnknownKeys.push("bad");
  get().meta.compatUnknownKeys.push("alsoBad");
  assert.deepEqual(get().meta.compatUnknownKeys, ["legacy"]);
  assert.deepEqual(get().meta.writeTargets({ path: "p" }), [{ raw: "p" }]);
  assert.match(tools.deferredCatalog(), /demo_write/);
  assert.doesNotMatch(registry.deferredCatalog(), /demo_write/);
  assert.ok(!tools.toolsFor([]).some(t => t.name === spec.name));
  const loader = tools.findTool("load_tools");
  const args = { names: [spec.name] };
  const disabled = { [spec.name]: "禁用" };
  await assert.rejects(loader.run(args, { disabledTools: disabled }), /目录里没有/);
  assert.deepEqual(JSON.parse((await loader.run(args, {})).content).loaded, [spec.name]);
  const history = [{ toolCalls: [call("load_tools", args)] }];
  assert.ok(tools.toolsFor(history).some(t => t.name === spec.name));
  assert.ok(!tools.toolsFor(history, disabled).some(t => t.name === spec.name));
  assert.doesNotMatch(tools.deferredCatalog(disabled), /demo_write/);
  await dispose();
  await assert.rejects(loader.run(args, {}), /目录里没有/);
});

test("显式审批不能被自动命令策略跳过", async () => {
  let opened = false;
  const ok = await requestOperationApproval({ userId: "u", sessionId: "custom", tool: "child:demo_write",
    approvalPolicy: "explicit", mode: "auto", request: { command: "write", reason: "测试", readonly: true },
    opened({ approvalId }) { opened = true; answerApproval("u", approvalId, "deny"); }, closed() {} });
  assert.equal(opened, true);
  assert.equal(ok, false);
});

test("推荐只读取本次用户要求及后续后台调用，排除禁用项和已加载项", () => {
  const history = [{ role: "user", content: "画图表" }, { role: "user", content: "构建项目" },
    { role: "tool", content: "历史日志" }, { role: "assistant", toolCalls: [call("run_command", { mode: "background", tty: true })] }];
  assert.deepEqual([...suggestedTools(history)].sort(), ["inspect_project", "list_terminals", "stop_terminal", "write_stdin"]);
  assert.ok(explainSuggestedTools(history).every(m => m.ruleId && (m.name === "inspect_project" ? m.source === "user_query" : m.source === "background_command")));
  const suggested = [];
  registry.toolsFor([...history, { toolCalls: [call("load_tools", { names: ["write_stdin"] })] }], { stop_terminal: "禁用" }, n => suggested.push(n));
  assert.deepEqual(suggested.sort(), ["inspect_project", "list_terminals"]);
});

/** 通过主循环真实派发工具。锁协调器持有运行中的子任务写集合，模型只返回预设调用。 */
async function turn(calls, { owned = [], prompt = "执行", trace = false } = {}) {
  const session = store.createSession("u");
  const ids = { inputId: "i-" + session.id, runId: "r-" + session.id };
  store.beginTurn(session, { role: "user", id: ids.inputId, content: prompt, createdAt: 1 }, undefined, ids.runId);
  const owner = { sessionId: session.id, userId: "u" };
  const locks = new WriteLockCoordinator();
  const running = new Map([["child", { ...owner, name: "占用者", writePaths: owned.map(s => s.replace("@id", session.id)) }]]);
  const subagents = {
    activeWriteOwner: (o, p) => locks.activeWriteOwner(running, o, p),
    trackParentWrite: (o, p, tree) => locks.trackParentWrite(running, o, p, tree),
  };
  let first = true;
  const requests = [];
  const provider = { id: "mock", async *stream(req) {
    requests.push(req);
    if (first) {
      first = false;
      for (const item of calls) yield { type: "tool_call", call: item };
    } else yield { type: "text", delta: "结束" };
    yield { type: "done", finishReason: "stop" };
  } };
  const conversationTrace = trace ? createConversationTrace({ ...ids, sessionId: session.id, model: "mock", effort: "default" }) : undefined;
  for await (const event of runAgent({ provider, session, userId: "u", tools: registry, workspace: data, execution: ids,
    commandApproval: "auto", maxSteps: 4, multiAgent: false, subagents, conversationTrace })) {
    assert.notEqual(event.type, "error", event.message);
  }
  assert.equal(locks.parentWrites.size, 0);
  return { session, requests, replies: session.messages.filter(m => m.role === "tool") };
}

test("主轮拦截图表、下载目录、建目录、移动和产出冲突，部分占位也释放", async () => {
  const chart = { type: "line", title: "report", labels: ["A"], series: [{ values: [1] }] };
  for (const [name, args, owned] of [
    ["make_chart", chart, "charts/report.svg"],
    ["make_chart", { ...chart, path: "custom/test" }, "custom/test.svg"],
    ["make_chart", chart, "output/@id/report.svg"],
    ["download_file", { url: "https://example.invalid/f" }, "downloads/a.pdf"],
    ["file_op", { action: "mkdir", path: "src" }, "src/owned-dir"],
    ["file_op", { action: "move", path: "old", to: "src" }, "src/owned-dir"],
    ["create_artifact", { title: "a", kind: "markdown", content: "one" }, "output/@id/a.md"],
  ]) {
    const { replies } = await turn([call(name, args)], { owned: [owned] });
    assert.match(replies[0].content, /独占/, name);
  }
  assert.ok(!existsSync(path.join(data, "charts/report.svg")));
  const download = registry.findTool("download_file").meta.writeTargets;
  assert.deepEqual(download({}), [{ raw: "downloads", includeDescendants: true }]);
  assert.deepEqual(download({ path: "a.pdf" }), [{ raw: "a.pdf", includeDescendants: false }]);
});

test("同批重名产出按顺序更新一份文件，外部目录独占没有误拦", async () => {
  const { session, replies } = await turn(["first", "second"].map(content =>
    call("create_artifact", { title: "阶段", kind: "markdown", content }, content)), { owned: ["src/other"] });
  assert.equal(replies.length, 2);
  assert.equal(session.artifacts.length, 1);
  assert.equal(replies[0].artifactId, replies[1].artifactId);
  assert.equal(readFileSync(path.join(data, session.artifacts[0].file), "utf8"), "second");
});

test("真实轨迹仅在最后主请求写入本轮命中、未使用和成功补载，模型请求不含统计", async () => {
  const { session, requests } = await turn([call("inspect_project", {}), call("load_tools", { names: ["calculator", "missing"] })],
    { prompt: "检查项目并查看历史日志", trace: true });
  const entries = listTraceEntries(session.id, "u");
  const row = entries.at(-1);
  assert.ok(entries.length >= 2);
  assert.equal(entries[0].meta.options, undefined);
  assert.deepEqual(readTraceEntry(session.id, "u", row.id).meta.options.toolSelection, {
    suggested: ["inspect_project", "list_terminal_logs"], hit: ["inspect_project"], wasted: ["list_terminal_logs"], fallbackLoaded: ["calculator"],
  });
  for (const req of requests) assert.ok(!JSON.stringify(req).includes("fallbackLoaded"));
});
