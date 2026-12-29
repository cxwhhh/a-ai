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

/** 每条转换规则的守卫与同事务动作说明；文档生成脚本直接消费此常量，避免源码与 Markdown 表格漂移。 */
export const transitionNotes: Readonly<Record<TaskEvent, string>> = {
  inputs_ready: "输入版本满足且仍在有效计划内，登记就绪时间",
  inputs_lost: "领取前发生改图或上游撤回，移出就绪索引",
  impossible: "必要条件已无解且没有合格替代，记录缺口",
  claim: "工作流 active，授权和预算充足，资源预留有效，创建唯一尝试与执行代次",
  park: "持久化等待原因、签名、续步位置及期限，释放模型槽",
  resume_step: "同一尝试收到对应事件，续步位置为执行，重新申请所需配额",
  resume_check: "同一尝试收到最终输入或核验资源，续步位置为验收",
  candidate: "冻结候选、证据及输入版本，释放模型槽",
  accepted: "当前输入、写后验证和全部必需验收均通过，完成尝试并发布正式输出",
  repair: "可在原尝试中补证，扣除剩余步骤，不得重新分配预算",
  retryable: "有活动尝试，原执行已安全清理，结算该尝试并登记持久退避时间",
  retry_due: "无活动尝试，原退避已到期，重新检查输入和权限",
  invalidated: "有活动尝试，换版后只读计算已停止且仍有重算预算，旧尝试记 superseded，丢弃临时推导，保留预算扣减",
  needs_review: "已停止并保存检查点，需要补充材料、审批改变或人工核验",
  exhausted: "不可重试或预算不足，终结原尝试，记录原因",
  resolved: "指定阻塞已解决且有证据，重新求值，不直接成功",
  pause_idle: "无有效尝试，保存原阻塞与输入版本，移除调度资格",
  pause_backoff: "仅无尝试的退避等待，保留原退避截止时间",
  resume: "显式恢复，仍在期限内，重查阻塞、退避、授权及输入",
  backoff_pending: "暂停前的退避尚未到期，无活动尝试",
  cancel_idle: "无有效尝试，删除本次等待，不删除证据、写入记录与隔离标志",
  cancel_backoff: "无有效尝试，撤销退避计时",
  omit: "当前版本明确舍弃，必需交付已被替代或该分支可选",
  deadline_idle: "无尝试且绝对期限已到，保留 timeout 原因",
  deadline_backoff: "无活动尝试，退避期间绝对期限已到",
  stop: "有活动尝试，记录 pause、cancel、timeout 或 replan 意图，禁止新外部动作",
  paused_safe: "暂停意图仍有效，保存可续检查点，关闭原尝试",
  cancelled_safe: "取消有效且已确认清理，关闭原尝试",
  timed_out_safe: "期限耗尽且清理完成，记录超时",
  replaced_safe: "已停止且新版本批准舍弃原节点",
  cleanup_uncertain: "外部结果不明，保留停止意图、隔离路径和人工核验要求，撤销执行代次",
  reconciled_cancel: "原意图为取消且已核对外部作用，禁止重新执行",
  reconciled_pause: "原意图为暂停且已核对完成，仍需显式恢复",
  abandoned: "无可接受修复方案或预算，保留外部风险隔离记录",
  owner_lost_safe: "有旧执行者，原尝试记 interrupted，后台允许安全接管且有预算",
  owner_lost_risky: "有旧执行者，未交接、待核验或需用户明确恢复，先撤销旧代次",
};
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
