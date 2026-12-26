import { createHash, randomUUID } from "node:crypto";
import { db, tx } from "../../../storage/src/db";
import { TaskMachine, type MachineTask, type TaskEvent, type TaskState, type TransitionFacts, type WaitKind } from "../../subagent-contract/src/task-machine";
import { EXECUTION_TOOLS, WRITE_TOOLS } from "../../subagent-contract/src/role-budget";
import { canSupplyFacts, type TaskResult } from "../../subagent-contract/src/result-contract";
import { SubagentRequestError } from "../../subagent-contract/src/task-contract";
import type { TaskOwner, TaskRecord } from "./ownership-claim";

/** 对外透出的工作流细粒度状态视图，用于接口和前端区分等待原因、退避重试与执行代次。 */
export interface TaskWorkflowView {
  goalId: string;
  logicalTaskId: string;
  workflowId: string;
  workflowState: string;
  state: TaskState;
  epoch: number;
  taskVersion: number;
  revision: number;
  wait?: { kind: WaitKind; expiresAt: number };
  retryAt?: number;
  blocker?: string;
  background: boolean;
  handedOff: boolean;
}

/** 运行令牌只在当前执行器内部传递。对话、工具回执与模型都不携带它。 */
export type Lease = { attemptId: string; epoch: number };
type Cursor = {
  id: string; workflowId: string; revision: number; seq: number; task: MachineTask;
  workflowState: string; background: boolean; handedOff: boolean;
};
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
function check(value: unknown, reason: string): asserts value {
  if (!value) throw new SubagentRequestError(reason, 409);
}

/** 只读，不触发旧任务中断扫描。不存在、未托管、跨会话均不给出内部状态。 */
export function inspectWorkflowTask(owner: TaskOwner, id: string): Cursor | undefined {
  const row = db().prepare(`SELECT t.snapshot,w.* FROM workflow_tasks t JOIN workflows w ON w.id=t.workflow_id
    JOIN sessions s ON s.id=w.session_id WHERE t.id=? AND s.id=? AND s.user_id=?`).get(id, owner.sessionId, owner.userId);
  if (!row) return;
  return { id, workflowId: String(row.id), revision: Number(row.revision), seq: Number(row.seq),
    task: JSON.parse(String(row.snapshot)), workflowState: String(row.state), background: !!row.background, handedOff: !!row.handed_off };
}

export function readWorkflowEvents(owner: TaskOwner, workflowId: string, after = 0, taskId?: string) {
  return db().prepare(`SELECT e.* FROM workflow_events e JOIN workflows w ON w.id=e.workflow_id
    JOIN sessions s ON s.id=w.session_id WHERE s.id=? AND s.user_id=? AND w.id=? AND e.seq>?
    ${taskId === undefined ? "" : "AND e.task_id=?"} ORDER BY e.seq LIMIT 200`)
    .all(owner.sessionId, owner.userId, workflowId, after, ...(taskId === undefined ? [] : [taskId]));
}

/** 批量读取当前会话指定任务的工作流视图，避免列表查询逐条查库的 N+1 开销。 */
export function inspectWorkflowTasks(owner: TaskOwner, ids: readonly string[]): Map<string, TaskWorkflowView> {
  const result = new Map<string, TaskWorkflowView>();
  if (!ids.length) return result;
  const rows = db().prepare(`SELECT t.id AS task_id, t.snapshot, w.id AS workflow_id, w.revision, w.state AS workflow_state,
      w.background, w.handed_off,
      coalesce(json_extract(a.contract,'$.assignment.goalId'),a.input_id) AS goal_id,
      coalesce(json_extract(a.contract,'$.assignment.logicalTaskId'),a.id) AS logical_id
    FROM json_each(?) j
    JOIN workflow_tasks t ON t.id = j.value
    JOIN subagent_tasks a ON a.id = t.id
    JOIN workflows w ON w.id = t.workflow_id
    JOIN sessions s ON s.id = w.session_id
    WHERE s.id = ? AND s.user_id = ?`).all(JSON.stringify(ids), owner.sessionId, owner.userId);
  for (const row of rows) {
    const task = JSON.parse(String(row.snapshot)) as MachineTask;
    result.set(String(row.task_id), {
      goalId: String(row.goal_id), logicalTaskId: String(row.logical_id),
      workflowId: String(row.workflow_id),
      workflowState: String(row.workflow_state),
      state: task.state,
      epoch: task.epoch,
      taskVersion: task.taskVersion,
      revision: Number(row.revision),
      ...(task.wait ? { wait: { kind: task.wait.kind, expiresAt: task.wait.expiresAt } } : {}),
      ...(task.retryAt !== undefined ? { retryAt: task.retryAt } : {}),
      ...(task.blocker ? { blocker: task.blocker } : {}),
      background: !!row.background,
      handedOff: !!row.handed_off,
    });
  }
  return result;
}

/** 清理已过期终态工作流的冗余事件与历史计划版本；绝不触碰活跃工作流、workflow_outputs 或 subagent_tasks。 */
export function pruneWorkflowHistory(options: { maxAgeMs?: number; keepEventsPerWorkflow?: number } = {}) {
  const maxAgeMs = options.maxAgeMs ?? 7 * 24 * 60 * 60 * 1000;
  const keepEventsPerWorkflow = Math.max(1, Math.floor(options.keepEventsPerWorkflow ?? 20));
  const cutoff = Date.now() - maxAgeMs;
  return tx(() => {
    const expired = db().prepare(`SELECT w.id FROM workflows w
      WHERE w.state IN ('succeeded','cancelled','failed')
        AND COALESCE((SELECT MAX(e.at) FROM workflow_events e WHERE e.workflow_id = w.id), w.deadline) < ?`)
      .all(cutoff)
      .map((row) => String(row.id));
    let deletedEvents = 0;
    let deletedPlans = 0;
    const delEvents = db().prepare(`DELETE FROM workflow_events
      WHERE workflow_id = ? AND seq NOT IN (
        SELECT seq FROM workflow_events WHERE workflow_id = ? ORDER BY seq DESC LIMIT ?
      )`);
    const delPlans = db().prepare(`DELETE FROM workflow_plans
      WHERE task_id IN (SELECT id FROM workflow_tasks WHERE workflow_id = ?)
        AND revision < (
          SELECT MAX(p2.revision) FROM workflow_plans p2 WHERE p2.task_id = workflow_plans.task_id
        )`);
    for (const workflowId of expired) {
      deletedEvents += Number(delEvents.run(workflowId, workflowId, keepEventsPerWorkflow).changes);
      deletedPlans += Number(delPlans.run(workflowId).changes);
    }
    return { deletedEvents, deletedPlans };
  });
}

/** 在调用方的同步事务中追加事件。快照和序号任一冲突都回滚，包括旧表投影。 */
function save(c: Cursor, next: MachineTask, kind: string, at: number) {
  const before = c.task;
  check(db().prepare("UPDATE workflow_tasks SET snapshot=?,version=? WHERE id=? AND version=?")
    .run(JSON.stringify(next), next.taskVersion, c.id, before.taskVersion).changes, "任务版本已过期");
  check(db().prepare("UPDATE workflows SET seq=seq+1 WHERE id=? AND revision=? AND seq=?")
    .run(c.workflowId, c.revision, c.seq).changes, "工作流版本已过期");
  const wait = next.wait ?? before.wait;
  db().prepare(`INSERT INTO workflow_events(workflow_id,seq,task_id,version,epoch,kind,at,wait_id,wait_kind,revision)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(c.workflowId, ++c.seq, c.id, next.taskVersion, next.epoch, kind, at,
      wait?.id ?? null, wait?.kind ?? null, c.revision);
  c.task = next;
}

function move(c: Cursor, event: TaskEvent, facts: Partial<TransitionFacts> = {}) {
  const { task, id } = c;
  const now = Date.now();
  const next = TaskMachine.reduce(task, event, { now, version: task.taskVersion, epoch: task.epoch,
    attemptId: task.activeAttemptId, ...facts });
  if (task.activeAttemptId) {
    const ended = !next.activeAttemptId;
    const outcome = event === "invalidated" ? "superseded" : event.startsWith("owner_lost") ? "interrupted" :
      event === "timed_out_safe" ? "timed-out" : event === "needs_review" ? "partial" :
      next.state === "active" ? "executing" : next.state;
    check(db().prepare(`UPDATE workflow_attempts SET state=?,ended_at=?,
      usage=CASE WHEN ? THEN (SELECT json_extract(snapshot,'$.progress') FROM subagent_tasks WHERE id=?) ELSE usage END
      WHERE task_id=? AND id=? AND epoch=? AND ended_at IS NULL`)
      .run(outcome, ended ? now : null, Number(ended), id, id, task.activeAttemptId, task.epoch).changes, "原执行代次已经关闭");
  }
  save(c, next, event, now);
}

function savePlan(c: Cursor) {
  db().prepare("INSERT INTO workflow_plans(task_id,revision,contract) SELECT id,?,contract FROM subagent_tasks WHERE id=?")
    .run(c.revision, c.id);
}

/** 旧 ID 即新任务 ID。没有新表关联的历史行保持原执行路径，回退开关只影响新提交。 */
export function enroll(owner: TaskOwner, record: TaskRecord, workflowId: string, deadline: number) {
  db().prepare(`INSERT INTO workflows(id,session_id,deadline,background)
    SELECT ?,id,?,? FROM sessions WHERE id=? AND user_id=? ON CONFLICT(id) DO NOTHING`)
    .run(workflowId, deadline, Number(record.assignment?.dispatch === "background"), owner.sessionId, owner.userId);
  const initial = TaskMachine.initial(deadline);
  db().prepare(`INSERT INTO workflow_tasks(id,workflow_id,version,snapshot)
    SELECT id,?,1,? FROM subagent_tasks WHERE id=? AND session_id=?`).run(workflowId, JSON.stringify(initial), record.id, owner.sessionId);
  const c = inspectWorkflowTask(owner, record.id);
  check(c && c.workflowState === "active", "工作流不属于当前会话");
  savePlan(c);
  save(c, initial, "registered", Date.now());
  if (record.status === "running") claim(owner, c);
}

function bindings(owner: TaskOwner, id: string, provisional = false) {
  const row = db().prepare("SELECT contract FROM subagent_tasks WHERE id=? AND session_id=?").get(id, owner.sessionId);
  check(row, "领取记录缺失");
  const plan = JSON.parse(String(row.contract)) as Pick<TaskRecord, "dependencyIds" | "assignment">;
  return (plan.dependencyIds ?? []).map((source) => {
    const result = db().prepare(`SELECT t.role,t.status,t.result,o.version,o.digest FROM subagent_tasks t
      LEFT JOIN workflow_outputs o ON o.task_id=t.id WHERE t.id=? AND t.session_id=? ORDER BY o.version DESC LIMIT 1`)
      .get(source, owner.sessionId);
    check(result, "上游不属于当前会话");
    if (provisional && plan.assignment?.stage) return { source, stage: plan.assignment.stage };
    const keys = plan.assignment?.requiredFactKeys;
    check(result.result && (keys
      ? plan.dependencyIds?.length === 1 && canSupplyFacts(String(result.status), String(result.role), JSON.parse(String(result.result)), keys)
      : result.status === "completed"), "上游尚未验收");
    const hash = digest(String(result.result));
    check(!result.digest || result.digest === hash, "上游正式版本发生变化");
    return { source, version: result.version ?? 0, digest: hash, ...(keys && { requiredFactKeys: keys }) };
  });
}

function claim(owner: TaskOwner, c: Cursor, provisional = false) {
  const inputs = bindings(owner, c.id, provisional);
  const row = db().prepare("SELECT executor,limits FROM subagent_tasks WHERE id=? AND status='running'").get(c.id);
  check(row && c.workflowState === "active", "任务当前不可领取");
  const limits = JSON.parse(String(row.limits)) as TaskRecord["limits"];
  move(c, "inputs_ready", { verified: true });
  const attemptId = randomUUID();
  move(c, "claim", { attemptId, authorized: true, budget: limits.steps > 0 && limits.tokens > 0 && limits.toolCalls >= 0 });
  db().prepare(`INSERT INTO workflow_attempts(id,task_id,epoch,revision,executor,inputs,state,started_at)
    VALUES(?,?,?,?,?,?,'executing',?)`).run(attemptId, c.id, c.task.epoch, c.revision, row.executor, JSON.stringify(inputs), Date.now());
  return { attemptId, epoch: c.task.epoch };
}

export function claimQueued(owner: TaskOwner, id: string, expectedVersion?: number, provisional = false) {
  const c = inspectWorkflowTask(owner, id);
  if (!c) return;
  check(expectedVersion === c.task.taskVersion && c.task.state === "pending", "排队版本已失效");
  claim(owner, c, provisional);
}

export function revisePlan(owner: TaskOwner, id: string, expectedVersion?: number) {
  const c = inspectWorkflowTask(owner, id);
  if (!c) return;
  check(c.task.state === "pending" && c.task.taskVersion === expectedVersion, "旧计划不能覆盖已修改的任务");
  check(db().prepare("UPDATE workflows SET revision=revision+1 WHERE id=? AND revision=?")
    .run(c.workflowId, c.revision).changes, "计划已更新");
  c.revision++;
  savePlan(c);
  save(c, { ...c.task, taskVersion: c.task.taskVersion + 1 }, "replanned", Date.now());
  return c.task.taskVersion;
}

export function leaseFor(owner: TaskOwner, id: string): Lease | undefined {
  const c = inspectWorkflowTask(owner, id);
  if (!c) return;
  check(c.task.activeAttemptId, "任务尚未领取");
  return { attemptId: c.task.activeAttemptId, epoch: c.task.epoch };
}

/** 先持久记录取消请求，再中止本进程控制器。停止中不能再提交成功。 */
export function requestCancel(owner: TaskOwner, id: string) {
  tx(() => {
    const c = inspectWorkflowTask(owner, id);
    if (c?.task.activeAttemptId && c.task.state !== "stopping") move(c, "stop", { intent: "cancel" });
  });
}

export function beginVerification(owner: TaskOwner, id: string, lease?: Lease) {
  if (!lease) return;
  tx(() => {
    const c = inspectWorkflowTask(owner, id);
    check(c && current(c, lease), "候选代次已失效");
    move(c, "candidate", lease);
  });
}

function current(c: Cursor, lease?: Lease) {
  return !!lease && c.task.epoch === lease.epoch && c.task.activeAttemptId === lease.attemptId;
}

/** 回调只能唤醒自己的等待。审批被取消、代次丢失或会话删除后迟到回调无效。 */
export function park(owner: TaskOwner, id: string, lease: Lease | undefined, kind: WaitKind) {
  if (!lease) return () => {};
  const waitId = randomUUID();
  tx(() => {
    const c = inspectWorkflowTask(owner, id);
    check(c && current(c, lease), "等待的执行代次已失效");
    move(c, "park", { ...lease, kind, waitId });
  });
  return () => tx(() => {
    const c = inspectWorkflowTask(owner, id);
    if (!c || !current(c, lease) || c.task.wait?.id !== waitId || Date.now() >= c.task.deadline) return;
    move(c, c.task.wait.resume === "active" ? "resume_step" : "resume_check", { ...lease, waitId });
  });
}

/** 瞬时模型错误（429/5xx/流中断）进入指数退避等待：关闭旧尝试并记录 retryAt，不占模型配额。 */
export function beginRetryBackoff(owner: TaskOwner, id: string, lease: Lease | undefined, delayMs: number) {
  if (!lease) return false;
  return tx(() => {
    const c = inspectWorkflowTask(owner, id);
    const now = Date.now();
    // 登记事务拿到当前状态后再计算绝对时刻。短退避不能被进事务前的调度抖动消耗。
    const retryAt = now + delayMs;
    if (!c || !current(c, lease) || !Number.isFinite(delayMs) || retryAt <= now || retryAt >= c.task.deadline) return false;
    move(c, "retryable", { ...lease, now, retryAt, safe: true, budget: true });
    return true;
  });
}

/** 退避到期后重新领取任务并递增执行代次（epoch），旧代次回调从此失效。 */
export function resumeAfterBackoff(owner: TaskOwner, id: string): Lease | undefined {
  return tx(() => {
    const c = inspectWorkflowTask(owner, id);
    const now = Date.now();
    if (!c || c.task.state !== "waiting" || c.task.retryAt === undefined || now >= c.task.deadline) return;
    move(c, "retry_due", { now: Math.max(now, c.task.retryAt) });
    return claim(owner, c);
  });
}

/** 上游换版仅重算只读消费者，实际用量由执行器沿用原预算对象。 */
export function replaceStage(owner: TaskOwner, id: string, lease?: Lease) {
  if (!lease) return;
  return tx(() => {
    const c = inspectWorkflowTask(owner, id);
    const row = db().prepare("SELECT role,contract FROM subagent_tasks WHERE id=?").get(id);
    check(c && current(c, lease) && row && row.role !== "implementation" && JSON.parse(String(row.contract)).assignment?.stage,
      "只有当前只读阶段任务可以换版");
    move(c, "invalidated", { ...lease, safe: true, budget: true });
    return claim(owner, c);
  });
}

export function ownsAttempt(owner: TaskOwner, id: string, lease?: Lease) {
  const c = inspectWorkflowTask(owner, id);
  return c ? current(c, lease) : !lease;
}

/** 汇总的是这一批子任务，最终面向用户的合成仍由父轮验收。 */
function summarize(c: Cursor) {
  const states = db().prepare("SELECT json_extract(snapshot,'$.state') AS state FROM workflow_tasks WHERE workflow_id=?")
    .all(c.workflowId).map((r) => r.state);
  const final = states.every((s) => ["succeeded", "cancelled", "failed", "skipped"].includes(String(s)));
  const state = !final ? "active" : states.every((s) => s === "succeeded") ? "succeeded" :
    states.every((s) => s === "cancelled") ? "cancelled" : "failed";
  db().prepare("UPDATE workflows SET state=? WHERE id=?").run(state, c.workflowId);
}

/** 必须与旧状态条件更新处于同一事务。阶段结果仅在正式验收后获得输出版本。 */
export function finishWorkflow(owner: TaskOwner, id: string, result: TaskResult, lease?: Lease, handoff = false) {
  const c = inspectWorkflowTask(owner, id);
  if (!c) return;
  const { task } = c;
  if (task.activeAttemptId) check(current(c, lease), "过期代次不能结算");
  if (handoff && result.status === "cancelled" && c.background && c.handedOff) {
    interruptWorkflow(owner, id);
    return true;
  }
  if (task.activeAttemptId) {
    if (task.state === "stopping" && task.stopIntent === "cancel") {
      // 取消意图优先于超时：避免取消与超时竞态时因事件类型不匹配导致状态机抛错而滞留 running。
      move(c, "cancelled_safe", { safe: true });
    } else if (task.state === "stopping" && task.stopIntent === "timeout") {
      if (result.status === "cancelled") {
        const escalated = TaskMachine.escalate(c.task, "cancel");
        save(c, escalated, "stop", Date.now());
        move(c, "cancelled_safe", { safe: true });
      } else move(c, "timed_out_safe", { safe: true });
    } else if (result.status === "completed") {
      const snapshot = db().prepare("SELECT contract,snapshot FROM subagent_tasks WHERE id=?").get(id);
      const contract = JSON.parse(String(snapshot?.contract)) as TaskRecord["contract"];
      const saved = JSON.parse(String(snapshot?.snapshot)) as Pick<TaskRecord, "verificationPending">;
      check(!saved.verificationPending && !result.unresolved.length &&
        (contract.acceptance ?? []).every((_, index) => result.acceptance[index]?.met) &&
        (contract.factKeys ?? []).every((key) => result.facts.some((fact) => fact.key === key)), "验收未完成");
      const actual = bindings(owner, id);
      const row = db().prepare("SELECT inputs FROM workflow_attempts WHERE id=?").get(task.activeAttemptId);
      const previous = JSON.parse(String(row?.inputs)) as { stage?: unknown }[];
      check(previous.some((input) => input.stage) || JSON.stringify(actual) === row?.inputs, "领取后上游被替换");
      if (previous.some((input) => input.stage)) db().prepare("UPDATE workflow_attempts SET inputs=? WHERE id=?")
        .run(JSON.stringify(actual), task.activeAttemptId);
      if (task.state !== "verifying") move(c, "candidate");
      move(c, "accepted", { verified: true });
      const text = JSON.stringify(result);
      db().prepare("INSERT INTO workflow_outputs(task_id,version,attempt_id,digest,result) VALUES(?,?,?,?,?)")
        .run(id, c.task.epoch, task.activeAttemptId, digest(text), text);
    } else if (result.status === "cancelled" || result.status === "timed-out") {
      const cancel = result.status === "cancelled";
      if (task.state !== "stopping") move(c, "stop", { intent: cancel ? "cancel" : "timeout" });
      move(c, cancel ? "cancelled_safe" : "timed_out_safe", { safe: true });
    } else if (result.status === "blocked" || result.status === "partial") {
      move(c, "needs_review", { safe: true, reason: result.progress.blockers.at(-1)?.code });
    } else move(c, "exhausted");
  } else if (!task.activeAttemptId && task.state === "waiting" && task.retryAt !== undefined) {
    if (result.status === "cancelled") move(c, "cancel_backoff");
    else if (result.status === "timed-out") move(c, Date.now() >= task.deadline ? "deadline_backoff" : "cancel_backoff");
    else move(c, "cancel_backoff");
  } else if (result.status === "cancelled") move(c, "cancel_idle");
  else if (result.status === "timed-out" && Date.now() >= task.deadline) move(c, "deadline_idle");
  else {
    check(result.status !== "completed", "尚未领取的任务不能交付");
    move(c, "impossible", { reason: result.progress.blockers.at(-1)?.code });
    if (result.status === "timed-out") move(c, "abandoned");
  }
  summarize(c);
}

/** 显式移交后才可跨进程领取。失去执行者先撤销尝试，外部操作记录未核对时冻结。 */
export function handOff(owner: TaskOwner, ids: string[]) {
  tx(() => {
    for (const id of ids) {
      const c = inspectWorkflowTask(owner, id);
      if (c?.background) db().prepare("UPDATE workflows SET handed_off=1 WHERE id=?").run(c.workflowId);
    }
  });
}

export function interruptWorkflow(owner: TaskOwner, id: string) {
  const c = inspectWorkflowTask(owner, id);
  if (!c) return;
  const row = db().prepare("SELECT snapshot FROM subagent_tasks WHERE id=?").get(id);
  const saved = JSON.parse(String(row?.snapshot)) as Pick<TaskRecord, "messages"> & { fileWrite?: unknown; fileWrites?: unknown[] };
  const effects = (saved.messages ?? []).flatMap((m) => m.toolCalls ?? []).filter((call) => EXECUTION_TOOLS.has(call.name));
  // 仅一次文件调用且仍停在写前审批时，执行器没有取得写许可。只重新请求审批，不传递旧许可。
  const beforeWrite = c.task.wait?.kind === "approval" && effects.length === 1 && WRITE_TOOLS.has(effects[0].name);
  const risky = !!(saved.fileWrite || saved.fileWrites?.length || (effects.length && !beforeWrite));
  const safe = c.background && c.handedOff && !risky && Date.now() < c.task.deadline;
  if (c.task.state === "stopping") {
    move(c, risky ? "cleanup_uncertain" : "cancelled_safe", { safe: !risky, reason: risky ? "external_effect" : undefined });
  } else if (c.task.activeAttemptId) move(c, safe ? "owner_lost_safe" : "owner_lost_risky",
    { safe, budget: safe, reason: risky ? "external_effect" : "interrupted" });
  else if (!c.task.activeAttemptId && c.task.state === "waiting" && c.task.retryAt !== undefined) {
    move(c, safe ? "pause_backoff" : "cancel_backoff");
  }
  else if (c.task.state === "pending" && !safe) move(c, "impossible", { reason: "interrupted" });
  summarize(c);
}

/** 只接管通过旧契约、权限、预算及磁盘保护校验的原任务。 */
export function reclaimWorkflow(owner: TaskOwner, record: TaskRecord) {
  const c = inspectWorkflowTask(owner, record.id);
  if (!c) return;
  check(c.background && c.handedOff && c.task.state === "pending", "工作流尚未安全移交");
  if (record.status === "running") claim(owner, c);
}

/** 人工核对磁盘写入后解除 external_effect 阻塞与路径锁定，保留旧任务的历史终态（如 interrupted）。 */
export function reconcileWriteReview(owner: TaskOwner, id: string) {
  tx(() => {
    const c = inspectWorkflowTask(owner, id);
    check(c && c.task.state === "blocked" && c.task.blocker === "external_effect", "该任务当前没有待核验的写入锁定");
    if (c.task.stopIntent === "cancel") move(c, "reconciled_cancel", { safe: true });
    else move(c, "abandoned");
    summarize(c);
    db().prepare(`UPDATE subagent_tasks SET updated_at=?
      WHERE id=? AND session_id=? AND EXISTS(SELECT 1 FROM sessions s WHERE s.id=session_id AND s.user_id=?)`)
      .run(Date.now(), id, owner.sessionId, owner.userId);
  });
}

/** 旧读者的状态落后于正式输出时只修复投影。先由上层排除过期、变权和外部操作。 */
export function restoreAccepted(owner: TaskOwner, record: TaskRecord, fingerprint: string) {
  const c = inspectWorkflowTask(owner, record.id);
  if (c?.task.state !== "succeeded") return false;
  const saved = db().prepare("SELECT digest,result FROM workflow_outputs WHERE task_id=? AND version=?")
    .get(record.id, c.task.epoch);
  check(c.background && c.task.deadline > Date.now() && saved && digest(String(saved.result)) === saved.digest,
    "缺少可核验的正式版本");
  check(db().prepare(`UPDATE subagent_tasks SET status='completed',result=?,updated_at=?
    WHERE id=? AND session_id=? AND fingerprint=? AND status='interrupted' AND chat_active IS NOT 0`)
    .run(saved.result, Date.now(), record.id, owner.sessionId, fingerprint).changes, "正式版本与当前任务不一致");
  return true;
}
