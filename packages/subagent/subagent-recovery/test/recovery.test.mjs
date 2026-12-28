import assert from "node:assert/strict";
import { test } from "node:test";
import { load, store } from "../../../../tests/fixtures/agent-runtime.mjs";

const { SubagentOrchestrator, runSubagentTool } = load("packages/subagent/src/subagent.ts");
const { ParentDelegation } = load("packages/subagent/subagent-orchestration/src/delegation-policy.ts");
const { openSessionWorkspace } = load("packages/workspace/src/session-workspace.ts");
const { db } = load("packages/storage/src/db.ts");

const done = { type: "done", finishReason: "stop" };
const reply = (content) => ({ type: "text", delta: content });

test("中断恢复复用已完成上游，只续跑未完成下游并正常交付结果", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u");
  const owner = { sessionId: session.id, userId: "u" };
  const { workspace } = openSessionWorkspace("u", session.id);
  const p1 = new ParentDelegation();
  let calls = [];
  const provider = { id: "recover-dag", async *stream({ messages }) {
    const task = String(messages.find((m) => m.role === "user")?.content ?? "");
    calls.push(task);
    yield reply(`${task} -> OK`);
    yield done;
  } };
  try {
    const { assignments } = service.startPlan(
      {
        objective: "恢复验证",
        tasks: [
          { id: "up", task: "已完成上游", access: "readonly" },
          { id: "down", task: "中断下游", access: "readonly", dependsOn: ["up"] },
        ],
      },
      { ...owner, workspace, provider, disabled: {} },
      { runId: "r-old", inputId: "in-old", parentCallId: "m:old" },
      p1,
    );
    const [up, down] = await Promise.all(assignments.map((a) => a.finished));
    assert.equal(up.status, "completed");
    assert.equal(down.status, "completed");

    // 将下游模拟为上次进程退出导致的中断态
    db().prepare("UPDATE subagent_tasks SET status='interrupted', executor='dead-worker', result=? WHERE id=?")
      .run(JSON.stringify({ ...down.result, status: "interrupted", progress: { ...down.progress, blockers: [{ code: "interrupted", detail: "模拟崩溃" }] } }), down.id);
    db().prepare("UPDATE workflow_tasks SET snapshot=? WHERE id=?")
      .run(JSON.stringify({ state: "pending", taskVersion: 10, epoch: 1, deadline: Date.now() + 60_000 }), down.id);

    calls = [];
    const p2 = new ParentDelegation();
    const listRes = await runSubagentTool(
      { id: "rec-list", name: "recover_subagent_tasks", arguments: "{}" },
      { orchestrator: service, parent: p2, origin: { runId: "r-new", inputId: "in-new" }, interruptedInputId: "in-old", ...owner, workspace, provider, disabled: {} },
    );
    assert.equal(listRes.isError, false);
    const listed = JSON.parse(/```json\n([\s\S]*?)\n```/.exec(listRes.content)[1]).results;
    const downEntry = listed.find((r) => r.taskId === down.id);
    assert.equal(downEntry.canRecover, true);

    const recRes = await runSubagentTool(
      { id: "rec-run", name: "recover_subagent_tasks", arguments: JSON.stringify({ taskIds: [down.id] }) },
      { orchestrator: service, parent: p2, origin: { runId: "r-new", inputId: "in-new" }, interruptedInputId: "in-old", ...owner, workspace, provider, disabled: {} },
    );
    assert.equal(recRes.isError, false, recRes.content);
    // 只重跑中断的下游，不重跑已完成的上游
    assert.deepEqual(calls, ["中断下游"]);
    await p2.close();
  } finally {
    await p1.close();
  }
});
