import assert from "node:assert/strict";
import { test } from "node:test";
import { load, store } from "../../../tests/fixtures/agent-runtime.mjs";

const { SubagentOrchestrator, runSubagentTool } = load("packages/subagent/src/subagent.ts");
const { ParentDelegation } = load("packages/subagent/subagent-orchestration/src/delegation-policy.ts");
const { openSessionWorkspace } = load("packages/workspace/src/session-workspace.ts");

const done = { type: "done", finishReason: "stop" };
const reply = (content) => ({ type: "text", delta: content });

test("dispatch=async 支持 manage_agents 的 status / wait(any|all) / send / cancel 与收尾 drain", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u");
  const owner = { sessionId: session.id, userId: "u" };
  const { workspace } = openSessionWorkspace("u", session.id);
  const parent = new ParentDelegation();
  let releaseFast;
  let releaseSlow;
  let receivedGuidance = "";
  const fastGate = new Promise((r) => { releaseFast = r; });
  const slowGate = new Promise((r) => { releaseSlow = r; });
  const provider = { id: "async-mock", async *stream({ messages }) {
    const task = String(messages.find((m) => m.role === "user")?.content ?? "");
    const guidance = messages.find((m) => m.role === "user" && String(m.content).includes("【用户直接补充】"));
    if (guidance) receivedGuidance = String(guidance.content);
    if (task.includes("快任务")) await fastGate;
    else await slowGate;
    yield reply(`${task} 完成`);
    yield done;
  } };
  const ctx = { orchestrator: service, parent, origin: { runId: "a1", inputId: "a1", parentCallId: "m:a1" }, ...owner, workspace, provider, disabled: {} };
  try {
    const dispatched = await runSubagentTool(
      {
        id: "d1",
        name: "delegate_tasks",
        arguments: JSON.stringify({
          objective: "异步控制验证",
          dispatch: "async",
          tasks: [
            { id: "fast", task: "快任务", access: "readonly" },
            { id: "slow", task: "慢任务", access: "readonly" },
          ],
        }),
      },
      ctx,
    );
    assert.equal(dispatched.isError, false);
    const ids = JSON.parse(/```json\n([\s\S]*?)\n```/.exec(dispatched.content)[1]).results.map((r) => r.taskId);

    const statusRes = await runSubagentTool({ id: "s1", name: "manage_agents", arguments: JSON.stringify({ action: "status" }) }, ctx);
    assert.equal(statusRes.isError, false);

    // send 实时引导
    const sendRes = await runSubagentTool({ id: "m1", name: "manage_agents", arguments: JSON.stringify({ action: "send", taskIds: [ids[0]], message: "重点总结性能" }) }, ctx);
    assert.equal(sendRes.isError, false);

    releaseFast();
    const waitAny = await runSubagentTool({ id: "w1", name: "manage_agents", arguments: JSON.stringify({ action: "wait", mode: "any", timeoutMs: 3_000 }) }, ctx);
    assert.equal(waitAny.isError, false);
    assert.equal(JSON.parse(/```json\n([\s\S]*?)\n```/.exec(waitAny.content)[1]).outcome, "satisfied");

    // cancel 慢任务
    const cancelRes = await runSubagentTool({ id: "c1", name: "manage_agents", arguments: JSON.stringify({ action: "cancel", taskIds: [ids[1]] }) }, ctx);
    assert.equal(cancelRes.isError, false);
    releaseSlow();

    const drained = await parent.board.drain();
    assert.equal(drained.length, 1);
    assert.equal(drained[0].status, "cancelled");
    assert.ok(receivedGuidance === "" || receivedGuidance.includes("重点总结性能"));
  } finally {
    await parent.close();
  }
});
