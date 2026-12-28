import { TaskMachine, compareProjection, type TaskEvent, type TransitionFacts } from "../../subagent-contract/src/task-machine";
import type { Assignment } from "./task-scheduler";

export type ShadowReport = { id: string; matches: boolean; unknownPhase: boolean };

/** 旁路只读已有句柄和终态，不分配运行资源。历史 running 不能推断曾经等过哪些事件。 */
export function observeShadow({ record, finished }: Assignment, report?: (result: ShadowReport) => void) {
  const started = record.status;
  void finished.then((final) => {
    let task = TaskMachine.initial(Number.MAX_SAFE_INTEGER);
    const apply = (event: TaskEvent, facts?: Partial<TransitionFacts>) => {
      task = TaskMachine.reduce(task, event, { version: task.taskVersion, epoch: task.epoch,
        attemptId: task.activeAttemptId, now: final.updatedAt, ...facts });
    };
    const ran = started === "running" || !!final.messages?.length || final.progress.steps > 0;
    if (ran) {
      apply("inputs_ready", { verified: true });
      apply("claim", { attemptId: final.id, budget: true, authorized: true });
      if (final.status === "completed") {
        apply("candidate");
        apply("accepted", { verified: !!final.result && !final.result.unresolved.length && (final.result.acceptance ?? []).every((a) => a.met) });
      } else if (final.status === "cancelled" || final.status === "timed-out") {
        const cancel = final.status === "cancelled";
        apply("stop", { intent: cancel ? "cancel" : "timeout" });
        apply(cancel ? "cancelled_safe" : "timed_out_safe", { safe: true });
      } else if (final.status === "interrupted") apply("owner_lost_risky");
      else if (final.status === "failed") apply("exhausted");
      else apply("needs_review", { safe: true });
    } else if (final.status === "cancelled") apply("cancel_idle");
    else apply("impossible");
    return { id: final.id, matches: compareProjection(task, final.status).matches, unknownPhase: ran };
  }).catch(() => ({ id: record.id, matches: false, unknownPhase: true })).then((result) => {
    if (report) report(result);
    else if (!result.matches) console.warn("子任务旁路状态不一致", record.id);
  }).catch(() => { /* 诊断订阅者的错误不能影响原回执 */ });
}
