import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import { data, db, load, overrides, store } from "../../../tests/fixtures/agent-runtime.mjs";

const { SubagentOrchestrator } = load("packages/subagent/src/subagent.ts");
const { ParentDelegation } = load("packages/subagent/subagent-orchestration/src/delegation-policy.ts");
const { inspectWorkflowTask: inspect, readWorkflowEvents, leaseFor, park } = load("packages/subagent/subagent-recovery/src/workflow-store.ts");
const { startQueuedTask, updateQueuedPlan, settleTask, checkpointTask } = load("packages/subagent/subagent-recovery/src/ownership-claim.ts");
const task = (key, dependsOn = []) => ({ task: key, taskKey: key, role: "analysis", tools: [], plan: ["核对"],
  contextMessages: ["source"], acceptance: ["核对"], factKeys: [key], dependsOn });
const plan = (...assignments) => ({ objective: "核对", reason: "分工", synthesis: "合并", dispatch: "async", assignments });
const origin = { runId: "run", inputId: "input", parentCallId: "call" };

function fixture(t, mode = "workflow", capacity = 4) {
  const reports = [], calls = [], gate = Promise.withResolvers();
  const service = new SubagentOrchestrator({ global: capacity }, mode, (report) => reports.push(report));
  const parent = new ParentDelegation();
  const session = store.createSession("u");
  session.messages = [{ id: "source", role: "user", content: "库存", createdAt: 1 }];
  const ctx = { session, sessionId: session.id, userId: "u", workspace: data, disabled: {},
    registry: overrides["packages/tool-runtime/src/index.ts"],
    provider: { id: "mock", async *stream({ messages, signal }) {
      const key = messages[1].content;
      calls.push(key);
      if (key === "a" && !signal.aborted) await Promise.race([gate.promise,
        new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))]);
      yield { type: "text", delta: JSON.stringify({ summary: key,
        facts: [{ key, value: "库存", quote: "库存", evidenceIds: ["C1"] }],
        checks: [{ index: 1, met: true, evidenceIds: ["C1"] }], unresolved: [] }) };
      yield { type: "done", finishReason: "stop" };
    } } };
  const submit = (draft) => service.startPlan(draft, ctx, origin, parent).assignments;
  t.after(async () => { gate.resolve(); await parent.close(); await service.close(); });
  return { submit, service, ctx, parent, reports, calls, gate };
}

test("旁路复用执行结果，仅执行一次，不产生新表写入", async (t) => {
  const { submit, ctx, calls, reports } = fixture(t, "shadow");
  const [job] = submit(plan(task("x")));
  assert.equal((await job.finished).status, "completed");
  await tick();
  assert.deepEqual(calls, ["x"]);
  assert.deepEqual(reports, [{ id: job.record.id, matches: true, unknownPhase: true }]);
  assert.equal(inspect(ctx, job.record.id), undefined);
});

test("只读试点不接管后台，原入口回执一致，重复提交不新增尝试", async (t) => {
  const { submit, ctx, calls, gate } = fixture(t, "readonly");
  const [job] = submit(plan(task("a")));
  const [same] = submit(plan(task("a")));
  const [background] = submit({ ...plan(task("b")), dispatch: "background" });
  assert.equal(same.record.id, job.record.id);
  assert.equal(inspect(ctx, background.record.id), undefined);
  gate.resolve();
  assert.equal((await job.finished).status, "completed");
  assert.equal((await background.finished).status, "completed");
  assert.deepEqual(calls.sort(), ["a", "b"]);
  assert.equal(inspect(ctx, job.record.id).task.epoch, 1);
});

test("旧等待版本被拒绝且投影回滚，互不相关的上游可继续结算，游标增量与会话隔离", async (t) => {
  const { submit, ctx, parent, service, gate } = fixture(t);
  const [a, b] = submit(plan(task("a"), task("b", ["a"])));
  const id = b.record.id, before = inspect(ctx, id);
  assert.equal(before.task.state, "pending");
  assert.equal(before.task.epoch, 0);
  service.replan(ctx, parent, id, "replace_task", "复核");
  const revised = inspect(ctx, id);
  assert.equal(revised.revision, 2);
  assert.throws(() => startQueuedTask(ctx, id, before.task.taskVersion), /版本/);
  assert.throws(() => updateQueuedPlan(ctx, b.record, [], "过期", before.task.taskVersion), /旧计划/);
  assert.equal(db().prepare("SELECT status FROM subagent_tasks WHERE id=?").get(id).status, "queued");
  assert.equal(inspect(ctx, id).seq, revised.seq);
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM workflow_plans WHERE task_id=?").get(id).n, 2);
  assert.equal(inspect({ ...ctx, userId: "unknown" }, id), undefined);
  assert.deepEqual(readWorkflowEvents({ ...ctx, userId: "unknown" }, before.workflowId), []);
  service.replan(ctx, parent, id, "replace_task", "b");
  gate.resolve();
  assert.equal((await a.finished).status, "completed");
  assert.equal((await b.finished).status, "completed");
  const end = inspect(ctx, id);
  assert.equal(end.workflowState, "succeeded");
  const events = readWorkflowEvents(ctx, end.workflowId, before.seq);
  assert.deepEqual(events.map((e) => e.seq), Array.from({ length: end.seq - before.seq }, (_, i) => before.seq + i + 1));
  assert.equal(startQueuedTask(ctx, id, end.task.taskVersion), undefined);
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM workflow_outputs WHERE task_id=?").get(id).n, 1);
  db().prepare("DELETE FROM sessions WHERE id=?").run(ctx.sessionId);
  for (const table of ["workflows", "workflow_events", "workflow_tasks", "workflow_attempts", "workflow_plans", "workflow_outputs"]) {
    const key = table === "workflows" ? "id" : table === "workflow_events" ? "workflow_id" : table === "workflow_tasks" ? "id" : "task_id";
    assert.equal(db().prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${key}=?`).get(key === "task_id" || table === "workflow_tasks" ? id : end.workflowId).n, 0);
  }
});

test("只有实际排队的模型进入容量等待，唤醒不更换尝试", async (t) => {
  const { submit, ctx, gate, calls } = fixture(t, "workflow", 1);
  const [a, b] = submit(plan(task("a"), task("b")));
  await tick();
  const waiting = inspect(ctx, b.record.id);
  assert.equal(waiting.task.wait.kind, "capacity");
  assert.deepEqual(calls, ["a"]);
  gate.resolve();
  await Promise.all([a.finished, b.finished]);
  const events = readWorkflowEvents(ctx, waiting.workflowId, 0, b.record.id);
  assert.deepEqual(events, readWorkflowEvents(ctx, waiting.workflowId).filter((e) => e.task_id === b.record.id));
  assert.deepEqual(readWorkflowEvents(ctx, waiting.workflowId, events[2].seq, b.record.id), events.slice(3));
  assert.deepEqual(readWorkflowEvents({ ...ctx, userId: "other" }, waiting.workflowId, 0, b.record.id), []);
  assert.deepEqual(events.map((e) => e.kind), ["registered", "inputs_ready", "claim", "park", "resume_step", "candidate", "accepted"]);
  assert.equal(events[3].wait_id, events[4].wait_id);
  assert.equal(events[3].wait_kind, "capacity");
  assert.equal(inspect(ctx, b.record.id).task.epoch, 1);
});

test("撤销代次或取消后迟到的等待、检查点和终态都不能覆盖结果", async (t) => {
  const { submit, ctx, service } = fixture(t);
  const [job] = submit(plan(task("a")));
  const id = job.record.id, lease = leaseFor(ctx, id);
  const stale = { ...lease, epoch: 0 };
  assert.equal(checkpointTask(ctx, id, {}, stale), false);
  assert.throws(() => settleTask(ctx, id, { status: "cancelled", evidence: [] }, [], {}, stale), /过期代次/);
  assert.equal(db().prepare("SELECT status FROM subagent_tasks WHERE id=?").get(id).status, "running");
  const wake = park(ctx, id, lease, "approval");
  assert.ok(service.cancel(ctx, id));
  assert.equal(inspect(ctx, id).task.state, "stopping");
  wake();
  assert.equal((await job.finished).status, "cancelled");
  assert.equal(inspect(ctx, id).task.state, "cancelled");
  assert.equal(settleTask(ctx, id, { status: "completed", evidence: [] }, [], {}, lease), false);
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM workflow_attempts WHERE task_id=? AND ended_at IS NULL").get(id).n, 0);
});

test("未移交的后台工作流即使旧引擎尝试接管也不能启动", async (t) => {
  const { submit, service, ctx } = fixture(t);
  const [job] = submit({ ...plan(task("a")), dispatch: "background" });
  await service.close(true);
  const next = new SubagentOrchestrator(undefined, "legacy");
  t.after(() => next.close());
  const result = await next.restoreBackground(async () => ctx);
  assert.deepEqual(result.resumed, []);
  assert.equal(inspect(ctx, job.record.id).task.state, "cancelled");
});

test("提交时缺少必需事实或写后验证未通过，旧表和输出表一起回滚", async (t) => {
  const { submit, ctx, gate } = fixture(t);
  const [job] = submit(plan(task("a")));
  const id = job.record.id, lease = leaseFor(ctx, id);
  const result = { status: "completed", summary: "无依据", evidence: [], progress: job.record.progress,
    acceptance: [{ met: true }], unresolved: [], facts: [] };
  assert.throws(() => settleTask(ctx, id, result, [], {}, lease), /验收未完成/);
  assert.throws(() => settleTask(ctx, id, { ...result, facts: [{ key: "a" }] }, [], { verificationPending: true }, lease), /验收未完成/);
  assert.equal(db().prepare("SELECT status FROM subagent_tasks WHERE id=?").get(id).status, "running");
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM workflow_outputs WHERE task_id=?").get(id).n, 0);
  gate.resolve();
  assert.equal((await job.finished).status, "completed");
});

test("整批登记失败时回滚兼容记录、尝试、快照和事件，模型零调用", async (t) => {
  const { submit, ctx, calls } = fixture(t);
  // 在第二个任务登记后注入事务失败，前一个根节点也不能启动。
  db().exec(`CREATE TEMP TRIGGER fail_second BEFORE INSERT ON workflow_tasks
    WHEN (SELECT count(*) FROM workflow_tasks WHERE workflow_id=NEW.workflow_id)=1
    BEGIN SELECT RAISE(ABORT, '测试事务回滚'); END`);
  try {
    assert.throws(() => submit(plan(task("a"), task("b"))), /测试事务回滚/);
    assert.equal(db().prepare("SELECT count(*) AS n FROM subagent_tasks WHERE session_id=?").get(ctx.sessionId).n, 0);
    assert.equal(db().prepare("SELECT count(*) AS n FROM workflows WHERE session_id=?").get(ctx.sessionId).n, 0);
    assert.deepEqual(calls, []);
    assert.deepEqual(db().prepare("PRAGMA foreign_key_check").all(), []);
  } finally { db().exec("DROP TRIGGER fail_second"); }
});

test("收尾前工作流已超 deadline 且 signal 尚未触发时仍正常结算，取消优先于超时", async (t) => {
  const hold = Promise.withResolvers();
  const service = new SubagentOrchestrator();
  const parent = new ParentDelegation();
  const session = store.createSession("u");
  session.messages = [{ id: "source", role: "user", content: "库存", createdAt: 1 }];
  let cancelId;
  const ctx = {
    session, sessionId: session.id, userId: "u", workspace: data, disabled: {},
    registry: overrides["packages/tool-runtime/src/index.ts"],
    provider: { id: "mock", async *stream({ messages }) {
      const key = messages[1].content;
      if (key === "deadline-race") {
        // 模拟定时器抖动：在模型交付前工作流 deadline 已过期，但 AbortSignal 尚未触发。
        db().prepare("UPDATE workflow_tasks SET snapshot=json_set(snapshot,'$.deadline',?) WHERE id=?")
          .run(Date.now() - 10, cancelId);
      } else {
        await hold.promise;
      }
      yield { type: "text", delta: JSON.stringify({ summary: key,
        facts: [{ key, value: "库存", quote: "库存", evidenceIds: ["C1"] }],
        checks: [{ index: 1, met: true, evidenceIds: ["C1"] }], unresolved: [] }) };
      yield { type: "done", finishReason: "stop" };
    } },
  };
  t.after(async () => { hold.resolve(); await parent.close(); await service.close(); });

  const [expiring] = service.startPlan(plan(task("deadline-race")), ctx, origin, parent).assignments;
  cancelId = expiring.record.id;
  const settled = await expiring.finished;
  assert.equal(settled.status, "timed-out");
  assert.equal(db().prepare("SELECT status FROM subagent_tasks WHERE id=?").get(cancelId).status, "timed-out");
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM workflow_attempts WHERE task_id=? AND ended_at IS NULL").get(cancelId).n, 0);
  assert.equal(inspect(ctx, cancelId).task.state, "failed");

  const [raced] = service.startPlan(plan(task("cancel-vs-timeout")), ctx, origin, parent).assignments;
  const racedId = raced.record.id;
  assert.ok(service.cancel(ctx, racedId));
  assert.equal(inspect(ctx, racedId).task.state, "stopping");
  const lease = leaseFor(ctx, racedId);
  assert.equal(settleTask(ctx, racedId, {
    status: "timed-out", summary: "超时", evidence: [], acceptance: [], unresolved: [],
    progress: raced.record.progress, facts: [],
  }, [], {}, lease), true);
  assert.equal(inspect(ctx, racedId).task.state, "cancelled");
  hold.resolve();
  // 手动先结算后，原执行器的迟到结算不会覆盖已提交的 cancelled 终态。
  await assert.rejects(raced.finished, /结算记录已失效/);
  assert.equal(inspect(ctx, racedId).task.state, "cancelled");
});

test("agent_signal receive 等待消息时将工作流置为 waiting(message)，回复后配对唤醒", { timeout: 5000 }, async (t) => {
  const { runSubagentTool } = load("packages/subagent/src/subagent.ts");
  const service = new SubagentOrchestrator();
  const parent = new ParentDelegation();
  const session = store.createSession("u");
  session.messages = [{ id: "source", role: "user", content: "库存", createdAt: 1 }];
  const startedWait = Promise.withResolvers();
  const ctx = {
    session, sessionId: session.id, userId: "u", workspace: data, disabled: {},
    registry: overrides["packages/tool-runtime/src/index.ts"],
    orchestrator: service, parent, origin,
    provider: { id: "mock", async *stream({ messages }) {
      const toolsSeen = messages.filter((m) => m.role === "tool").length;
      if (!toolsSeen) {
        startedWait.resolve();
        yield { type: "tool_call", call: { id: "recv", name: "agent_signal",
          arguments: JSON.stringify({ action: "receive", peer: "parent", timeoutMs: 2000 }) } };
      } else {
        yield { type: "text", delta: JSON.stringify({ summary: "收到",
          facts: [{ key: "msg", value: "库存", quote: "库存", evidenceIds: ["C1"] }],
          checks: [{ index: 1, met: true, evidenceIds: ["C1"] }], unresolved: [] }) };
      }
      yield { type: "done", finishReason: "stop" };
    } },
  };
  t.after(async () => { await parent.close(); await service.close(); });
  const startRes = await runSubagentTool({ id: "delegate", name: "delegate_tasks",
    arguments: JSON.stringify(plan(task("msg"))) }, ctx);
  assert.equal(startRes.isError, false, startRes.content);
  const taskId = JSON.parse(startRes.content.match(/\x60{3}json\n([\s\S]+?)\n\x60{3}/)[1]).results[0].taskId;
  await startedWait.promise;
  let parked;
  for (let i = 0; i < 100; i++) {
    const snap = inspect(ctx, taskId);
    if (snap?.task.state === "waiting" && snap.task.wait?.kind === "message") { parked = snap; break; }
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(parked, "应进入 waiting(message)");
  assert.equal(parked.task.wait.kind, "message");
  const sendRes = await runSubagentTool({ id: "send", name: "manage_agents",
    arguments: JSON.stringify({ action: "send", taskIds: [taskId], message: "继续" }) }, ctx);
  assert.equal(sendRes.isError, false, sendRes.content);
  const doneRes = await runSubagentTool({ id: "wait", name: "manage_agents",
    arguments: JSON.stringify({ action: "wait", taskIds: [taskId], mode: "all", timeoutMs: 3000 }) }, ctx);
  assert.equal(doneRes.isError, false, doneRes.content);
  const events = readWorkflowEvents(ctx, parked.workflowId).filter((e) => e.task_id === taskId);
  const parkEvent = events.find((e) => e.kind === "park" && e.wait_kind === "message");
  const resumeEvent = events.find((e) => e.kind === "resume_step" && e.wait_id === parkEvent?.wait_id);
  assert.ok(parkEvent && resumeEvent, `事件序列缺少配对 message 等待: ${JSON.stringify(events)}`);
  assert.equal(inspect(ctx, taskId).task.epoch, 1);
});

test("瞬时 429 与流中断触发指数退避重试并递增代次；退避期取消安全收尾", { timeout: 5000 }, async (t) => {
  const { ModelStreamInterrupted } = load("packages/llm/src/stream.ts");
  let attempts = 0;
  const service = new SubagentOrchestrator();
  const parent = new ParentDelegation();
  const session = store.createSession("u");
  session.messages = [{ id: "source", role: "user", content: "库存", createdAt: 1 }];
  const ctx = {
    session, sessionId: session.id, userId: "u", workspace: data, disabled: {},
    retryPolicy: { maxRetries: 2, baseDelayMs: 5, maxDelayMs: 20 },
    registry: overrides["packages/tool-runtime/src/index.ts"],
    provider: { id: "mock", async *stream() {
      attempts++;
      if (attempts === 1) throw Object.assign(new Error("限流"), { status: 429 });
      if (attempts === 2) throw new ModelStreamInterrupted();
      yield { type: "text", delta: JSON.stringify({ summary: "ok",
        facts: [{ key: "retry-ok", value: "库存", quote: "库存", evidenceIds: ["C1"] }],
        checks: [{ index: 1, met: true, evidenceIds: ["C1"] }], unresolved: [] }) };
      yield { type: "done", finishReason: "stop" };
    } },
  };
  t.after(async () => { await parent.close(); await service.close(); });
  const [job] = service.startPlan(plan(task("retry-ok")), ctx, origin, parent).assignments;
  const settled = await job.finished;
  assert.equal(settled.status, "completed");
  assert.equal(attempts, 3);
  const view = inspect(ctx, job.record.id);
  assert.equal(view.task.epoch, 3);
  const events = readWorkflowEvents(ctx, view.workflowId).filter((e) => e.task_id === job.record.id);
  const kinds = events.map((e) => e.kind);
  assert.equal(kinds.filter((k) => k === "retryable").length, 2);
  assert.equal(kinds.filter((k) => k === "retry_due").length, 2);
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM workflow_attempts WHERE task_id=? AND ended_at IS NULL").get(job.record.id).n, 0);

  // 退避期取消：长退避窗口内 cancel 能立刻走 cancel_backoff 收尾，不遗留 running。
  const slowRetryCtx = {
    ...ctx,
    retryPolicy: { maxRetries: 1, baseDelayMs: 5000, maxDelayMs: 5000 },
    provider: { id: "mock", async *stream() {
      throw Object.assign(new Error("过载"), { status: 503 });
    } },
  };
  const [slowJob] = service.startPlan(plan(task("retry-cancel")), slowRetryCtx, { ...origin, runId: "run-2" }, parent).assignments;
  let waitingBackoff = false;
  for (let i = 0; i < 100; i++) {
    const snap = inspect(slowRetryCtx, slowJob.record.id);
    if (snap?.task.state === "waiting" && snap.task.retryAt !== undefined) { waitingBackoff = true; break; }
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(waitingBackoff, "应进入 retryAt 退避等待");
  assert.ok(service.cancel(slowRetryCtx, slowJob.record.id));
  const cancelled = await slowJob.finished;
  assert.equal(cancelled.status, "cancelled");
  assert.equal(inspect(slowRetryCtx, slowJob.record.id).task.state, "cancelled");
});

test("pruneWorkflowHistory 仅裁剪过期终态工作流冗余事件与旧计划，保护活跃工作流与正式输出", async (t) => {
  const { submit, ctx, service, gate } = fixture(t);
  const [oldJob] = submit(plan(task("prune-old")));
  const [activeJob] = submit(plan(task("a")));
  const oldId = oldJob.record.id;
  const oldFlow = inspect(ctx, oldId);
  const activeFlow = inspect(ctx, activeJob.record.id);
  assert.equal((await oldJob.finished).status, "completed");
  // 插入旧计划 revision=0 并把过期终态工作流的事件时间戳回拨到 10 天前。
  db().prepare("INSERT INTO workflow_plans(task_id,revision,contract) SELECT task_id,0,contract FROM workflow_plans WHERE task_id=? LIMIT 1").run(oldId);
  const tenDaysAgo = Date.now() - 10 * 24 * 60 * 60 * 1000;
  db().prepare("UPDATE workflow_events SET at=? WHERE workflow_id=?").run(tenDaysAgo, oldFlow.workflowId);
  const beforeEvents = db().prepare("SELECT COUNT(*) AS n FROM workflow_events WHERE workflow_id=?").get(oldFlow.workflowId).n;
  assert.ok(beforeEvents > 2);
  const pruned = service.pruneHistory({ maxAgeMs: 7 * 24 * 60 * 60 * 1000, keepEventsPerWorkflow: 2 });
  assert.equal(pruned.deletedEvents, beforeEvents - 2);
  assert.equal(pruned.deletedPlans, 1);
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM workflow_events WHERE workflow_id=?").get(oldFlow.workflowId).n, 2);
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM workflow_outputs WHERE task_id=?").get(oldId).n, 1);
  assert.ok(db().prepare("SELECT COUNT(*) AS n FROM workflow_events WHERE workflow_id=?").get(activeFlow.workflowId).n > 0);
  gate.resolve();
  await activeJob.finished;
});
