import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { data, load, overrides, runAgent, store } from "../../../tests/fixtures/agent-runtime.mjs";

const { SubagentOrchestrator, runSubagentTool } = load("packages/subagent/src/subagent.ts");
const { ParentDelegation } = load("packages/subagent/subagent-orchestration/src/delegation-policy.ts");
const { getSubagentTask } = load("packages/subagent/subagent-recovery/src/ownership-claim.ts");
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
  const [a, b, c] = await spawn(ctx, task("a"), task("b"), task("c", { budget: { idleTimeoutMs: 20 } }));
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
      yield done;
    } } };
    const service = capacity.bind(ctx, new AbortController().signal, { pause: () => () => {} }, priority);
    for await (const chunk of service.provider.stream({})) assert.equal(chunk.type, "done");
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
