import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { load, store } from "../../../tests/fixtures/agent-runtime.mjs";

const { SubagentOrchestrator } = load("packages/subagent/src/subagent.ts");
const { openSessionWorkspace } = load("packages/workspace/src/session-workspace.ts");
const { checkpointTask, setSubagentChatActive, getSubagentTask } = load("packages/subagent/subagent-recovery/src/ownership-claim.ts");
const { emptyProgress } = load("packages/subagent/subagent-contract/src/progress-blockers.ts");
const { db } = load("packages/storage/src/db.ts");

const done = { type: "done", finishReason: "stop" };
const reply = (content) => ({ type: "text", delta: content });

test("暂停态子线程拒绝继续执行，人工解除写锁保护后恢复可用", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u");
  const owner = { sessionId: session.id, userId: "u" };
  const { workspace } = openSessionWorkspace("u", session.id);
  const provider = { id: "rb-mock", async *stream() { yield reply("done"); yield done; } };

  const task = await service.start(
    { access: "readonly", task: "基础测试" },
    { ...owner, workspace, provider, disabled: {} },
    { runId: "rb1", inputId: "rb1" },
  ).finished;

  setSubagentChatActive(owner, task.id, false);
  assert.throws(
    () => service.continueTask("继续", undefined, { ...owner, workspace, provider, disabled: {} }, { runId: "rb2", inputId: "rb2", retryOf: task.id }),
    /已暂停/,
  );

  // 模拟待人工核验文件写入锁定，然后人工解锁
  setSubagentChatActive(owner, task.id, true);
  await writeFile(path.join(workspace, "locked.txt"), "external");
  checkpointTask(owner, task.id, {
    progress: emptyProgress(),
    evidence: [],
    fileWrites: [{ path: "locked.txt", beforeHash: null, expectedHash: "abc" }],
  });
  db().prepare("UPDATE subagent_tasks SET status='interrupted', executor='dead' WHERE id=?").run(task.id);
  db().prepare("UPDATE workflow_tasks SET version=10, snapshot=? WHERE id=?")
    .run(JSON.stringify({ state: "blocked", taskVersion: 10, epoch: 1, deadline: Date.now() + 60_000, blocker: "external_effect" }), task.id);
  const reconciled = service.reconcileWriteReview(owner, task.id);
  assert.equal(reconciled.id, task.id);
  assert.equal(getSubagentTask(owner, task.id).status, "interrupted");
});
