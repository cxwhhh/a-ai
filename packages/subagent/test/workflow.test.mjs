import assert from "node:assert/strict";
import { test } from "node:test";
import { load, store } from "../../../tests/fixtures/agent-runtime.mjs";

const { SubagentOrchestrator } = load("packages/subagent/src/subagent.ts");
const { readWorkflowEvents, inspectWorkflowTasks } = load("packages/subagent/subagent-recovery/src/workflow-store.ts");
const { openSessionWorkspace } = load("packages/workspace/src/session-workspace.ts");

const done = { type: "done", finishReason: "stop" };
const reply = (content) => ({ type: "text", delta: content });

test("WorkflowEngine 托管 V2 任务完整记录状态机事件流并支持 pruneHistory", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u");
  const owner = { sessionId: session.id, userId: "u" };
  const { workspace } = openSessionWorkspace("u", session.id);
  const provider = { id: "wf-mock", async *stream() { yield reply("任务完成"); yield done; } };

  const task = await service.start(
    { access: "readonly", task: "工作流事件测试" },
    { ...owner, workspace, provider, disabled: {} },
    { runId: "wf1", inputId: "wf1" },
  ).finished;
  assert.equal(task.status, "completed");

  const view = inspectWorkflowTasks(owner, [task.id]).get(task.id);
  assert.ok(view);
  assert.equal(view.state, "succeeded");
  const events = readWorkflowEvents(owner, view.workflowId, 0, task.id);
  assert.ok(events.length >= 3);

  const pruned = service.pruneHistory({ maxAgeMs: -1, keepEventsPerWorkflow: 1 });
  assert.ok(pruned.deletedEvents >= 1);
});
