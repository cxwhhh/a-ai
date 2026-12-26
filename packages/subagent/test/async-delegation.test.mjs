import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { data, db as workflowDb, load, overrides, runAgent, store } from "../../../tests/fixtures/agent-runtime.mjs";

const { SubagentOrchestrator, runSubagentTool } = load("packages/subagent/src/subagent.ts");
const { ParentDelegation } = load("packages/subagent/subagent-orchestration/src/delegation-policy.ts");
const { getSubagentTask } = load("packages/subagent/subagent-recovery/src/ownership-claim.ts");
const { inspectWorkflowTask, readWorkflowEvents } = load("packages/subagent/subagent-recovery/src/workflow-store.ts");
const registry = overrides["packages/tool-runtime/src/index.ts"];
const done = { type: "done", finishReason: "stop" };
const call = (name, args, id = name) => ({ type: "tool_call", call: { name, id, arguments: JSON.stringify(args) } });
const task = (key, extra = {}) => ({ task: key, taskKey: key, role: "analysis", tools: [], plan: ["核对原文"],
  contextMessages: ["source"], acceptance: ["核对完成"], factKeys: [key], ...extra });
const plan = (...assignments) => ({ objective: "核对", reason: "独立分工", synthesis: "汇总", dispatch: "async", assignments });
const fact = (key) => ({ key, quote: "苹果库存", value: "苹果库存", evidenceIds: ["C1"] });
const answer = (key) => ({ type: "text", delta: JSON.stringify({ summary: "已核对", facts: [fact(key)],
  checks: [{ index: 1, met: true, evidenceIds: ["C1"] }], unresolved: [] }) });
const parse = (text) => JSON.parse(text.match(/\x60{3}json\n([\s\S]+?)\n\x60{3}/)[1]);
const invoke = (ctx, args, name = "manage_agents") => runSubagentTool(call(name, args).call, ctx);
async function result(ctx, args, name) {
  const r = await invoke(ctx, args, name);
  assert.equal(r.isError, false, r.content);
  return parse(r.content);
}
const spawn = async (ctx, ...tasks) => (await result(ctx, plan(...tasks), "delegate_tasks")).results.map((r) => r.taskId);
const wait = (ctx, mode, args = {}) => result(ctx, { action: "wait", timeoutMs: 1500, mode, ...args });

function fixture(t, stream, limits) {
  const orchestrator = new SubagentOrchestrator(limits);
  const parent = new ParentDelegation();
  const session = store.createSession("u");
  session.messages = [{ id: "source", role: "user", content: "苹果库存", createdAt: 1 }];
  t.after(async () => { await parent.close(); await orchestrator.close(); });
  return { session, sessionId: session.id, userId: "u", workspace: data, disabled: {}, registry, parent, orchestrator,
    provider: { id: "mock", stream }, origin: { runId: "run", inputId: "input", parentCallId: "call" } };
}

test("聊天入口在慢分支仍执行时使用快结果作出下一次决策，每个调用只交回一次", { timeout: 5000 }, async (t) => {
  const slow = Promise.withResolvers();
  let step = 0;
  let resumed = false;
  const ctx = fixture(t, async function* ({ messages, tools }) {
    const name = messages[1]?.content;
    if (name === "a" || name === "b") {
      if (name === "b") await slow.promise;
      yield answer(name);
    } else {
      step++;
      if (step === 1) {
        assert.ok(tools.some((s) => s.name === "manage_agents"));
        yield call("delegate_tasks", plan(task("a"), task("b")));
      } else if (step === 2) {
        assert.equal(parse(messages.at(-1).content).dispatch, "async");
        yield call("manage_agents", { action: "wait", mode: "any" }, "first");
      } else if (step === 3) {
        const batch = parse(messages.at(-1).content);
        assert.deepEqual(batch.results.map((r) => r.status), ["completed", "running"]);
        resumed = true;
        slow.resolve();
        yield call("manage_agents", { action: "wait", mode: "all" }, "last");
      } else yield { type: "text", delta: "汇总完成" };
    }
    yield done;
  });
  try {
    for await (const event of runAgent({ ...ctx, subagents: ctx.orchestrator, maxSteps: 5 })) {
      assert.notEqual(event.type, "error", event.error);
    }
    assert.equal(resumed, true);
    assert.deepEqual(ctx.session.messages.filter((m) => m.role === "tool").map((m) => m.toolCallId), ["delegate_tasks", "first", "last"]);
    assert.equal(ctx.orchestrator.isBusy(ctx), false);
  } finally { slow.resolve(); }
});

test("跨批追加和排队加边持久化，循环拒绝，慢上游未结束时下游不能启动", async (t) => {
  const gates = [Promise.withResolvers(), Promise.withResolvers()];
  const started = [];
  const ctx = fixture(t, async function* ({ messages }) {
    const key = messages[1].content;
    started.push(key);
    if (key === "a" || key === "b") await gates[key === "a" ? 0 : 1].promise;
    yield answer(key);
    yield done;
  });
  const [a, b] = await spawn(ctx, task("a"), task("b"));
  const [c, d] = await spawn(ctx, task("c", { dependsOnIds: [a] }), task("d", { dependsOn: ["c"] }));
  const add = (upstreamId) => invoke(ctx, { action: "add_dependency", taskIds: [c], upstreamId });
  assert.match((await add(d)).content, /循环/);
  assert.equal((await add(b)).isError, false);
  assert.deepEqual(getSubagentTask(ctx, c).dependencyIds, [a, b]);
  gates[0].resolve();
  const fast = await wait(ctx, "first_success");
  assert.deepEqual(fast.matched, [a]);
  assert.deepEqual(started, ["a", "b"]);
  assert.equal((await wait(ctx, "any", { after: fast.cursor, timeoutMs: 10 })).outcome, "timeout");
  gates[1].resolve();
  assert.equal((await wait(ctx, "quorum", { count: 4 })).outcome, "satisfied");
  assert.deepEqual(started, ["a", "b", "c", "d"]);
  assert.equal((await add(b)).isError, true);
});

test("单模型配额下阶段事实提前交付，协作收发不占模型槽，不把消息写作用户或证据", async (t) => {
  const received = [];
  const ctx = fixture(t, async function* ({ messages }) {
    const key = messages[1].content;
    const history = messages.filter((m) => m.role === "tool");
    if (!history.length) {
      yield call("agent_signal", key === "a" ? { action: "fact", ...fact("a") } : { action: "receive", peer: "a" });
    } else if (key === "a" && history.length === 1) {
      yield call("agent_signal", { action: "receive", peer: "parent" });
    } else if (key === "a" && history.length === 2) {
      received.push(history.at(-1).content);
      yield call("agent_signal", { action: "send", peer: "b", message: "请核对" });
    } else {
      if (key === "b") received.push(history.at(-1).content);
      yield answer(key);
    }
    yield done;
  }, { global: 1 });
  const [a, b] = await spawn(ctx, task("a", { channel: "sync" }), task("b", { channel: "sync" }));
  const progress = await wait(ctx, "fact", { key: "a" });
  assert.equal(progress.outcome, "satisfied");
  assert.equal(progress.results[0].status, "running");
  assert.equal(progress.results[0].provisionalFacts[0].quote, "苹果库存");
  assert.equal((await invoke(ctx, { action: "send", taskIds: [a], message: "继续对接" })).isError, false);
  const end = await wait(ctx, "all");
  assert.equal(end.outcome, "satisfied");
  assert.equal(received.length, 2);
  assert.match(received[0], /继续对接/);
  assert.match(received[1], /请核对/);
  assert.deepEqual(end.results.map((r) => r.status), ["completed", "completed"]);
  assert.ok(getSubagentTask(ctx, b).evidence.every((e) => e.tool !== "agent_signal"));
  assert.equal(getSubagentTask(ctx, a).messages.filter((m) => m.role === "user").length, 1);
});

test("并发配额排队、取消、无解提前返回，后继仍能获得执行权", async (t) => {
  const hold = Promise.withResolvers();
  const started = [];
  const ctx = fixture(t, async function* ({ messages }) {
    const key = messages[1].content;
    started.push(key);
    if (key === "a") await hold.promise;
    yield answer(key);
    yield done;
  }, { session: 1 });
  const [a, b, c] = await spawn(ctx, task("a"), task("b"), task("c", { budget: { firstTokenTimeoutMs: 20, idleTimeoutMs: 20 } }));
  await delay(45);
  assert.deepEqual(started, ["a"]);
  assert.deepEqual((await result(ctx, { action: "cancel", taskIds: [b] })).requested, [b]);
  assert.equal((await wait(ctx, "quorum", { count: 3 })).outcome, "impossible");
  assert.equal((await invoke(ctx, { action: "cancel" })).isError, true);
  hold.resolve();
  const end = await wait(ctx, "all");
  assert.deepEqual(end.results.map((r) => r.status), ["completed", "cancelled", "completed"]);
  assert.deepEqual(started, ["a", "c"]);
  assert.equal((await wait(ctx, "fact", { key: "absent" })).outcome, "impossible");
  assert.equal((await wait(ctx, "artifact", { key: "absent" })).outcome, "impossible");
  assert.deepEqual(end.matched, [a, b, c]);
});

test("只读后台任务跨正常父轮，拒绝会话越权、后台写入和父轮异常退出后遗留", async (t) => {
  const hold = Promise.withResolvers();
  const ctx = fixture(t, async function* ({ messages, signal }) {
    await Promise.race([hold.promise, new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))]);
    yield answer(messages[1].content);
    yield done;
  });
  const background = (task) => ({ ...plan(task), dispatch: "background" });
  assert.equal((await invoke(ctx, background(task("x", { role: "implementation" })), "delegate_tasks")).status, "denied");
  const { taskId } = (await result(ctx, background(task("a")), "delegate_tasks")).results[0];
  await ctx.parent.close(true);
  assert.equal(ctx.orchestrator.isBusy(ctx), true);
  const next = { ...ctx, parent: new ParentDelegation(), origin: { ...ctx.origin, inputId: "next" } };
  const request = { action: "status", taskIds: [taskId] };
  assert.equal((await invoke({ ...next, parent: new ParentDelegation(), userId: "other" }, request)).isError, true);
  assert.equal((await result(next, request)).results[0].status, "running");
  const abandoned = (await result(next, background(task("b")), "delegate_tasks")).results[0].taskId;
  await next.parent.close();
  assert.equal(getSubagentTask(ctx, abandoned).status, "cancelled");
  hold.resolve();
  const last = { ...ctx, parent: new ParentDelegation() };
  assert.equal((await wait(last, "all", { taskIds: [taskId] })).results[0].status, "completed");
  await last.parent.close();
});

test("父轮等待时收到子任务提问，跨频道拒绝且互相等待不会形成永久挂起", async (t) => {
  const replies = [];
  const ctx = fixture(t, async function* ({ messages }) {
    const key = messages[1].content;
    const history = messages.filter((m) => m.role === "tool");
    if (!history.length) yield call("agent_signal", { action: "send", peer: "parent", message: "请确认" });
    else if (history.length === 1) yield call("agent_signal", { action: "receive", peer: key === "a" ? "b" : "a" });
    else {
      replies.push(history.at(-1).content);
      yield answer(key);
    }
    yield done;
  });
  await spawn(ctx, task("a", { channel: "sync" }), task("b", { channel: "sync" }), task("c", { channel: "other" }));
  const event = await wait(ctx, "event");
  assert.ok(event.results.some((r) => r.reports[0]?.text === "请确认"));
  assert.equal((await wait(ctx, "all")).outcome, "satisfied");
  assert.ok(replies.some((s) => s.includes("循环")));
  assert.ok(replies.some((s) => s.includes("授权频道")));
});

test("文件落盘可提前唤醒，保留独占权，终态清除阶段版本", async (t) => {
  const { writeFile } = load("packages/tools/src/files.ts");
  const { openSessionWorkspace } = load("packages/workspace/src/session-workspace.ts");
  t.mock.method(registry, "findTool", (name) => name === "write_file" ? writeFile : undefined);
  t.mock.method(registry, "toolSpecs", () => [writeFile.spec]);
  const hold = Promise.withResolvers();
  const ctx = fixture(t, async function* ({ messages }) {
    if (!messages.some((m) => m.role === "tool")) yield call("write_file", { path: "contract.txt", content: "v1" });
    else {
      await hold.promise;
      yield { type: "text", delta: JSON.stringify({ summary: "已写入", checks: [{ index: 1, met: true, evidenceIds: ["E1.1"] }] }) };
    }
    yield done;
  });
  ctx.confirm = async () => true;
  ctx.workspace = openSessionWorkspace("u", ctx.sessionId).workspace;
  const [id] = await spawn(ctx, { task: "写接口", role: "implementation", plan: ["写文件"], acceptance: ["写入"],
    tools: ["write_file"], writePaths: ["contract.txt"] });
  try {
    const state = await wait(ctx, "artifact", { key: "contract.txt" });
    assert.equal(state.outcome, "satisfied");
    assert.equal(state.results[0].status, "running");
    assert.ok(state.results[0].provisionalFiles["contract.txt"]);
    assert.equal(ctx.orchestrator.activeWriteOwner(ctx, "contract.txt").id, id);
    assert.throws(() => ctx.orchestrator.trackParentWrite(ctx, ".", true), /独占/);
  } finally { hold.resolve(); }
  const end = await wait(ctx, "all");
  assert.deepEqual(end.results[0].provisionalFiles, {});
  assert.deepEqual(end.results[0].writtenPaths, ["contract.txt"]);
  assert.equal(ctx.orchestrator.activeWriteOwner(ctx, "contract.txt"), undefined);
});

test("父模型提前总结时补收回执，末步重新核对，不重复工具消息", async (t) => {
  let parentCalls = 0;
  const ctx = fixture(t, async function* ({ messages }) {
    if (messages[1]?.content === "a") {
      await delay(25);
      yield answer("a");
    } else if (++parentCalls === 1) yield call("delegate_tasks", plan(task("a")));
    else yield { type: "text", delta: "总结" };
    yield done;
  });
  const events = [];
  for await (const event of runAgent({ ...ctx, subagents: ctx.orchestrator, maxSteps: 3 })) events.push(event);
  assert.equal(parentCalls, 3);
  assert.equal(events.filter((e) => e.message?.role === "tool").length, 1);
  assert.ok(events.some((e) => e.message?.feedback?.kind === "check" && e.message.content.includes("苹果库存")));
  assert.equal(ctx.orchestrator.isBusy(ctx), false);
});

test("管理等待取消后移除监听，停止父轮不留额度和执行句柄，禁用管理时不登记", async (t) => {
  const ctx = fixture(t, async function* ({ signal }) {
    if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    yield done;
  });
  ctx.disabled.manage_agents = "关闭";
  assert.equal((await invoke(ctx, plan(task("a")), "delegate_tasks")).status, "denied");
  assert.equal(ctx.orchestrator.isBusy(ctx), false);
  delete ctx.disabled.manage_agents;
  const stop = new AbortController();
  ctx.signal = stop.signal;
  const [id] = await spawn(ctx, task("a"));
  const pending = invoke(ctx, { action: "wait", mode: "all" });
  stop.abort();
  assert.equal((await pending).status, "cancelled");
  await ctx.parent.close();
  assert.equal(getSubagentTask(ctx, id).status, "cancelled");
  assert.equal(ctx.orchestrator.isBusy(ctx), false);
});

test("同一用户或模型的等待者不占全局额度，独立租户可先执行", async (t) => {
  const hold = Promise.withResolvers();
  const started = [];
  const ctx = fixture(t, async function* ({ messages }) {
    const key = messages[1].content;
    started.push(key);
    if (key === "a") await hold.promise;
    yield answer(key);
    yield done;
  }, { global: 2, user: 1, provider: 1 });
  const { db } = await import("../../../tests/fixtures/agent-runtime.mjs");
  for (const id of ["v", "w"]) db().prepare("INSERT INTO users(id, username, password_hash, created_at) VALUES(?, ?, 'x', 0)").run(id, id);
  function sessionOf(userId, providerId) {
    const session = store.createSession(userId);
    session.messages = ctx.session.messages;
    const parent = new ParentDelegation();
    t.after(() => parent.close());
    return { ...ctx, userId, session, sessionId: session.id, parent, provider: { ...ctx.provider, id: providerId } };
  }
  const sameUser = sessionOf("u", "different");
  const sameProvider = sessionOf("v", "mock");
  const free = sessionOf("w", "free");
  try {
    await spawn(ctx, task("a"));
    await spawn(sameUser, task("b"));
    await spawn(sameProvider, task("c"));
    await spawn(free, task("d"));
    assert.equal((await wait(free, "all")).outcome, "satisfied");
    assert.deepEqual(started, ["a", "d"]);
  } finally { hold.resolve(); }
  await Promise.all([ctx, sameUser, sameProvider].map((owner) => wait(owner, "all")));
  // v 尚未获得过服务，先于已运行 a 的用户 u 再次领取。
  assert.deepEqual(started, ["a", "d", "c", "b"]);
});

test("换任务、删最后一条边立即唤醒，旧上游不会再启动同一任务", async (t) => {
  const hold = Promise.withResolvers(), calls = [];
  const ctx = fixture(t, async function* ({ messages }) {
    const key = messages[1].content;
    calls.push(key);
    if (key === "a") await hold.promise;
    yield answer(key === "新任务" ? "b" : key);
    yield done;
  });
  const [a, b] = await spawn(ctx, task("a"), task("b", { dependsOn: ["a"] }));
  try {
    const change = (args) => invoke(ctx, { taskIds: [b], ...args });
    assert.equal((await change({ action: "replace_task", replacement: "新任务" })).isError, false);
    assert.equal((await change({ action: "remove_dependency", upstreamId: a })).isError, false);
    assert.equal((await wait(ctx, "all", { taskIds: [b] })).results[0].status, "completed");
    assert.deepEqual(getSubagentTask(ctx, b).dependencyIds, []);
    assert.equal(getSubagentTask(ctx, b).contract.task, "新任务");
    assert.equal((await change({ action: "replace_task", replacement: "再次替换" })).isError, true);
  } finally { hold.resolve(); }
  await wait(ctx, "all");
  assert.deepEqual(calls, ["a", "新任务"]);
});

test("主来源失败自动改用备用来源，主动取消不触发切换", async (t) => {
  for (const cancel of [false, true]) {
    const calls = [];
    const ctx = fixture(t, async function* ({ messages, signal }) {
      const key = messages[1].content;
      calls.push(key);
      if (key === "a") {
        if (cancel && !signal.aborted) await new Promise((done) => signal.addEventListener("abort", done, { once: true }));
        throw new Error("来源暂时不可用");
      }
      yield answer(key);
      yield done;
    });
    const [a, b, c] = await spawn(ctx, task("a"), task("b"), task("c", { dependsOn: ["a"], fallbackKey: "b" }));
    if (cancel) ctx.orchestrator.cancel(ctx, a);
    assert.equal((await wait(ctx, "all")).outcome, "satisfied");
    assert.equal(getSubagentTask(ctx, c).status, cancel ? "blocked" : "completed");
    assert.deepEqual(getSubagentTask(ctx, c).dependencyIds, [cancel ? a : b]);
    assert.equal(calls.includes("c"), !cancel);
  }
});

test("优先级只影响同租户就绪项，运行期扩缩并发不抢占已启动的请求", async (t) => {
  const hold = Promise.withResolvers(), calls = [];
  const ctx = fixture(t, async function* ({ messages }) {
    const key = messages[1].content;
    calls.push(key);
    if (key === "a" || key === "c") await hold.promise;
    yield answer(key);
    yield done;
  }, { global: 1 });
  try {
    await spawn(ctx, task("a"), task("b"), task("c", { priority: 3 }));
    assert.throws(() => ctx.orchestrator.resizeModelCapacity({ global: 0 }));
    ctx.orchestrator.resizeModelCapacity({ global: 2 });
    await delay(5);
    assert.deepEqual(calls, ["a", "c"]);
    ctx.orchestrator.resizeModelCapacity({ global: 1 });
  } finally { hold.resolve(); }
  assert.equal((await wait(ctx, "all")).outcome, "satisfied");
  assert.deepEqual(calls, ["a", "c", "b"]);
});

test("模型返回限流后收缩，四次成功后恢复并行，老请求不会被优先级饿死", async () => {
  const { ChildCapacity } = load("packages/subagent/subagent-orchestration/src/capacity.ts");
  const capacity = new ChildCapacity({ global: 2, provider: 2 });
  let busy = 0, peak = 0;
  const order = [];
  const run = async (index, priority = 0) => {
    const ctx = { userId: "u", sessionId: "s", provider: { id: "limited", async *stream() {
      if (index === -1) throw Object.assign(new Error("限流"), { status: 429 });
      peak = Math.max(peak, ++busy);
      order.push(index);
      await delay(2);
      busy--;
      yield { type: "text", delta: "ok" };
      yield done;
    } } };
    const service = capacity.bind(ctx, new AbortController().signal, { pause: () => () => {} }, priority);
    const received = [];
    for await (const chunk of service.provider.stream({})) received.push(chunk.type);
    assert.deepEqual(received, ["text", "done"]);
  };
  await assert.rejects(run(-1), /限流/);
  await Promise.all([0, 1, 2, 3].map((i) => run(i)));
  assert.equal(peak, 1);
  await Promise.all([run(4), run(5)]);
  assert.equal(peak, 2);
  capacity.resize({ global: 1 });
  // 持续到达的高优先级任务每次补一个，旧任务等待十二次后可与最新高优先级任务同级。
  let next = 0;
  const chain = async () => { while (next < 21) await run(10 + next++, 3); };
  await Promise.all([chain(), chain(), run(6)]);
  assert.ok(order.indexOf(6) < order.indexOf(30));
});

test("阶段事实自动开跑，提交前重核，失效时清空派生事实并阻断孙任务", { timeout: 5000 }, async (t) => {
  for (const changed of [false, true]) {
    const hold = Promise.withResolvers(), calls = [];
    const ctx = fixture(t, async function* ({ messages }) {
      const key = messages[1].content;
      calls.push(key);
      if (key === "a" && !messages.some((m) => m.role === "tool")) yield call("agent_signal", { action: "fact", ...fact("a") });
      else {
        if (key === "a") await hold.promise;
        if (key === "b") assert.match(JSON.stringify(messages), /D1\.1/);
        const value = answer(key);
        if (key === "a" && changed) value.delta = value.delta.replaceAll("苹果库存", "梨库存");
        yield value;
      }
      yield done;
    });
    ctx.session.messages[0].content = "苹果库存和梨库存";
    const [, b, c] = await spawn(ctx, task("a"), task("b", { budget: { steps: 1 }, dependsOn: ["a"], startWhen: { mode: "fact", key: "a" } }),
      task("c", { dependsOn: ["b"] }));
    try {
      await delay(20);
      assert.ok(calls.includes("b"));
      assert.equal(getSubagentTask(ctx, b).status, "running");
      assert.equal(getSubagentTask(ctx, c).status, "queued");
    } finally { hold.resolve(); }
    await wait(ctx, "all");
    assert.equal(getSubagentTask(ctx, b).result.facts.length, changed ? 0 : 1);
    assert.equal(getSubagentTask(ctx, c).status, changed ? "blocked" : "completed");
    assert.equal(calls.includes("c"), !changed);
  }
});

test("提问打断全等，按问题 ID 唯一答复并跨轮核对持久化收件记录", async (t) => {
  let received;
  const ctx = fixture(t, async function* ({ messages }) {
    const history = messages.filter((m) => m.role === "tool");
    if (!history.length) yield call("agent_signal", { action: "question", peer: "parent", message: "选择哪一项" });
    else if (history.length === 1) yield call("agent_signal", { action: "receive", peer: "parent", timeoutMs: 1200 });
    else { received = history.at(-1).content; yield answer("a"); }
    yield done;
  });
  const [a] = await spawn(ctx, task("a"));
  const event = await wait(ctx, "all");
  assert.equal(event.outcome, "question");
  const replyTo = event.results[0].reports[0].id;
  const send = () => invoke(ctx, { action: "send", taskIds: [a], replyTo, message: "选苹果" });
  assert.equal((await send()).isError, false);
  assert.equal((await send()).isError, true);
  await wait(ctx, "all");
  assert.match(received, /选苹果/);
  await ctx.parent.close();
  const next = { ...ctx, parent: new ParentDelegation() };
  const history = { action: "history", taskIds: [a] };
  const { letters } = await result(next, history);
  assert.deepEqual(letters.map((m) => m.kind), ["question", "reply"]);
  assert.equal(letters[1].replyTo, letters[0].id);
  assert.ok(letters.every((m) => m.receivedAt));
  assert.equal((await invoke({ ...next, userId: "v", parent: new ParentDelegation() }, history)).isError, true);
  await next.parent.close();
});

const background = (...items) => ({ ...plan(...items), dispatch: "background" });
const writer = (key, extra = {}) => ({ task: key, taskKey: key, role: "implementation", plan: ["写文件"], acceptance: ["写入"],
  tools: ["write_file"], writePaths: ["contract.txt"], ...extra });
const written = { type: "text", delta: JSON.stringify({ summary: "已写入", checks: [{ index: 1, met: true, evidenceIds: ["E1.1"] }] }) };
function enableWrites(t, ctx) {
  const { writeFile } = load("packages/tools/src/files.ts");
  const { openSessionWorkspace } = load("packages/workspace/src/session-workspace.ts");
  t.mock.method(registry, "findTool", (name) => name === "write_file" ? writeFile : undefined);
  t.mock.method(registry, "toolSpecs", () => [writeFile.spec]);
  ctx.workspace = openSessionWorkspace("u", ctx.sessionId).workspace;
}

test("删边不能间接解除同一文件的串行写入", async (t) => {
  const hold = Promise.withResolvers();
  const ctx = fixture(t, async function* () { await hold.promise; yield done; });
  enableWrites(t, ctx);
  try {
    const [a, b] = await spawn(ctx, writer("a"), task("b", { dependsOn: ["a"] }), writer("c", { dependsOn: ["b"] }));
    const change = await invoke(ctx, { action: "remove_dependency", upstreamId: a, taskIds: [b] });
    assert.match(change.content, /写入顺序/);
    assert.deepEqual(getSubagentTask(ctx, b).dependencyIds, [a]);
  } finally { hold.resolve(); }
});

test("文件阶段启动后磁盘字节变化，消费者必须作废并禁止交付", async (t) => {
  const { writeFile } = await import("node:fs/promises");
  const hold = Promise.withResolvers(), started = [];
  const ctx = fixture(t, async function* ({ messages }) {
    if (messages[1].content === "b") { started.push("b"); yield answer("b"); }
    else if (!messages.some((m) => m.role === "tool")) yield call("write_file", { path: "contract.txt", content: "v1" });
    else { await hold.promise; yield written; }
    yield done;
  });
  enableWrites(t, ctx);
  ctx.confirm = async () => true;
  const [, b] = await spawn(ctx, writer("a"), task("b", { dependsOn: ["a"], paths: ["contract.txt"],
    startWhen: { mode: "artifact", key: "contract.txt" } }));
  try {
    await wait(ctx, "artifact", { key: "contract.txt" });
    for (let i = 0; i < 100 && !started.length; i++) await delay(5);
    assert.deepEqual(started, ["b"]);
    await writeFile(ctx.workspace + "/contract.txt", "v2");
  } finally { hold.resolve(); }
  await wait(ctx, "all");
  assert.equal(getSubagentTask(ctx, b).status, "blocked");
  assert.deepEqual(getSubagentTask(ctx, b).result.facts, []);
});

test("跨轮写入继续持锁，通过独立审批写入，原父轮回调不复用", async (t) => {
  const { answerApproval } = load("packages/permissions/src/approvals.ts");
  const { readFile } = await import("node:fs/promises");
  const ctx = fixture(t, async function* ({ messages }) {
    if (!messages.some((m) => m.role === "tool")) yield call("write_file", { path: "contract.txt", content: "confirmed" });
    else yield written;
    yield done;
  });
  enableWrites(t, ctx);
  let reused = false;
  ctx.confirm = async () => { reused = true; return true; };
  const [job] = (await result(ctx, { ...background(writer("a")), backgroundWrites: true }, "delegate_tasks")).results;
  await ctx.parent.close(true);
  const id = job.taskId;
  for (let i = 0; i < 100 && !ctx.orchestrator.pendingApproval(ctx, id); i++) await delay(5);
  const approval = ctx.orchestrator.pendingApproval(ctx, id);
  assert.ok(approval);
  assert.equal(reused, false);
  const awaiting = inspectWorkflowTask(ctx, id);
  assert.equal(awaiting.task.wait.kind, "approval");
  assert.equal(awaiting.handedOff, true);
  assert.equal(ctx.orchestrator.activeWriteOwner(ctx, "contract.txt").id, id);
  assert.throws(() => ctx.orchestrator.trackParentWrite(ctx, "contract.txt"), /独占/);
  answerApproval("u", approval.approvalId, "allow");
  const next = { ...ctx, parent: new ParentDelegation() };
  const end = await wait(next, "all", { taskIds: [id] });
  assert.equal(end.results[0].status, "completed");
  assert.equal(await readFile(ctx.workspace + "/contract.txt", "utf8"), "confirmed");
  assert.equal(ctx.orchestrator.activeWriteOwner(ctx, "contract.txt"), undefined);
  await next.parent.close();
});

test("Host 停机移交运行和排队节点，变权回滚，恢复按旧 ID 和剩余额度只执行一次", async (t) => {
  let restart = false;
  const started = [];
  const ctx = fixture(t, async function* ({ messages, signal }) {
    const name = messages[1].content;
    started.push(name);
    if (!restart && !signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    yield answer(name);
    yield done;
  });
  const jobs = (await result(ctx, background(task("a"), task("b", { dependsOn: ["a"] })), "delegate_tasks")).results;
  const taskIds = jobs.map((j) => j.taskId);
  await ctx.parent.close(true);
  await ctx.orchestrator.close(true);
  const prior = getSubagentTask(ctx, taskIds[0]);
  assert.deepEqual(taskIds.map((id) => getSubagentTask(ctx, id).status), ["interrupted", "interrupted"]);
  restart = true;
  const next = { ...ctx, parent: new ParentDelegation(), orchestrator: new SubagentOrchestrator() };
  t.after(async () => { await next.parent.close(); await next.orchestrator.close(); });
  assert.deepEqual((await next.orchestrator.restoreBackground(async () => ({ ...next, projectRules: "已变化" }))).resumed, []);
  assert.deepEqual((await next.orchestrator.restoreBackground(async () => next)).resumed, taskIds);
  assert.deepEqual((await next.orchestrator.restoreBackground(async () => next)).resumed, []);
  assert.equal((await wait(next, "all", { taskIds })).outcome, "satisfied");
  assert.deepEqual(started, ["a", "a", "b"]);
  const restored = getSubagentTask(ctx, taskIds[0]);
  assert.equal(restored.assignment.resumes, 1);
  const history = workflowDb().prepare("SELECT epoch,state FROM workflow_attempts WHERE task_id=? ORDER BY epoch").all(taskIds[0]);
  assert.deepEqual(history.map(({ epoch, state }) => [epoch, state]), [[1, "interrupted"], [2, "succeeded"]]);
  assert.equal(restored.limits.steps, prior.limits.steps - prior.progress.steps);
  assert.equal(restored.assignment.deadline, prior.assignment.deadline);
  assert.equal(getSubagentTask(ctx, taskIds[1]).status, "completed");
});

test("阶段事实换版后仅重算消费者一次，孙任务只看到新版本并沿用原预算", async (t) => {
  const hold = Promise.withResolvers(), input = [];
  const ctx = fixture(t, async function* ({ messages }) {
    const key = messages[1].content;
    if (key === "a" && !messages.some((m) => m.role === "tool")) yield call("agent_signal", { action: "fact", ...fact("a") });
    else {
      if (key === "a") await hold.promise;
      else input.push({ key, source: messages[2].content });
      const item = answer(key);
      if (key !== "b" || input.length > 1) item.delta = item.delta.replaceAll("苹果库存", "梨库存");
      yield item;
    }
    yield done;
  });
  ctx.session.messages[0].content = "苹果库存和梨库存";
  const [, b, c] = await spawn(ctx, task("a"), task("b", { dependsOn: ["a"], startWhen: { mode: "fact", key: "a" } }),
    task("c", { dependsOn: ["b"] }));
  try {
    for (let i = 0; i < 100 && !input.length; i++) await delay(5);
    assert.deepEqual(input.map((e) => e.key), ["b"]);
  } finally { hold.resolve(); }
  await wait(ctx, "all");
  assert.deepEqual(input.map((e) => e.key), ["b", "b", "c"]);
  assert.match(input[0].source, /"value":"苹果库存"/);
  for (const row of input.slice(1)) assert.match(row.source, /"value":"梨库存"/);
  assert.equal(getSubagentTask(ctx, b).progress.steps, 2);
  const flow = inspectWorkflowTask(ctx, b);
  assert.equal(flow.task.epoch, 2);
  const events = readWorkflowEvents(ctx, flow.workflowId).filter((e) => e.task_id === b);
  assert.ok(events.some((event) => event.kind === "invalidated"));
  assert.ok(events.some((event) => event.kind === "resume_check"));
  assert.deepEqual(workflowDb().prepare("SELECT version FROM workflow_outputs WHERE task_id=?").all(b).map((r) => r.version), [2]);
  assert.equal(getSubagentTask(ctx, c).status, "completed");
});

test("聊天提前收尾时由子任务提问唤醒，下一步回应且只提醒一次", { timeout: 5000 }, async (t) => {
  const start = Promise.withResolvers();
  let step = 0, id, reminders = 0, received = "";
  const ctx = fixture(t, async function* ({ messages }) {
    if (messages[1]?.content === "a") {
      const history = messages.filter((m) => m.role === "tool");
      if (!history.length) {
        await start.promise;
        yield call("agent_signal", { action: "question", peer: "parent", message: "口径待决" });
      } else if (history.length === 1) yield call("agent_signal", { action: "receive", peer: "parent", timeoutMs: 1500 });
      else { received = history.at(-1).content; yield answer("a"); }
    } else {
      step++;
      if (step === 1) yield call("delegate_tasks", plan(task("a")));
      else if (step === 2) {
        id = parse(messages.at(-1).content).results[0].taskId;
        start.resolve();
        yield { type: "text", delta: "准备汇总" };
      } else if (step === 3) {
        const notice = messages.find((m) => m.content?.includes("口径待决"));
        assert.ok(notice);
        const question = JSON.parse(JSON.parse(notice.content.split("\n").at(-1))[0]);
        yield call("manage_agents", { action: "send", taskIds: [id], replyTo: question.id, message: "选择苹果" }, "reply");
      } else {
        reminders = messages.filter((m) => m.content?.includes("口径待决")).length;
        yield { type: "text", delta: "汇总" };
      }
    }
    yield done;
  });
  for await (const event of runAgent({ ...ctx, subagents: ctx.orchestrator, maxSteps: 7 })) {
    assert.notEqual(event.type, "error", event.message);
  }
  assert.match(received, /选择苹果/);
  assert.equal(reminders, 1);
});

test("旧执行器崩溃后恢复运行和排队节点，取消、已过期和写入不确定的记录不重放", async (t) => {
  const { db } = await import("../../../tests/fixtures/agent-runtime.mjs");
  const ctx = fixture(t, async function* ({ messages }) { yield answer(messages[1].content); yield done; });
  const submit = async (...tasks) => {
    const ids = (await result(ctx, background(...tasks), "delegate_tasks")).results.map((r) => r.taskId);
    await wait(ctx, "all", { taskIds: ids });
    return ids;
  };
  const [a, b] = await submit(task("a"), task("b", { dependsOn: ["a"] }));
  const [expired] = await submit(task("expired"));
  const [cancelled] = await submit(task("cancelled"));
  const [unsafe] = await submit(task("unsafe"));
  for (const id of [a, b, expired, cancelled, unsafe]) {
    db().prepare("UPDATE subagent_tasks SET status=?,executor='dead',result=NULL WHERE id=?")
      .run(id === cancelled ? "cancelled" : id === b ? "queued" : "running", id);
  }
  db().prepare("UPDATE subagent_tasks SET contract=json_set(contract,'$.assignment.deadline',1) WHERE id=?").run(expired);
  db().prepare("UPDATE subagent_tasks SET snapshot=json_set(snapshot,'$.fileWrite',json(?)) WHERE id=?")
    .run(JSON.stringify({ path: "a.txt", beforeHash: null, expectedHash: "unknown" }), unsafe);
  const restored = await ctx.orchestrator.restoreBackground(async () => ctx);
  assert.deepEqual(restored.resumed, [a, b]);
  assert.ok(restored.deferred.includes(unsafe));
  while (ctx.orchestrator.isBusy(ctx)) await delay(5);
  assert.deepEqual([a, b, expired, cancelled, unsafe].map((id) => getSubagentTask(ctx, id).status),
    ["completed", "completed", "interrupted", "cancelled", "interrupted"]);
});

test("只等待下游时，上游提问仍可唤醒父轮，答复后依赖继续", async (t) => {
  const ctx = fixture(t, async function* ({ messages }) {
    const key = messages[1].content;
    const history = messages.filter((m) => m.role === "tool");
    if (key === "a" && !history.length) yield call("agent_signal", { action: "question", peer: "parent", message: "确认来源" });
    else if (key === "a" && history.length === 1) yield call("agent_signal", { action: "receive", peer: "parent", timeoutMs: 1000 });
    else yield answer(key);
    yield done;
  });
  const [a, b] = await spawn(ctx, task("a"), task("b", { dependsOn: ["a"] }));
  const event = await wait(ctx, "all", { taskIds: [b] });
  assert.equal(event.outcome, "question");
  assert.equal(event.questions[0].from, a);
  assert.equal((await invoke(ctx, { action: "send", taskIds: [a], replyTo: event.questions[0].id, message: "已确认" })).isError, false);
  const settled = await wait(ctx, "all", { taskIds: [b] });
  assert.equal(settled.results[0].status, "completed");
});

test("写入审批中停机，旧许可作废，恢复后必须取得新审批且只写一次", { timeout: 5000 }, async (t) => {
  const { answerApproval } = load("packages/permissions/src/approvals.ts");
  const { readFile } = await import("node:fs/promises");
  const ctx = fixture(t, async function* ({ messages }) {
    if (!messages.some((m) => m.role === "tool")) yield call("write_file", { path: "contract.txt", content: "reconfirmed" });
    else yield written;
    yield done;
  });
  enableWrites(t, ctx);
  const [job] = (await result(ctx, { ...background(writer("a")), backgroundWrites: true }, "delegate_tasks")).results;
  const id = job.taskId;
  const approval = async (service) => {
    for (let i = 0; i < 150 && !service.pendingApproval(ctx, id); i++) await delay(5);
    return service.pendingApproval(ctx, id)?.approvalId;
  };
  await ctx.parent.close(true);
  const first = await approval(ctx.orchestrator);
  assert.ok(first);
  await ctx.orchestrator.close(true);
  assert.equal(inspectWorkflowTask(ctx, id).task.state, "pending");
  const next = new SubagentOrchestrator();
  t.after(() => next.close());
  assert.deepEqual((await next.restoreBackground(async () => ctx)).resumed, [id]);
  const second = await approval(next);
  assert.ok(second);
  assert.notEqual(first, second);
  await assert.rejects(readFile(ctx.workspace + "/contract.txt"), { code: "ENOENT" });
  answerApproval("u", second, "allow");
  for (let i = 0; i < 150 && next.isBusy(ctx); i++) await delay(5);
  assert.equal(getSubagentTask(ctx, id).status, "completed");
  assert.equal(await readFile(ctx.workspace + "/contract.txt", "utf8"), "reconfirmed");
  assert.equal(inspectWorkflowTask(ctx, id).task.epoch, 2);
});

test("后台写入已落盘但未交付时停机，重启不重放，父轮及新写者均不能覆盖待核验文件", { timeout: 5000 }, async (t) => {
  const { answerApproval } = load("packages/permissions/src/approvals.ts");
  const { readFile } = await import("node:fs/promises");
  const delivered = Promise.withResolvers();
  const ctx = fixture(t, async function* ({ messages, signal }) {
    if (!messages.some((m) => m.role === "tool")) yield call("write_file", { path: "contract.txt", content: "original" });
    else {
      delivered.resolve();
      if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    }
    yield done;
  });
  enableWrites(t, ctx);
  const [job] = (await result(ctx, { ...background(writer("a")), backgroundWrites: true }, "delegate_tasks")).results;
  const id = job.taskId;
  await ctx.parent.close(true);
  for (let i = 0; i < 150 && !ctx.orchestrator.pendingApproval(ctx, id); i++) await delay(5);
  answerApproval("u", ctx.orchestrator.pendingApproval(ctx, id).approvalId, "allow");
  await delivered.promise;
  await ctx.orchestrator.close(true);
  const next = new SubagentOrchestrator();
  const parent = new ParentDelegation();
  t.after(async () => { await parent.close(); await next.close(); });
  // 整个文件共享一个测试库，Host 也会检查前一用例留下的其他会话。
  const outcome = await next.restoreBackground(async (owner) => owner.sessionId === ctx.sessionId ? ctx : undefined);
  assert.deepEqual(outcome.resumed, []);
  assert.deepEqual(outcome.deferred.filter((key) => getSubagentTask(ctx, key)), [id]);
  assert.equal(inspectWorkflowTask(ctx, id).task.blocker, "external_effect");
  assert.throws(() => next.trackParentWrite(ctx, ".", true), /独占/);
  assert.throws(() => next.startPlan(plan(writer("b")), ctx, ctx.origin, parent), /已分配/);
  assert.equal(await readFile(ctx.workspace + "/contract.txt", "utf8"), "original");
});

test("外部改动使 retry 被拒后，人工核对解除 external_effect 锁定可释放路径", { timeout: 5000 }, async (t) => {
  const { answerApproval } = load("packages/permissions/src/approvals.ts");
  const { readFile, writeFile } = await import("node:fs/promises");
  const { pendingWriteReviews } = load("packages/subagent/subagent-recovery/src/ownership-claim.ts");
  const delivered = Promise.withResolvers();
  const ctx = fixture(t, async function* ({ messages, signal }) {
    if (!messages.some((m) => m.role === "tool")) yield call("write_file", { path: "contract.txt", content: "v1" });
    else {
      delivered.resolve();
      if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    }
    yield done;
  });
  enableWrites(t, ctx);
  const [job] = (await result(ctx, { ...background(writer("a")), backgroundWrites: true }, "delegate_tasks")).results;
  const id = job.taskId;
  await ctx.parent.close(true);
  for (let i = 0; i < 150 && !ctx.orchestrator.pendingApproval(ctx, id); i++) await delay(5);
  answerApproval("u", ctx.orchestrator.pendingApproval(ctx, id).approvalId, "allow");
  await delivered.promise;
  await ctx.orchestrator.close(true);
  // 模拟用户手动修改了文件，磁盘哈希为 changed，retry 会被拒绝。
  await writeFile(ctx.workspace + "/contract.txt", "user-edited");
  const next = new SubagentOrchestrator();
  const parent = new ParentDelegation();
  t.after(async () => { await parent.close(); await next.close(); });
  assert.equal(pendingWriteReviews(ctx).some((r) => r.id === id), true);
  assert.throws(() => next.trackParentWrite(ctx, "contract.txt"), /独占/);
  const reconciled = next.reconcileWriteReview(ctx, id);
  assert.equal(reconciled.status, "interrupted");
  assert.equal(inspectWorkflowTask(ctx, id).task.state, "failed");
  assert.equal(pendingWriteReviews(ctx).some((r) => r.id === id), false);
  const release = next.trackParentWrite(ctx, "contract.txt");
  release();
  const spawned = next.startPlan(plan(writer("b")), ctx, ctx.origin, parent);
  assert.equal(spawned.assignments.length, 1);
  assert.equal(await readFile(ctx.workspace + "/contract.txt", "utf8"), "user-edited");
});

test("后台恢复按分支隔离故障：保留健康并行分支、延后风险分支及其下游，detached 保留 trace 且收紧审批为 ask", { timeout: 5000 }, async (t) => {
  let traceSeen = false;
  let approvalSeen;
  const ctx = fixture(t, async function* ({ messages }) {
    const key = messages[1].content;
    yield answer(key);
    yield done;
  });
  ctx.commandApproval = "auto";
  ctx.trace = { recorder: { request: () => { traceSeen = true; return { stream: undefined }; } }, step: 1 };
  const jobs = (await result(ctx, background(
    task("safe"),
    task("risky"),
    task("down", { dependsOn: ["risky"] }),
  ), "delegate_tasks")).results;
  const [safeId, riskyId, downId] = jobs.map((j) => j.taskId);
  await wait(ctx, "all", { taskIds: [safeId, riskyId, downId] });
  for (const id of [safeId, riskyId, downId]) {
    workflowDb().prepare("UPDATE subagent_tasks SET status=?,executor='dead',result=NULL WHERE id=?")
      .run(id === downId ? "queued" : "running", id);
  }
  workflowDb().prepare("UPDATE subagent_tasks SET snapshot=json_set(snapshot,'$.fileWrite',json(?)) WHERE id=?")
    .run(JSON.stringify({ path: "a.txt", beforeHash: null, expectedHash: "unknown" }), riskyId);
  const next = new SubagentOrchestrator();
  t.after(() => next.close());
  const restored = await next.restoreBackground(async (owner) => owner.sessionId === ctx.sessionId ? ctx : undefined);
  assert.deepEqual(restored.resumed.filter((id) => getSubagentTask(ctx, id)), [safeId]);
  const deferredHere = restored.deferred.filter((id) => getSubagentTask(ctx, id));
  assert.deepEqual(deferredHere.sort(), [riskyId, downId].sort());
  // 校验 detached 将 auto/readonly 收紧为最严格的 ask，并保留 trace 引用。
  const detached = next.detached(ctx);
  approvalSeen = detached.commandApproval;
  assert.equal(approvalSeen, "ask");
  assert.equal(detached.trace, ctx.trace);
  while (next.isBusy(ctx)) await delay(5);
  assert.equal(getSubagentTask(ctx, safeId).status, "completed");
  assert.equal(getSubagentTask(ctx, riskyId).status, "interrupted");
  assert.equal(getSubagentTask(ctx, downId).status, "interrupted");
  assert.equal(traceSeen, true);
});

test("角色化模型路由按 research/implementation/maintenance 分发并独立计入容量", async (t) => {
  const seen = [];
  const makeProvider = (id) => ({
    id,
    async *stream({ messages }) {
      const key = messages[1]?.content;
      seen.push({ id, key });
      yield answer(key);
      yield done;
    },
  });
  const researchProvider = makeProvider("research-lite");
  const implProvider = makeProvider("impl-strong");
  const maintProvider = makeProvider("maint-fast");
  const ctx = fixture(t, async function* ({ messages }) {
    seen.push({ id: "fallback", key: messages[1]?.content });
    yield answer(messages[1]?.content);
    yield done;
  });
  ctx.resolveProvider = (role) => {
    if (role === "research") return { provider: researchProvider, contextWindow: 32_000 };
    if (role === "implementation") return { provider: implProvider, contextWindow: 128_000 };
    if (role === "maintenance") return { provider: maintProvider, contextWindow: 16_000 };
  };
  const [job] = (await result(ctx, plan({ ...task("routed-research"), role: "research" }), "delegate_tasks")).results;
  await wait(ctx, "all", { taskIds: [job.taskId] });
  assert.equal(seen[0].id, "research-lite");
  assert.equal(getSubagentTask(ctx, job.taskId).status, "completed");
});

test("维护任务使用容量队列绑定超时：排队耗时不会提前触发压缩超时", async () => {
  const { ChildCapacity } = load("packages/subagent/subagent-orchestration/src/capacity.ts");
  const { compactChildHistory } = load("packages/subagent/subagent-child/src/child-maintenance.ts");
  const { TokenBudget } = load("packages/subagent/subagent-contract/src/role-budget.ts");
  const { emptyProgress } = load("packages/subagent/subagent-contract/src/progress-blockers.ts");
  const capacity = new ChildCapacity({ global: 1, provider: 1 });
  const hold = Promise.withResolvers();
  const baseProvider = {
    id: "slow-maint",
    async *stream({ messages, signal }) {
      if (messages[1]?.content === "occupy") {
        await hold.promise;
        yield done;
        return;
      }
      signal.throwIfAborted();
      yield { type: "text", delta: JSON.stringify({ summary: "已整理早期步骤", confirmedEvidence: [], completedSteps: ["step0"], writtenFiles: [], openIssues: [] }) };
      yield done;
    },
  };
  const ac = new AbortController();
  const blockerCtx = capacity.bind({ userId: "u", sessionId: "s", provider: baseProvider }, ac.signal, { pause: () => () => {} });
  const maintCtx = capacity.bind({ userId: "u", sessionId: "s", provider: baseProvider }, ac.signal, { pause: () => () => {} });
  const busy = (async () => {
    for await (const _chunk of blockerCtx.provider.stream({ messages: [{ role: "system", content: "" }, { role: "user", content: "occupy" }] })) { /* hold slot */ }
  })();
  const msgs = [
    { role: "system", content: "sys" },
    { role: "user", content: "goal" },
    { role: "assistant", content: "step0", toolCalls: [{ id: "0", name: "read_file", arguments: "{}" }] },
    { role: "tool", toolCallId: "0", content: "[E1.1]\n" + "内容".repeat(800) },
    { role: "assistant", content: "step1", toolCalls: [{ id: "1", name: "read_file", arguments: "{}" }] },
    { role: "tool", toolCallId: "1", content: "[E2.1]\n" + "资料".repeat(800) },
    { role: "assistant", content: "step2", toolCalls: [{ id: "2", name: "read_file", arguments: "{}" }] },
    { role: "tool", toolCallId: "2", content: "[E3.1]\n" + "最近".repeat(50) },
    { role: "assistant", content: "step3", toolCalls: [{ id: "3", name: "read_file", arguments: "{}" }] },
    { role: "tool", toolCallId: "3", content: "[E4.1]\n" + "最新".repeat(50) },
  ];
  const env = {
    record: { id: "t1", parentCallId: "p1", contract: { task: "整理" }, limits: { steps: 6 } },
    ctx: { userId: "u", sessionId: "s", provider: maintCtx.provider, maintenanceProvider: maintCtx.provider },
    window: 8_000, budget: new TokenBudget(16_000), progress: emptyProgress(),
    signal: ac.signal, watchdog: { progress() {}, pause: () => () => {} },
    excerpts: new Map([["E1.1", "内容"]]), checkpoint() {},
  };
  const compactPromise = compactChildHistory(env, msgs, 2, 4, undefined, 0);
  await delay(40);
  hold.resolve();
  await busy;
  assert.equal(await compactPromise, true);
});

test("run_command 通过 outputs 提交文件后仍保留待验证状态，不误把产物提交算作已验证", { timeout: 5000 }, async (t) => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const { sandboxInfo } = load("packages/sandbox/src/sandbox.ts");
  const origSandbox = sandboxInfo();
  if (origSandbox.mode !== "docker" && origSandbox.mode !== "seatbelt") {
    t.skip("当前环境无受控命令行沙箱");
    return;
  }
  const ws = mkdtempSync(path.join(tmpdir(), "aai-cmd-verify-"));
  const ctx = fixture(t, async function* ({ messages }) {
    const toolsSeen = messages.filter((m) => m.role === "tool").length;
    if (!toolsSeen) {
      yield call("run_command", { command: "echo hello", purpose: "生成文件" });
    } else {
      yield { type: "text", delta: JSON.stringify({ summary: "done", checks: [{ index: 1, met: true, evidenceIds: ["E1.1"] }], unresolved: [] }) };
    }
    yield done;
  });
  ctx.workspace = ws;
  ctx.commandApproval = "auto";
  const origFindTool = overrides["packages/tool-runtime/src/index.ts"].findTool;
  const origToolSpecs = overrides["packages/tool-runtime/src/index.ts"].toolSpecs;
  overrides["packages/tool-runtime/src/index.ts"].findTool = (name) => name === "run_command" ? {
    spec: { name: "run_command", description: "mock", parameters: { type: "object", properties: { command: { type: "string" }, purpose: { type: "string" } }, required: ["command"] } },
    run: async (_args, toolCtx) => {
      toolCtx.checkpointFileWrite?.("out.txt", null, "hash1");
      toolCtx.fileCommitted?.("out.txt");
      return { content: JSON.stringify({ exitCode: 0, timedOut: false, stdout: "ok" }), status: "ok" };
    },
  } : origFindTool(name);
  overrides["packages/tool-runtime/src/index.ts"].toolSpecs = () => [
    ...origToolSpecs(),
    { name: "run_command", description: "mock", parameters: { type: "object", properties: { command: { type: "string" }, purpose: { type: "string" } }, required: ["command"] } },
  ];
  try {
    const [job] = (await result(ctx, plan({
      task: "生成并验证", taskKey: "gen", role: "implementation", writePaths: ["out.txt"],
      tools: ["run_command"], plan: ["生成", "验证"], acceptance: ["完成"],
    }), "delegate_tasks")).results;
    const settled = await wait(ctx, "all", { taskIds: [job.taskId] });
    assert.equal(settled.results[0].status, "partial");
    assert.ok(settled.results[0].blockers.some((b) => /未运行|验证/.test(b.detail)));
  } finally {
    overrides["packages/tool-runtime/src/index.ts"].findTool = origFindTool;
    overrides["packages/tool-runtime/src/index.ts"].toolSpecs = origToolSpecs;
  }
});

test("三条事实与验收全通过时忽略纯否定占位并放行下游，保留真实缺口与冲突归属", async (t) => {
  const ctx = fixture(t, async function* ({ messages }) {
    const key = messages[1].content;
    const body = JSON.parse(answer(key).delta);
    if (key === "up") {
      body.facts = ["f1", "f2", "f3"].map(fact);
      body.unresolved = ["无", "暂无。", " NONE ", "Ｎ／Ａ"];
      body.review = { reason: "无", evidenceIds: ["C1"] };
    }
    if (key === "gap") body.unresolved = ["待下游补充"];
    yield { type: "text", delta: JSON.stringify(body) };
    yield done;
  });
  const ids = await spawn(ctx, task("up", { factKeys: ["f1", "f2", "f3"] }), task("down", { dependsOn: ["up"] }), task("gap"));
  const end = await wait(ctx, "all");
  // 回执顺序随调度变化，按原任务身份断言依赖放行与缺口归属。
  const byTask = new Map(ids.map((id) => getSubagentTask(ctx, id)).map((item) => [item.contract.task, item]));
  assert.equal(end.results.length, 3);
  assert.equal(byTask.get("up").status, "completed");
  assert.equal(byTask.get("up").result.facts.length, 3);
  assert.equal(byTask.get("down").status, "completed");
  assert.equal(byTask.get("gap").status, "partial");
  ctx.origin.parentCallId = "new-call";
  const conflict = await invoke(ctx, plan(task("again", { factKeys: ["gap"] })), "delegate_tasks");
  assert.equal(conflict.isError, true);
  assert.ok(conflict.content.includes(byTask.get("gap").id), conflict.content);
  assert.match(conflict.content, /status=partial.*manage_agents.*重试/);
});

test("连接在不同模型间共用槽位，默认六路，连续慢首片折半，低延迟成功逐级恢复", async (t) => {
  const { ChildCapacity } = load("packages/subagent/subagent-orchestration/src/capacity.ts");
  const capacity = new ChildCapacity();
  let now = 0, busy = 0, peak = 0;
  t.mock.method(performance, "now", () => now);
  const run = async (index, ms = 0, maxConcurrency) => {
    const ctx = { userId: "u", sessionId: "s", provider: { id: "m" + index, connectionId: "shared", maxConcurrency,
      async *stream() {
        peak = Math.max(peak, ++busy);
        await delay(2);
        busy--;
        now += ms;
        yield { type: "text", delta: "ok" };
        yield done;
      } } };
    const limited = capacity.bind(ctx, new AbortController().signal, { pause: () => () => {} });
    for await (const chunk of limited.provider.stream({})) assert.ok(chunk);
  };
  const batch = async (size, cap) => {
    peak = 0;
    await Promise.all(Array.from({ length: size }, (_, i) => run(i, 0, cap)));
    return peak;
  };
  assert.equal(await batch(8), 6);
  assert.equal(await batch(4, 1), 1);
  assert.equal(await batch(8, 7), 7);
  await run(1, 31_000);
  await run(2, 31_000);
  assert.equal(await batch(4), 3);
  assert.equal(await batch(4), 4);
  capacity.resize({ provider: 2 });
  assert.equal(await batch(4, 7), 2);
});

test("首包超时和连接中断对当前连接折半，主动取消和其他连接不受影响", async () => {
  const { ChildCapacity } = load("packages/subagent/subagent-orchestration/src/capacity.ts");
  const capacity = new ChildCapacity({ provider: 4 });
  const run = async (connectionId, stream, controller = new AbortController()) => {
    const ctx = { sessionId: "s", userId: "u", provider: { id: "m", connectionId, stream } };
    const bound = capacity.bind(ctx, controller.signal, { pause: () => () => {}, firstTokenTimeoutMs: 50 });
    for await (const chunk of bound.provider.stream({})) assert.ok(chunk);
  };
  const peak = async (key) => {
    let n = 0, max = 0;
    await Promise.all(Array.from({ length: 4 }, () => run(key, async function* () {
      max = Math.max(++n, max);
      await delay(2);
      n--;
      yield { type: "text", delta: "ok" };
      yield done;
    })));
    return max;
  };
  await assert.rejects(run("slow", async function* ({ signal }) {
    await delay(300, undefined, { signal });
  }), { name: "FirstTokenTimeoutError" });
  await assert.rejects(run("lost", async function* () {
    throw Object.assign(new Error("断开"), { cause: { code: "ECONNRESET" } });
  }), /断开/);
  const stop = new AbortController();
  await assert.rejects(run("cancel", async function* () { stop.abort(); }, stop), { name: "AbortError" });
  assert.equal(await peak("slow"), 2);
  assert.equal(await peak("lost"), 2);
  assert.equal(await peak("cancel"), 4);
  assert.equal(await peak("healthy"), 4);
});

test("单事实分支补证时仅保留分工键，持续越界不能冒充完成", async (t) => {
  for (const repair of [true, false]) {
    const prompts = [];
    const ctx = fixture(t, async function* ({ messages }) {
      prompts.push(messages.at(-1).content);
      const body = JSON.parse(answer("batch").delta);
      if (prompts.length === 1 || !repair) body.facts.push(fact("unassigned"));
      yield { type: "text", delta: JSON.stringify(body) };
      yield done;
    });
    const [id] = await spawn(ctx, task("batch"));
    await wait(ctx, "all");
    const final = getSubagentTask(ctx, id);
    assert.equal(prompts.length, 2);
    assert.match(prompts[1], /facts 仅允许这些 key：\["batch"\]/);
    assert.equal(final.status, repair ? "completed" : "partial");
    assert.deepEqual(final.result.facts.map((item) => item.key), ["batch"]);
    if (!repair) assert.match(final.result.unresolved.join(" "), /分工范围以外/);
  }
});

test("容量轨迹在同步领取时取样，排队与首片分离，适配器不接收回调", async () => {
  const { ChildCapacity } = load("packages/subagent/subagent-orchestration/src/capacity.ts");
  const capacity = new ChildCapacity({ provider: 3 });
  const samples = [];
  const ctx = { userId: "u", sessionId: "s", provider: { id: "m", async *stream(req) {
    assert.ok(!("onCapacity" in req));
    await delay(5);
    yield { type: "text", delta: "ok" };
    yield done;
  } } };
  const limited = capacity.bind(ctx, new AbortController().signal, { pause: () => () => {} });
  await Promise.all(Array.from({ length: 6 }, async () => {
    for await (const chunk of limited.provider.stream({ onCapacity: (s) => samples.push(s) })) assert.ok(chunk);
  }));
  assert.deepEqual(samples.slice(0, 3).map((s) => s.active), [1, 2, 3]);
  assert.equal(samples.filter((s) => s.queued).length, 3);
  assert.ok(samples.every((s) => s.limit === 3 && s.active <= 3 && s.queueMs >= 0 && s.firstTokenMs >= 0));
});

test("同一目标跨批与跨轮重试保持身份，重放不重扣，预算拒绝整批回滚", async (t) => {
  const { inspectWorkflowTasks } = load("packages/subagent/subagent-recovery/src/workflow-store.ts");
  const ctx = fixture(t, async function* ({ messages }) { yield answer(messages[1].content); yield done; });
  const name = "A_SUBAGENT_GOAL_TASKS";
  const saved = process.env[name];
  t.after(() => { if (saved === undefined) delete process.env[name]; else process.env[name] = saved; });
  process.env[name] = "3";
  const [first] = await spawn(ctx, task("first"));
  const [second] = await spawn(ctx, task("second"));
  await wait(ctx, "all");
  const rejected = await invoke(ctx, plan(task("third"), task("fourth")), "delegate_tasks");
  assert.match(rejected.content, /目标预算不足/);
  const count = () => workflowDb().prepare("SELECT count(*) AS n FROM subagent_tasks WHERE session_id=?").get(ctx.sessionId).n;
  assert.equal(count(), 2);
  const retry = () => ctx.orchestrator.start({}, ctx, { runId: "new", inputId: "new", retryOf: first }).finished;
  const next = await retry();
  assert.equal((await retry()).id, next.id);
  const view = inspectWorkflowTasks(ctx, [first, second, next.id]);
  assert.notEqual(view.get(first).workflowId, view.get(second).workflowId);
  assert.deepEqual([...view.values()].map((v) => v.goalId), ["input", "input", "input"]);
  assert.equal(view.get(next.id).logicalTaskId, first);
  assert.equal(view.get(second).logicalTaskId, second);
  assert.equal(count(), 3);
  assert.equal(inspectWorkflowTasks({ ...ctx, userId: "other" }, [first]).size, 0);
  assert.match((await invoke(ctx, plan(task("extra")), "delegate_tasks")).content, /目标预算不足/);
});

test("目标额度分别拦截 Token、步骤与工具总额，回滚后不占用任务或事实键", async (t) => {
  const ctx = fixture(t, async function* () { yield answer("budget"); yield done; });
  const draft = plan(task("budget", { budget: { tokens: 4000, steps: 3, toolCalls: 2 } }));
  for (const field of ["TOKENS", "STEPS", "TOOL_CALLS"]) {
    const name = "A_SUBAGENT_GOAL_" + field;
    const saved = process.env[name];
    try {
      process.env[name] = "1";
      assert.match((await invoke(ctx, draft, "delegate_tasks")).content, /目标预算不足/);
    } finally { if (saved === undefined) delete process.env[name]; else process.env[name] = saved; }
  }
  await result(ctx, draft, "delegate_tasks");
  await wait(ctx, "all");
});

test("独立分工跨批换事实键仍识别重复，改变验收范围可以再次委派", async (t) => {
  const ctx = fixture(t, async function* () { yield answer("one"); yield done; });
  const [id] = await spawn(ctx, task("one", { task: "核对 A" }));
  await wait(ctx, "all");
  const next = task("two", { task: "核对   Ａ" });
  const rejected = await invoke(ctx, plan(next), "delegate_tasks");
  assert.ok(rejected.isError);
  assert.ok(rejected.content.includes(id));
  await spawn(ctx, { ...next, acceptance: ["另一项验收"] });
  await wait(ctx, "all");
});

test("显式事实依赖仅投递指定原文，纯漏项不影响独立审阅，整任务依赖仍阻塞", async (t) => {
  const seen = [];
  const ctx = fixture(t, async function* ({ messages }) {
    const key = messages[1].content;
    if (key === "up") {
      yield { type: "text", delta: JSON.stringify({ facts: [fact("ok"), fact("private")],
        checks: [{ index: 1, met: true, evidenceIds: ["C1"] }], unresolved: [] }) };
    } else {
      seen.push(JSON.stringify(messages));
      yield answer(key);
    }
    yield done;
  });
  const [up, scoped, strict, missing] = await spawn(ctx, task("up", { factKeys: ["ok", "private", "missing"] }),
    task("scoped", { role: "review", dependsOn: ["up"], requiredFactKeys: ["ＯＫ"] }),
    task("strict", { dependsOn: ["up"] }), task("absent", { dependsOn: ["up"], requiredFactKeys: ["missing"] }));
  await wait(ctx, "all");
  assert.deepEqual([up, scoped, strict, missing].map((id) => getSubagentTask(ctx, id).status),
    ["partial", "completed", "blocked", "blocked"]);
  assert.equal(seen.length, 1);
  assert.match(seen[0], /D1\.1/);
  assert.doesNotMatch(seen[0], /private|D1\.2/);
  const inputs = JSON.parse(workflowDb().prepare("SELECT inputs FROM workflow_attempts WHERE task_id=?").get(scoped).inputs);
  assert.deepEqual(inputs[0].requiredFactKeys, ["ok"]);
  assert.equal(inputs[0].source, up);
  assert.equal(inputs[0].version, 0);
});

test("显式事实依赖拒绝冲突、无效引文、额外事实、模型疑点和不安全计划", async (t) => {
  const { parseDelegationPlan } = load("packages/subagent/subagent-orchestration/src/plan-compiler.ts");
  const down = task("down", { dependsOn: ["up"], requiredFactKeys: ["ok"] });
  const up = task("up", { factKeys: ["ok", "other"] });
  for (const patch of [{ requiredFactKeys: [] }, { requiredFactKeys: ["bad"] }, { requiredFactKeys: ["ok","OK"] },
    { dependsOn: [] }, { channel: "room" }, { role: "implementation", writePaths: ["x.txt"] }]) {
    assert.throws(() => parseDelegationPlan(plan(up, { ...down, ...patch })));
  }
  for (const patch of [{ facts: [fact("ok"), fact("other"), { ...fact("other"), value: "不一致" }] },
    { facts: [fact("ok"), { ...fact("other"), quote: "无效" }] }, { facts: [fact("ok"), fact("extra")] },
    { unresolved: ["需复核"] }, { review: { reason: "有歧义" } }, { checks: [] }]) {
    const ctx = fixture(t, async function* () {
      yield { type: "text", delta: JSON.stringify({ facts: [fact("ok")], checks: [{ index: 1, met: true, evidenceIds: ["C1"] }],
        unresolved: [], ...patch }) };
      yield done;
    });
    const [, id] = await spawn(ctx, up, down);
    await wait(ctx, "all");
    assert.equal(getSubagentTask(ctx, id).status, "blocked", JSON.stringify(patch));
  }
});

test("失败流已返回内容时估算扣费，真实轨迹保留两次领取且不伪造上游回执", async (t) => {
  const { createConversationTrace } = load("packages/conversation-trace/src/recorder.ts");
  const { workflowMetrics } = await import("../../../evals/checks.mjs");
  let count = 0;
  const ctx = fixture(t, async function* () {
    if (!count++) {
      yield { type: "reasoning", delta: "核对库存" };
      yield { type: "tool_call_delta", index: 0, delta: "部分参数" };
      throw Object.assign(new Error("断流"), { code: "ECONNRESET" });
    }
    yield answer("test");
    yield { ...done, usage: { inputTokens: 50, outputTokens: 12 } };
  });
  ctx.retryPolicy = { maxRetries: 1, baseDelayMs: 1, maxDelayMs: 2 };
  ctx.trace = { recorder: createConversationTrace({ sessionId: ctx.sessionId, ...ctx.origin, model: "fixture", effort: "default" }), step: 1 };
  const [id] = await spawn(ctx, task("test"));
  await wait(ctx, "all");
  const taskRecord = getSubagentTask(ctx, id);
  assert.equal(taskRecord.status, "completed");
  assert.ok(taskRecord.progress.estimated);
  assert.ok(taskRecord.progress.inputTokens > 50);
  assert.ok(taskRecord.progress.outputTokens >= 20);
  const metrics = workflowMetrics(workflowDb().prepare("PRAGMA database_list").get().file, ctx.sessionId);
  assert.deepEqual(metrics.child, { requests: 2, tokens: 62, missing: 1, estimated: 0 });
  assert.equal(metrics.samples, 2);
  assert.deepEqual(metrics.branches, [id]);
  assert.ok(metrics.maxFirstTokenMs !== null);
});

test("六个独立分支在三个连接槽位下排队，持久化轨迹直接满足 ST06 并发断言", async (t) => {
  const { createConversationTrace } = load("packages/conversation-trace/src/recorder.ts");
  const { inspectWorkflowTasks } = load("packages/subagent/subagent-recovery/src/workflow-store.ts");
  const { workflowMetrics, checkSubagentTasks } = await import("../../../evals/checks.mjs");
  const ctx = fixture(t, async function* ({ messages }) {
    await delay(5);
    yield answer(messages[1].content);
    yield { ...done, usage: { inputTokens: 20, outputTokens: 10 } };
  });
  ctx.provider.maxConcurrency = 3;
  ctx.trace = { recorder: createConversationTrace({ sessionId: ctx.sessionId, ...ctx.origin, model: "fixture", effort: "default" }), step: 1 };
  const ids = await spawn(ctx, ...Array.from({ length: 6 }, (_, i) => task("branch-" + i)));
  await wait(ctx, "all");
  const workflows = inspectWorkflowTasks(ctx, ids);
  const tasks = ids.map((id) => ({ ...getSubagentTask(ctx, id), workflow: workflows.get(id) }));
  const metrics = workflowMetrics(workflowDb().prepare("PRAGMA database_list").get().file, ctx.sessionId);
  assert.equal(metrics.total.tokens, 180);
  const { default: suite } = await import("../../../evals/subagent-stress.json", { with: { type: "json" } });
  const rule = suite.cases.find((item) => item.id === "ST06").checks.subagentTasks;
  checkSubagentTasks(tasks, rule, (ok, detail) => assert.ok(ok, detail), metrics);
  assert.equal(metrics.peak, 3);
  assert.ok(metrics.queued >= 3);
});

test("口语分工仅声明交付物，自动补齐调研权限、审阅依赖和事实键", () => {
  const { parseDelegationPlan } = load("packages/subagent/subagent-orchestration/src/plan-compiler.ts");
  const assignments = [
    { task: "调研存储", writePaths: ["docs/research.md"] },
    { task: "写网页", role: "implementation", writePaths: ["todo.html"] },
    { task: "检查无障碍", role: "review", paths: ["todo.html"] },
  ];
  const parsed = parseDelegationPlan({ objective: "待办", assignments });
  assert.deepEqual(parsed.dependencies, [[], [], [1]]);
  assert.equal(parsed.tasks[0].role, "research");
  assert.equal(parsed.tasks[0].factKeys, undefined);
  assert.equal(parsed.tasks[2].factKeys.length, 1);
  assert.ok(parsed.tasks.every(t => t.plan.length && t.acceptance.length));
  assert.equal(new Set(parsed.taskKeys).size, 3);
  assert.throws(() => parseDelegationPlan({ objective: "待办", assignments, dispatch: "background" }), /后台写入/);
  assert.throws(() => parseDelegationPlan({ objective: "待办", assignments: [{ ...assignments[0], feedbackTo: "t2" }, assignments[1]] }), /feedbackTo/);
});

test("research 截断后保留工具，只能写指定文件并通过短名读取终态", async t => {
  let attempts = 0;
  const ctx = fixture(t, async function* ({ tools, maxOutputTokens }) {
    attempts++;
    assert.equal(maxOutputTokens, undefined);
    assert.ok(tools.some(x => x.name === "write_file"));
    assert.ok(!tools.some(x => x.name === "run_command"));
    if (attempts === 1) {
      yield call("write_file", { path: "docs/research.md", content: "truncated" });
      yield { type: "done", finishReason: "length" };
      return;
    }
    if (attempts === 2) yield call("write_file", { path: "docs/other.md", content: "denied" });
    else if (attempts === 3) yield call("write_file", { path: "docs/research.md", content: "ok" });
    else yield { type: "text", delta: written.delta.replace("E1.1", "E3.1") };
    yield done;
  });
  enableWrites(t, ctx);
  let approvals = 0;
  ctx.confirm = async () => { approvals++; return true; };
  const [id] = await spawn(ctx, { task: "提交调研", role: "research", taskKey: "doc", writePaths: ["docs/research.md"] });
  const receipt = await wait(ctx, "all", { taskIds: ["doc"] });
  assert.equal(receipt.results[0].taskId, id);
  assert.equal(receipt.results[0].status, "completed", JSON.stringify(receipt));
  assert.equal(approvals, 1);
  assert.deepEqual(getSubagentTask(ctx, id).result.writtenPaths, ["docs/research.md"]);
  const fs = await import("node:fs");
  assert.equal(fs.existsSync(ctx.workspace + "/docs/other.md"), false);
  assert.equal(fs.readFileSync(ctx.workspace + "/docs/research.md", "utf8"), "ok");
});

for (const [dispatch, exhausted] of [["all", false], ["async", false], ["all", true]]) test(
  exhausted ? "第四版仍失败时保留全部退出码，不再唤醒编码方写第五版" : `联调 ${dispatch} 自动等首版、失败回传、原分支修复与复测，父轮只等待一次`, { timeout: 5000 }, async t => {
  const { writeFile } = load("packages/tools/src/files.ts");
  const { openSessionWorkspace } = load("packages/workspace/src/session-workspace.ts");
  const { sandboxInfo } = load("packages/sandbox/src/sandbox.ts");
  t.mock.method(load("packages/sandbox/src/sandbox.ts"), "sandboxInfo", () => ({ ...sandboxInfo(), mode: "seatbelt" }));
  const actions = [];
  const command = { spec: { name: "run_command", description: "测试", parameters: { type: "object", properties: { command: { type: "string" } } } },
    run: async () => {
      const passed = !exhausted && actions.includes("code2");
      actions.push(passed ? "pass" : "fail");
      return { status: passed ? "ok" : "error", content: JSON.stringify({ exitCode: passed ? 0 : 1, timedOut: false }) };
    } };
  t.mock.method(registry, "findTool", name => name === "write_file" ? writeFile : name === "run_command" ? command : undefined);
  t.mock.method(registry, "toolSpecs", () => [writeFile.spec, command.spec]);
  const ctx = fixture(t, async function* ({ messages }) {
    const key = messages[1].content;
    const n = messages.filter(m => m.role === "tool").length;
    if (key === "code" && n < (exhausted ? 5 : 2)) {
      actions.push("code" + (n + 1));
      yield call("write_file", { path: "calc.py", content: "v" + n }, "w" + n);
    } else if (key === "test" && !n) {
      actions.push("test");
      yield call("write_file", { path: "test.py", content: "assert" });
    } else if (key === "test" && n < (exhausted ? 6 : 3)) yield call("run_command", { command: "test" }, "t" + n);
    else yield written;
    yield done;
  });
  ctx.workspace = openSessionWorkspace("u", ctx.sessionId).workspace;
  ctx.confirm = async () => true;
  const registered = await result(ctx, { ...plan(writer("code", { writePaths: ["calc.py"] }),
    writer("test", { writePaths: ["test.py"], tools: ["write_file", "run_command"], feedbackTo: "code" })), dispatch }, "delegate_tasks");
  const [a, b] = registered.results.map(x => x.taskId);
  const receipts = dispatch === "all" ? registered : await wait(ctx, "all");
  assert.equal(ctx.parent.board.hasBackground, false);
  assert.deepEqual(ctx.parent.board.unread, []);
  if (exhausted) {
    assert.deepEqual(actions, ["code1", "test", "fail", "code2", "fail", "code3", "fail", "code4", "fail"]);
    assert.ok(receipts.results.every(r => r.status !== "completed"));
    assert.deepEqual(getSubagentTask(ctx, b).result.verification.map(v => v.exitCode), [1, 1, 1, 1]);
    return;
  }
  assert.deepEqual(actions, ["code1", "test", "fail", "code2", "pass"], JSON.stringify(receipts));
  assert.deepEqual(receipts.results.map(r => r.status), ["completed", "completed"]);
  const letters = workflowDb().prepare("SELECT body,received_at FROM subagent_mail WHERE session_id=? ORDER BY rowid").all(ctx.sessionId);
  assert.deepEqual(letters.map(l => l.body), ["READY", "FAIL", "FIXED", "PASS"]);
  assert.ok(letters.every(l => l.received_at));
  assert.equal(getSubagentTask(ctx, a).progress.steps, 3);
  assert.deepEqual(getSubagentTask(ctx, b).result.verification.map(v => v.exitCode), [1, 0]);
});
