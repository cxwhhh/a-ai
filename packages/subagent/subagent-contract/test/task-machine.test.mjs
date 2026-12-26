import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { TaskMachine, transitions, compareProjection } from "../src/task-machine.ts";

const step = (task, event, facts = {}) => TaskMachine.reduce(Object.freeze(task), event, {
  now: 10, version: task.taskVersion, epoch: task.epoch, attemptId: task.activeAttemptId, ...facts,
});
const fresh = TaskMachine.initial(100);
const ready = step(fresh, "inputs_ready", { verified: true });
const active = step(ready, "claim", { attemptId: "a", authorized: true, budget: true });

test("与 P0 的 36 条规则逐条一致，12 个状态、63 组合法转换，所有非法组合拒绝", () => {
  const doc = readFileSync(new URL("../../../../docs/architecture/subagent-12-state.md", import.meta.url), "utf8");
  const rows = doc.split("<!-- transitions:start -->")[1].split("<!-- transitions:end -->")[0].trim().split("\n").slice(2);
  const states = new Set(Object.values(transitions).map(([, to]) => to));
  assert.equal(states.size, 12);
  assert.equal(rows.length, 36);
  assert.equal(Object.keys(transitions).length, 36);
  let count = 0;
  for (const row of rows) {
    const [, from, event, to] = row.split("|").map(x => x.trim());
    assert.deepEqual(transitions[event], [from.split(" "), to]);
    for (const state of states) {
      if (from.split(" ").includes(state)) count++;
      else assert.throws(() => step({ ...fresh, state }, event), /转换被拒绝/);
    }
  }
  assert.equal(count, 63);
});

test("同代等待令牌、验收、取消竞争、过期领取和旁路比较", () => {
  assert.throws(() => step(ready, "claim", { attemptId: "a", authorized: true }));
  assert.throws(() => step(active, "candidate", { epoch: 0 }));
  const frozen = step(active, "candidate");
  const parked = step(frozen, "park", { waitId: "w", kind: "final_input" });
  assert.throws(() => step(parked, "resume_step", { waitId: "w" }));
  assert.throws(() => step(parked, "resume_check", { waitId: "old" }));
  const resumed = step(parked, "resume_check", { waitId: "w" });
  assert.throws(() => step(resumed, "accepted"));
  assert.throws(() => step(resumed, "accepted", { verified: true, version: 1 }));
  const accepted = step(resumed, "accepted", { verified: true });
  assert.throws(() => step(accepted, "stop", { intent: "cancel" }));
  assert.ok(compareProjection(accepted, "completed").matches);
  assert.ok(!compareProjection(active, "completed").matches);
  assert.ok(compareProjection(active, "running").unknownPhase);
  const stopping = TaskMachine.escalate(step(parked, "stop", { intent: "pause" }), "cancel");
  assert.throws(() => step(stopping, "paused_safe", { safe: true }));
  assert.throws(() => step(stopping, "accepted", { verified: true }));
  const unsafe = step(stopping, "cleanup_uncertain");
  assert.throws(() => step(unsafe, "resolved", { verified: true }));
  const reconciled = step(unsafe, "reconciled_cancel", { safe: true });
  assert.equal(reconciled.state, "cancelled");
  assert.equal(reconciled.blocker, undefined);
  assert.equal(reconciled.stopIntent, undefined);
  const abandoned = step(step(active, "owner_lost_risky", { reason: "external_effect" }), "abandoned");
  assert.equal(abandoned.state, "failed");
  assert.equal(abandoned.blocker, undefined);
  assert.equal(abandoned.stopIntent, undefined);
});

test("暂停不刷新退避、期限与代次，重算和接管必须核对安全条件", () => {
  const waiting = step(active, "retryable", { retryAt: 20, safe: true, budget: true });
  assert.equal(waiting.activeAttemptId, undefined);
  assert.throws(() => step(waiting, "stop", { intent: "cancel" }));
  const paused = step(waiting, "pause_backoff");
  assert.throws(() => step(paused, "resume", { now: 100 }));
  const resumed = step(paused, "resume");
  assert.throws(() => step(resumed, "inputs_ready", { verified: true }));
  const backoff = step(resumed, "backoff_pending");
  assert.throws(() => step(backoff, "retry_due"));
  const pending = step(backoff, "retry_due", { now: 20 });
  assert.equal(pending.deadline, 100);
  assert.equal(pending.epoch, 1);
  for (const event of ["invalidated", "owner_lost_safe"]) {
    assert.throws(() => step(active, event, { budget: true }));
    assert.equal(step(active, event, { safe: true, budget: true }).state, "pending");
  }
});
