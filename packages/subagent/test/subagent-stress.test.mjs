import assert from "node:assert/strict";
import { test } from "node:test";
import { load, store } from "../../../tests/fixtures/agent-runtime.mjs";

const { SubagentOrchestrator } = load("packages/subagent/src/subagent.ts");
const { ParentDelegation } = load("packages/subagent/subagent-orchestration/src/delegation-policy.ts");
const { openSessionWorkspace } = load("packages/workspace/src/session-workspace.ts");

const done = { type: "done", finishReason: "stop" };
const reply = (content) => ({ type: "text", delta: content });

test("ChildCapacity 严格限制并发模型槽位，流式复读自动熔断", async () => {
  const service = new SubagentOrchestrator({ global: 2, user: 2, session: 2, provider: 2, commands: 1 });
  const session = store.createSession("u");
  const owner = { sessionId: session.id, userId: "u" };
  const { workspace } = openSessionWorkspace("u", session.id);
  const parent = new ParentDelegation();
  let active = 0;
  let peak = 0;
  const provider = { id: "cap-mock", async *stream() {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 30));
    active--;
    yield reply("ok");
    yield done;
  } };
  try {
    const { assignments } = service.startPlan(
      {
        objective: "并发限流压测",
        tasks: Array.from({ length: 6 }, (_, i) => ({ id: `t${i}`, task: `任务 ${i}`, access: "readonly" })),
      },
      { ...owner, workspace, provider, disabled: {} },
      { runId: "st1", inputId: "st1", parentCallId: "m:st1" },
      parent,
    );
    const results = await Promise.all(assignments.map((a) => a.finished));
    assert.equal(results.every((r) => r.status === "completed"), true);
    assert.ok(peak <= 2, `peak concurrency should be <= 2, got ${peak}`);

    // 流式复读熔断
    const loopProvider = { id: "loop-mock", async *stream() {
      for (let i = 0; i < 40; i++) yield { type: "text", delta: "重复输出内容。" };
      yield done;
    } };
    const looped = await service.start(
      { access: "readonly", task: "触发复读熔断" },
      { ...owner, workspace, provider: loopProvider, disabled: {} },
      { runId: "st2", inputId: "st2" },
    ).finished;
    assert.ok(looped.status === "blocked" || looped.status === "partial");
    assert.equal(looped.result.progress.blockers[0].code, "repeated-output");
  } finally {
    await parent.close();
  }
});
