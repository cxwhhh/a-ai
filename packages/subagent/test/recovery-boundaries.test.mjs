import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { data, db, load, overrides, store } from "../../../tests/fixtures/agent-runtime.mjs";

const { SubagentOrchestrator, runSubagentTool } = load("packages/subagent/src/subagent.ts");
const { ParentDelegation } = load("packages/subagent/subagent-orchestration/src/delegation-policy.ts");
const { getSubagentTask } = load("packages/subagent/subagent-recovery/src/ownership-claim.ts");
const { openSessionWorkspace } = load("packages/workspace/src/session-workspace.ts");
const { writeFile } = load("packages/tools/src/files.ts");
const { runCommand } = load("packages/tools/src/run-command.ts");
const sandbox = load("packages/sandbox/src/sandbox.ts");
const registry = overrides["packages/tool-runtime/src/index.ts"];

const done = { type: "done", finishReason: "stop" };
const call = (name, args) => ({ type: "tool_call", call: { name, id: name, arguments: JSON.stringify(args) } });
const contract = (task, factKeys) => ({
  task, role: "analysis", plan: ["核对"], acceptance: ["与原文一致"], factKeys, contextMessages: ["source"], tools: [],
});
const answer = (rows, ref = "C1") => ({ type: "text", delta: JSON.stringify({
  summary: "核对完成", checks: [{ index: 1, met: true, evidenceIds: [ref] }],
  facts: rows.map(([key, quote]) => ({ key, value: quote, quote, evidenceIds: [ref] })), unresolved: [],
}) });
const plan = (objective, assignments) => ({ objective, assignments, reason: "并行核对", synthesis: "汇总" });

function fixture(t, stream, content = "苹果库存。梨库存。草莓库存。") {
  const orchestrator = new SubagentOrchestrator();
  const parent = new ParentDelegation();
  const session = store.createSession("u", undefined, undefined, true);
  session.messages = [{ id: "source", role: "user", content, createdAt: 1 }];
  t.after(async () => { await parent.close(); await orchestrator.close(); });
  return { session, sessionId: session.id, userId: "u", workspace: data, disabled: {}, registry,
    provider: { id: "mock", stream }, parent, orchestrator, origin: { runId: "r", inputId: "i", parentCallId: "p" } };
}

function nextRound(t, ctx) {
  const parent = new ParentDelegation();
  t.after(() => parent.close());
  return { ...ctx, parent, interruptedInputId: ctx.origin.inputId, origin: { runId: "r2", inputId: "i2", parentCallId: "p2" } };
}

async function invoke(ctx, name, args, id) {
  const result = await runSubagentTool({ id, name, arguments: JSON.stringify(args) },
    { ...ctx, origin: { ...ctx.origin, parentCallId: id } });
  assert.equal(result.isError, false, result.content);
  return JSON.parse(result.content.match(/\x60{3}json\n([\s\S]+?)\n\x60{3}/)[1]).results;
}

for (const [label, failed, rerun, restricted] of [
  ["只落盘未执行验证", false, false],
  ["已验证但退出码非零", true, false],
  ["失败后重新验证通过", true, true],
  ["恢复时命令工具被禁用，再次中断后仍需补测", true, false, true],
]) test("恢复写任务：" + label, async (t) => {
  // 使用实际写入与磁盘核验，只有命令执行和模型由确定性的测试替身提供。
  let runs = 0, step = 0, recovering = false;
  const runner = { ...runCommand, async run() {
    runs++;
    return { isError: !recovering, content: JSON.stringify({ exitCode: recovering ? 0 : 1, timedOut: false }) };
  } };
  const tools = [writeFile, runner];
  t.mock.method(sandbox, "sandboxInfo", () => ({ mode: "docker" }));
  t.mock.method(registry, "findTool", (name) => tools.find((tool) => tool.spec.name === name));
  t.mock.method(registry, "toolSpecs", () => tools.map((tool) => tool.spec));
  let sawReminder = false;
  const ctx = fixture(t, async function* ({ messages }) {
    if (recovering) sawReminder ||= JSON.stringify(messages).includes("verificationRequired");
    if (++step === 1) yield call("write_file", { path: "calc.js", content: "export const x = 999;\n" });
    else if ((!recovering && failed && step === 2) || (recovering && rerun && runs === 1)) {
      yield call("run_command", { command: "npm test" });
    } else yield answer([], "E1.1");
    yield done;
  });
  ctx.confirm = async () => true;
  ctx.workspace = openSessionWorkspace("u", ctx.sessionId).workspace;
  const task = { role: "implementation", task: "修改 calc.js 并测试", plan: ["修改", "验证"],
    paths: ["calc.js"], writePaths: ["calc.js"], tools: ["write_file", "run_command"], acceptance: ["修改后验证通过"] };
  // 显式请求已禁用工具会在准入时拒绝。这里测试使用默认工具目录的旧任务。
  if (restricted) delete task.tools;
  const [initial] = await invoke(ctx, "delegate_tasks", plan("修改并验证", [task]), "create");
  assert.equal(initial.status, "partial");
  assert.equal(getSubagentTask(ctx, initial.taskId).verificationPending, true);
  assert.equal(await readFile(path.join(ctx.workspace, "calc.js"), "utf8"), "export const x = 999;\n");
  assert.equal(runs, Number(failed));
  if (failed) assert.equal(initial.verification[0].exitCode, 1);
  recovering = true;
  const next = nextRound(t, ctx);
  if (restricted) next.disabled = { run_command: "本轮禁止执行命令" };
  const [result] = await invoke(next, "recover_subagent_tasks", { taskIds: [initial.taskId] }, "recover");
  assert.equal(sawReminder, true);
  assert.notEqual(result.taskId, initial.taskId);
  assert.deepEqual(result.writtenPaths, ["calc.js"]);
  assert.equal(result.status, rerun ? "completed" : "partial");
  assert.equal(runs, Number(failed) + Number(rerun));
  assert.equal(getSubagentTask(ctx, result.taskId).verificationPending, !rerun);
  if (rerun) assert.equal(result.verification.at(-1).exitCode, 0);
  if (restricted) {
    const third = nextRound(t, next);
    third.origin = { runId: "r3", inputId: "i3", parentCallId: "p3" };
    third.provider = { id: "mock", async *stream() { throw Error("再次中断"); } };
    const [interrupted] = await invoke(third, "recover_subagent_tasks", { taskIds: [initial.taskId] }, "recover-again");
    assert.equal(interrupted.retryOf, result.taskId);
    assert.equal(interrupted.status, "partial");
    assert.equal(getSubagentTask(ctx, interrupted.taskId).verificationPending, true);
  }
});

test("重复派发复用同一任务，目标或编号变化时整批拒绝，新父轮可重新派发", async (t) => {
  let calls = 0;
  const ctx = fixture(t, async function* ({ messages }) {
    calls++;
    const city = JSON.stringify(messages).includes("查大阪") ? "大阪" : "东京";
    yield answer([[messages[1].content.includes("苹果") ? "stock:apple" : "stock:pear", city + "库存"]]);
    yield done;
  }, "东京库存。大阪库存。");
  const tasks = [contract("核对苹果", ["stock:apple"]), contract("核对梨", ["stock:pear"])];
  const input = plan("查东京", tasks);
  const first = await invoke(ctx, "delegate_tasks", input, "first");
  assert.deepEqual(await invoke(ctx, "delegate_tasks", input, "same"), first);
  for (const changed of [plan("查大阪", tasks), plan("查东京", [tasks[0], { ...tasks[1], taskKey: "other" }])]) {
    assert.throws(() => ctx.orchestrator.startPlan(changed, ctx, ctx.origin, ctx.parent),
      (error) => error.status === 409 && /整体目标或 taskKey/.test(error.message));
  }
  assert.equal(calls, 2);
  const fresh = await invoke(nextRound(t, ctx), "delegate_tasks", plan("查大阪", tasks), "fresh");
  assert.deepEqual(fresh.map((r) => r.facts[0].value), ["大阪库存", "大阪库存"]);
  assert.equal(calls, 4);
});

test("同一父轮已经尝试恢复且再次失败时，不再提示可恢复", async (t) => {
  let calls = 0;
  const ctx = fixture(t, async function* () { calls++; throw Error("模拟中断"); });
  const first = await ctx.orchestrator.start({ task: "核对库存", tools: [] }, ctx, ctx.origin, ctx.parent).finished;
  const next = nextRound(t, ctx);
  const recover = (args, id) => invoke(next, "recover_subagent_tasks", args, id);
  const ids = { taskIds: [first.id] };
  assert.equal((await recover({}, "inspect"))[0].canRecover, true);
  const [failed] = await recover(ids, "retry");
  assert.equal(failed.status, "failed");
  assert.equal((await recover({}, "inspect-again"))[0].canRecover, false);
  await assert.rejects(next.orchestrator.recoverTasks(ids.taskIds, next, next.origin, next.parent, next.interruptedInputId),
    (error) => error.status === 409 && /同一父轮重复恢复/.test(error.message));
  assert.equal(calls, 2);
});

test("取消后未答的八条补充完整重投，已回答的消息不再投递", { timeout: 5000 }, async (t) => {
  const ready = Promise.withResolvers();
  const requests = [];
  const ctx = fixture(t, async function* ({ messages, signal }) {
    requests.push(messages.filter((m) => m.content.startsWith("【用户直接补充】")).map((m) => m.content));
    if (requests.length === 1) {
      ready.resolve();
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      return;
    }
    yield { type: "text", delta: "已核对" };
    yield done;
  });
  const job = ctx.orchestrator.start({ task: "整理库存", role: "analysis", tools: [] }, ctx, ctx.origin);
  await ready.promise;
  const notes = Array.from({ length: 8 }, (_, i) => "独立补充编号-" + i);
  for (const note of notes) ctx.orchestrator.sendMessage(ctx, job.record.id, note);
  ctx.orchestrator.cancel(ctx, job.record.id);
  assert.equal((await job.finished).result.dialogue.unanswered, 8);
  const retry = (id) => ctx.orchestrator.start({}, ctx, { runId: id, inputId: id, retryOf: id }).finished;
  const result = await retry(job.record.id);
  assert.equal(result.result.dialogue.unanswered, 0);
  assert.deepEqual(result.result.dialogue.messages, notes);
  await retry(result.id);
  assert.deepEqual(requests, [[], notes.map((note) => "【用户直接补充】" + note), []]);
});

test("增量补证只继承省略的事实，显式无效引文不能沿用旧值", async (t) => {
  const rows = [["stock:apple", "苹果库存"], ["stock:pear", "梨库存"], ["stock:berry", "草莓库存"]];
  for (const invalid of [false, true]) {
    let step = 0;
    const ctx = fixture(t, async function* () {
      const extra = invalid ? [["stock:apple", "不存在的原文"]] : [];
      yield answer(++step === 1 ? rows.slice(0, 1) : [...extra, ...rows.slice(1)]);
      yield done;
    });
    const input = contract("盘点", rows.map(([key]) => key));
    const task = await ctx.orchestrator.start(input, ctx, ctx.origin).finished;
    assert.equal(step, 2);
    assert.equal(task.status, invalid ? "partial" : "completed");
    assert.deepEqual(task.result.facts.map((f) => f.value), rows.slice(Number(invalid)).map(([, value]) => value));
  }
});

test("首轮事实已齐但仍声明缺口时，无效补证不能清空未完成事项", async (t) => {
  let calls = 0;
  const ctx = fixture(t, async function* () {
    const initial = JSON.parse(answer([["stock:apple", "苹果库存"]]).delta);
    initial.unresolved = ["统计口径仍需核实"];
    yield { type: "text", delta: ++calls === 1 ? JSON.stringify(initial) : "无效答复" };
    yield done;
  });
  const task = await ctx.orchestrator.start(contract("核对库存", ["stock:apple"]), ctx, ctx.origin).finished;
  assert.equal(calls, 2);
  assert.equal(task.status, "partial");
  assert.ok(task.result.unresolved.length > 0);
});

test("长消息和文本产物仅发送预览，按编号回读尾段并验证，检查点不复制整段原文", async (t) => {
  for (const artifact of [false, true]) {
    const tail = "东京库存已确认";
    const content = "预览".repeat(800) + "不应落库".repeat(3000) + "。" + tail;
    let first, offered, snapshot;
    const ctx = fixture(t, async function* ({ messages, tools }) {
      if (!first) {
        first = JSON.stringify(messages);
        offered = tools?.some((tool) => tool.name === "read_evidence");
        yield call("read_evidence", { evidenceId: "C1", query: "东京库存" });
      } else {
        snapshot = db().prepare("SELECT snapshot FROM subagent_tasks WHERE session_id=?").get(ctx.sessionId).snapshot;
        yield answer([["stock:tokyo", messages.at(-1).content.includes(tail) ? tail : "缺失"]]);
      }
      yield done;
    }, content);
    const input = contract("核对东京", ["stock:tokyo"]);
    if (artifact) {
      ctx.session.artifacts = [{ id: "art", content }];
      delete input.contextMessages;
      input.contextArtifacts = ["art"];
    }
    const task = await ctx.orchestrator.start(input, ctx, ctx.origin).finished;
    assert.equal(offered, true);
    assert.ok(!first.includes(tail));
    assert.ok(snapshot.includes(tail) && !snapshot.includes("不应落库".repeat(100)));
    assert.equal(task.status, "completed");
    assert.equal(task.result.facts[0].quote, tail);
    const source = artifact ? ctx.session.artifacts[0] : ctx.session.messages[0];
    source.content = content.replace(tail, "库存已更新");
    const changed = await ctx.orchestrator.start(input, ctx, ctx.origin).finished;
    assert.notEqual(changed.id, task.id);
  }
});
