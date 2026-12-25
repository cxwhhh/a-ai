import type { TaskStatus } from "./progress-blockers";

/** 事件表示调用方已核验的事实。转换函数本身不读时钟、数据库或模型。 */
export const transitions = {
  inputs_ready: [["pending"], "ready"],
  inputs_lost: [["ready"], "pending"],
  impossible: [["pending", "ready"], "blocked"],
  claim: [["ready"], "active"],
  park: [["active", "verifying"], "waiting"],
  resume_step: [["waiting"], "active"],
  resume_check: [["waiting"], "verifying"],
  candidate: [["active"], "verifying"],
  accepted: [["verifying"], "succeeded"],
  repair: [["verifying"], "active"],
  retryable: [["active", "waiting", "verifying"], "waiting"],
  retry_due: [["waiting"], "pending"],
  invalidated: [["active", "waiting", "verifying"], "pending"],
  needs_review: [["active", "waiting", "verifying"], "blocked"],
  exhausted: [["active", "waiting", "verifying"], "failed"],
  resolved: [["blocked"], "pending"],
  pause_idle: [["pending", "ready", "blocked"], "paused"],
  pause_backoff: [["waiting"], "paused"],
  resume: [["paused"], "pending"],
  backoff_pending: [["pending"], "waiting"],
  cancel_idle: [["pending", "ready", "blocked", "paused"], "cancelled"],
  cancel_backoff: [["waiting"], "cancelled"],
  omit: [["pending", "ready", "blocked", "paused"], "skipped"],
  deadline_idle: [["pending", "ready", "blocked", "paused"], "failed"],
  deadline_backoff: [["waiting"], "failed"],
  stop: [["active", "waiting", "verifying"], "stopping"],
  paused_safe: [["stopping"], "paused"],
  cancelled_safe: [["stopping"], "cancelled"],
  timed_out_safe: [["stopping"], "failed"],
  replaced_safe: [["stopping"], "skipped"],
  cleanup_uncertain: [["stopping"], "blocked"],
  reconciled_cancel: [["blocked"], "cancelled"],
  reconciled_pause: [["blocked"], "paused"],
  abandoned: [["blocked"], "failed"],
  owner_lost_safe: [["active", "waiting", "verifying"], "pending"],
  owner_lost_risky: [["active", "waiting", "verifying"], "blocked"],
} as const;

export type TaskEvent = keyof typeof transitions;
export type TaskState = typeof transitions[TaskEvent][1];
export type StopIntent = "pause" | "cancel" | "timeout" | "replan";
export type WaitKind = "capacity" | "approval" | "message" | "final_input" | "write_lock" | "user_input";
export interface MachineTask {
  state: TaskState;
  taskVersion: number;
  epoch: number;
  deadline: number;
  activeAttemptId?: string;
  wait?: { id: string; kind: WaitKind; resume: "active" | "verifying"; expiresAt: number };
  retryAt?: number;
  stopIntent?: StopIntent;
  blocker?: string;
}
export interface TransitionFacts {
  now: number;
  version: number;
  epoch: number;
  attemptId?: string;
  waitId?: string;
  kind?: WaitKind;
  intent?: StopIntent;
  retryAt?: number;
  reason?: string;
  verified?: boolean;
  authorized?: boolean;
  budget?: boolean;
  safe?: boolean;
}

function requireFact(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error("任务转换被拒绝：" + message);
}

const stopped = { paused_safe: "pause", cancelled_safe: "cancel", timed_out_safe: "timeout",
  replaced_safe: "replan", reconciled_cancel: "cancel", reconciled_pause: "pause" } as const;

/** 一次转换仅生成新快照。执行代次防止同一任务重启后被旧回调覆盖。 */
export class TaskMachine {
  static initial(deadline: number): MachineTask {
    return { state: "pending", taskVersion: 1, epoch: 0, deadline };
  }

  static reduce(task: Readonly<MachineTask>, event: TaskEvent, facts: TransitionFacts): MachineTask {
    const rule = transitions[event];
    requireFact(rule && (rule[0] as readonly string[]).includes(task.state), task.state + " → " + event);
    requireFact(task.taskVersion === facts.version && task.epoch === facts.epoch, "版本或代次过期");
    const active = !!task.activeAttemptId;
    if (active) requireFact(facts.attemptId === task.activeAttemptId, "尝试不匹配");
    const next: MachineTask = { ...task, taskVersion: task.taskVersion + 1, state: rule[1] };
    delete next.wait;
    if (event === "claim") {
      requireFact(!active && facts.attemptId && facts.authorized && facts.budget && facts.now < task.deadline, "领取条件不足");
      next.activeAttemptId = facts.attemptId;
      next.epoch++;
    }
    if (event === "park") {
      requireFact(active && facts.waitId && facts.kind && (task.state === "active" || task.state === "verifying"), "缺少等待条件");
      next.wait = { id: facts.waitId, kind: facts.kind, resume: task.state, expiresAt: task.deadline };
    }
    if (event === "resume_step" || event === "resume_check") {
      requireFact(active && task.wait && task.wait.id === facts.waitId && task.wait.resume === next.state &&
        facts.now < task.wait.expiresAt, "等待已失效");
    }
    if (["inputs_ready", "accepted", "resolved", "omit"].includes(event)) requireFact(facts.verified, "尚未核验");
    if (["accepted", "repair", "retryable", "invalidated", "owner_lost_safe", "resume"].includes(event))
      requireFact(facts.now < task.deadline, "已超过截止时间");
    if (["repair", "retryable", "invalidated", "owner_lost_safe"].includes(event)) requireFact(facts.budget, "预算不足");
    if (["retryable", "invalidated", "needs_review", "exhausted", "stop", "owner_lost_safe", "owner_lost_risky"].includes(event))
      requireFact(active, "没有活动尝试");
    if (["retryable", "invalidated", "owner_lost_safe", "needs_review"].includes(event)) requireFact(facts.safe, "清理未确认");
    if (event === "retryable" || event === "backoff_pending") {
      const at = event === "retryable" ? facts.retryAt : task.retryAt;
      requireFact(at !== undefined && at > facts.now && at < task.deadline, "无效退避时间");
      next.retryAt = at;
    }
    if (event.endsWith("_backoff") || event === "retry_due") {
      requireFact(!active && task.retryAt !== undefined, "并非退避等待");
      if (event === "retry_due") requireFact(facts.now >= task.retryAt, "退避未到期");
      if (event !== "pause_backoff") delete next.retryAt;
    }
    if (event.startsWith("deadline_")) requireFact(facts.now >= task.deadline, "尚未到期");
    if (event === "inputs_ready") {
      requireFact(!task.blocker && (!task.retryAt || facts.now >= task.retryAt), "尚有阻塞或退避");
      delete next.retryAt;
    }
    if (event === "stop") {
      requireFact(facts.intent, "缺少停止意图");
      next.stopIntent = facts.intent;
    }
    if (Object.hasOwn(stopped, event)) {
      requireFact(facts.safe && task.stopIntent === stopped[event as keyof typeof stopped], "清理未完成或停止意图不匹配");
      delete next.stopIntent;
    }
    if (next.state === "blocked") next.blocker = facts.reason ?? event;
    if (event === "resolved") {
      requireFact(!task.stopIntent, "必须先核对外部副作用");
      delete next.blocker;
    }
    if (event === "reconciled_pause") delete next.blocker;
    if (task.stopIntent && task.state === "blocked") requireFact(
      ["reconciled_cancel", "reconciled_pause", "abandoned"].includes(event), "外部结果待核对");
    // 离开 blocked（如 reconciled_cancel / abandoned）时清除旧阻塞原因；进入终态时清除 stopIntent，避免残留锁标。
    if (task.state === "blocked" && next.state !== "blocked") delete next.blocker;
    if (["succeeded", "cancelled", "failed", "skipped"].includes(next.state)) delete next.stopIntent;
    if (!["active", "verifying", "stopping"].includes(next.state) && !next.wait) delete next.activeAttemptId;
    return next;
  }

  /** 停止中的升级不产生新尝试。迟到的暂停回执不能覆盖取消。 */
  static escalate(task: MachineTask, intent: "cancel" | "timeout"): MachineTask {
    requireFact(task.state === "stopping" && task.stopIntent !== "cancel" && task.stopIntent !== intent, "不能降级或重复停止");
    return { ...task, stopIntent: intent, taskVersion: task.taskVersion + 1 };
  }
}

/** 旁路仅对有证据的粗粒度状态作比较。历史 running 无法还原等待类型。 */
export function compareProjection(task: MachineTask, status: TaskStatus) {
  const expected: Record<TaskStatus, TaskState[]> = {
    queued: ["pending", "ready"], running: ["active", "waiting", "verifying", "stopping"],
    completed: ["succeeded"], partial: ["blocked", "failed"], blocked: ["blocked"],
    failed: ["failed"], "timed-out": ["failed"], cancelled: ["cancelled"], interrupted: ["pending", "blocked"],
  };
  return { matches: expected[status].includes(task.state), unknownPhase: status === "running" };
}
