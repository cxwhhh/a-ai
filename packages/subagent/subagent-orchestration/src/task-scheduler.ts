import { randomUUID } from "node:crypto";
import type { StoredMessage } from "../../../protocol/src/lib/shared";
import type { LLMProvider } from "../../../llm/src/types";
import type { ApprovalNotice } from "../../../permissions/src/approvals";
import { readFileHash } from "../../../workspace/src/file-fingerprint";
import { runSubagentTask } from "../../subagent-child/src/child-runner";
import { emptyProgress, stopReason, TaskWatchdog } from "../../subagent-contract/src/progress-blockers";
import { assessResult } from "../../subagent-contract/src/result-contract";
import { SubagentRequestError } from "../../subagent-contract/src/task-contract";
import type { capabilityScope } from "../../subagent-guardrails/src/capability-scope";
import type { selectContext } from "../../subagent-guardrails/src/context-boundary";
import { completedWriteHash, getSubagentTask, startQueuedTask, settleTask, updateQueuedPlan, subagentName,
  type FileWriteVerification, type TaskRecord } from "../../subagent-recovery/src/ownership-claim";
import { inspectWorkflowTask, leaseFor, park } from "../../subagent-recovery/src/workflow-store";
import { abortable, type ChildChat, type ResearchContext, type RunningTask } from "../../subagent-recovery/src/runtime-types";
import type { ParentDelegation } from "./delegation-policy";
import type { ChildCapacity } from "./capacity";
import { dependencyIssue, withDependencyContext } from "./dependency-context";

type Prepared = {
  record: TaskRecord; created: boolean; scope: ReturnType<typeof capabilityScope>;
  inherited: ReturnType<typeof selectContext>; prompt: string; prior?: TaskRecord;
  followup: boolean; verifiedWrites?: readonly FileWriteVerification[];
  provider?: LLMProvider; contextWindow?: number;
};
export type Assignment = { record: TaskRecord; finished: Promise<TaskRecord> };

/** 订阅直接上游。只有全部必要输入到齐或阶段条件满足才领取，模型额度另由 ChildCapacity 调度。 */
export class TaskScheduler {
  constructor(private readonly running: Map<string, RunningTask>, private readonly pendingApprovals: Map<string, ApprovalNotice>,
    private readonly capacity: ChildCapacity) {}

  queueAfter(prepared: Prepared,
    upstream: Assignment[], ctx: ResearchContext, parent: ParentDelegation) {
    const { record } = prepared;
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, parent.signal, ...(ctx.signal ? [ctx.signal] : [])]);
    const ready = (sources: typeof upstream) => Promise.all(sources.map((source) => source.finished.then((settled) => {
      const issue = dependencyIssue(settled, record.assignment?.requiredFactKeys);
      if (issue) throw new Error(issue);
      return settled;
    }, () => { throw new Error(`上游「${source.record.contract.name ?? source.record.contract.task}」无法保存终态`); })));

    let revision = new AbortController();
    const workflow = inspectWorkflowTask(ctx, record.id);
    let version = workflow?.task.taskVersion;
    const run = async (): Promise<TaskRecord> => {
      let sources: TaskRecord[] = [];
      let input = prepared.inherited;
      let execution = ctx;
      let active: TaskRecord | undefined;
      try {
        const stage = record.assignment?.stage;
        const early = stage && await parent.board.stage(upstream[0].record.id, stage, signal);
        if (stage && early && (early.fact || early.version)) {
          const source = upstream[0];
          const fact = early.fact;
          const file = early.version ? prepared.scope.readPath(stage.key).full : undefined;
          if (file && await readFileHash(file, signal) !== early.version) throw new Error("阶段文件已变更，请重新规划");
          input = { evidence: [...input.evidence], excerpts: new Map(input.excerpts),
            text: input.text + "\n上游阶段资料，最终版本待核对\n" + JSON.stringify({ ...stage, ...early, ref: fact ? "D1.1" : undefined }) };
          if (fact) {
            input.evidence.push({ id: "D1.1", kind: "message", source: `subagent:${source.record.id}:${stage.key}` });
            input.excerpts.set("D1.1", fact.quote);
          }
          execution = { ...ctx, validateStage: async (current) => {
            const final = await abortable(source.finished, current);
            if (dependencyIssue(final)) return false;
            const inherited = withDependencyContext(prepared.inherited, [final]);
            if (file) {
              const version = completedWriteHash(ctx, final.id, stage.key);
              if (!version || !final.result?.writtenPaths?.includes(stage.key)) return false;
              const verifyFile = async (check: AbortSignal) => await readFileHash(prepared.scope.readPath(stage.key).full, check) === version;
              if (!await verifyFile(current)) return false;
              return version === early.version || { inherited, verifyFile };
            }
            const latest = final.result?.facts.find((row) => row.key === fact?.key);
            if (!latest || !fact) return false;
            return (latest.value === fact.value && latest.quote === fact.quote) || { inherited };
          } };
        } else {
          // 改边即撤销旧等待，旧 Promise 无权再领取任务。改动和领取均在同步段完成。
          for (;;) {
            const current = revision;
            try {
              sources = await abortable(ready(upstream), AbortSignal.any([signal, current.signal]));
              if (current !== revision) continue;
              if (stage?.mode === "artifact") {
                const version = completedWriteHash(ctx, sources[0].id, stage.key);
                if (!version || !sources[0].result?.writtenPaths?.includes(stage.key)) throw new Error("上游未交付指定文件");
                const verify = async (check: AbortSignal) => await readFileHash(prepared.scope.readPath(stage.key).full, check) === version;
                if (!await verify(signal)) throw new Error("上游文件已发生外部变化");
                execution = { ...ctx, validateStage: verify };
              }
              break;
            } catch (error) {
              if (current !== revision) continue;
              signal.throwIfAborted();
              const backup = parent.board.alternative(record);
              if (!backup || upstream[0]?.record.id === backup.record.id || !backup.record.id) throw error;
              const failed = await upstream[0].finished;
              if (failed.status === "cancelled") throw error;
              signal.throwIfAborted();
              version = updateQueuedPlan(ctx, record, [backup.record.id], undefined, version);
              upstream = [backup];
              parent.board.changed(record.id);
            }
          }
        }
        signal.throwIfAborted();
        if (workflow && workflow.task.deadline <= Date.now()) {
          stop.abort(new DOMException("工作流已到期", "TimeoutError"));
          signal.throwIfAborted();
        }
        // 比较排队版本、正式输入与旧表状态。校验失败也须让等待方收到明确的阻塞原因。
        active = startQueuedTask(ctx, record.id, version, !!execution.validateStage && !sources.length);
      } catch (error) {
        const { status, blocker } = signal.aborted ? stopReason(signal, false) : {
          status: "blocked" as const, blocker: { code: "dependency" as const, detail: (error as Error).message },
        };
        const progress = emptyProgress();
        progress.blockers.push(blocker);
        const checks = assessResult("", record.contract.acceptance ?? [], [], record.contract.factKeys);
        settleTask(ctx, record.id, { ...checks, status, progress, summary: blocker.detail, evidence: [],
          unresolved: [blocker.detail, ...checks.unresolved] }, undefined, undefined, undefined, signal.reason?.name === "HostShutdown");
        const settled = getSubagentTask(ctx, record.id);
        if (!settled) throw new Error("无法读取等待中的子任务结果");
        return settled;
      }
      // 这一步与启动模型同在一个同步段。只有领取成功的任务会开启执行计时。
      if (!active) throw new Error("无法领取等待中的子任务");
      record.status = active.status;
      record.updatedAt = active.updatedAt;
      if (parent.board.has(record.id)) parent.board.changed(record.id);
      return this.launch({ ...prepared, record: active, inherited: withDependencyContext(input, sources, record.assignment?.requiredFactKeys) }, execution, parent).finished;
    };
    const finished = run().finally(() => {
      if (this.running.get(record.id)?.finished === finished) this.running.delete(record.id);
    });
    this.running.set(record.id, { sessionId: ctx.sessionId, userId: ctx.userId, name: subagentName(record.contract), stop, finished,
      writePaths: prepared.scope.writablePaths,
      replan: (ids, replacement) => {
        signal.throwIfAborted();
        const next = ids.map((id) => parent.board.upstream(id));
        version = updateQueuedPlan(ctx, record, ids, replacement, version);
        upstream = next;
        revision.abort();
        revision = new AbortController();
      },
    });
    parent.track(finished);
    return { record, finished };
  }


  launch(prepared: Prepared, ctx: ResearchContext, parent?: ParentDelegation) {
    const { record, created, scope, inherited, prompt, prior, followup, verifiedWrites } = prepared;
    const existing = this.running.get(record.id);
    if (!created) return { record, finished: existing?.finished ?? Promise.resolve(record) };

    const lease = leaseFor(ctx, record.id);
    const stop = new AbortController();
    const deadline = inspectWorkflowTask(ctx, record.id)?.task.deadline;
    const duration = deadline ? Math.min(deadline - Date.now(), record.limits.timeoutMs) : record.limits.timeoutMs;
    const timeout = setTimeout(() => stop.abort(new DOMException("子任务达到时间上限", "TimeoutError")), Math.max(1, duration));
    timeout.unref();
    const watchdog = new TaskWatchdog(record.limits.idleTimeoutMs, stop, record.limits.firstTokenTimeoutMs);
    const signals = [stop.signal];
    if (ctx.signal) signals.push(ctx.signal);
    if (parent) signals.push(parent.signal);
    const signal = AbortSignal.any(signals);
    // 进程中断有独立的未答快照。正常结算（包括主动取消）已把待收消息并入历史，
    // 按本次未答数取回末尾的用户消息，兼容旧记录并保留原 ID，避免被历史摘要截断或重复投递。
    const count = prior?.result?.dialogue?.unanswered ?? 0;
    const unanswered = prior?.unansweredMessages ?? (count > 0
      ? prior?.messages?.filter(({ role }) => role === "user").slice(-count) ?? []
      : []);
    const pending = new Set(unanswered.map(({ id }) => id));
    const chat: ChildChat = {
      messages: (prior?.messages ?? []).filter(({ id }) => !pending.has(id)),
      pending: [...unanswered, ...(prior?.pendingMessages ?? [])],
    };
    if (!prior || followup || (prior.id === record.id && !chat.messages.length)) {
      chat.messages.push({
        id: followup ? `${record.id}:followup` : record.id, role: "user",
        content: record.contract.task, createdAt: record.createdAt,
      });
    }
    const historyLength = chat.messages.length;
    const effectiveCtx: ResearchContext = {
      ...ctx,
      ...(prepared.provider ? { provider: prepared.provider } : {}),
      ...(prepared.contextWindow !== undefined ? { contextWindow: prepared.contextWindow } : {}),
    };
    const onCapacityWait = lease ? () => park(ctx, record.id, leaseFor(ctx, record.id), "capacity") : undefined;
    const limited = this.capacity.bind(effectiveCtx, signal, watchdog, record.assignment?.priority, onCapacityWait);
    const maintenance = ctx.resolveProvider?.("maintenance");
    if (maintenance && maintenance.provider !== effectiveCtx.provider) {
      const boundMaint = this.capacity.bind({ ...effectiveCtx, provider: maintenance.provider }, signal, watchdog,
        record.assignment?.priority, onCapacityWait);
      limited.maintenanceProvider = boundMaint.provider;
    }
    if ((record.assignment?.dispatch === "async" || record.assignment?.feedback) && !record.assignment.stage && parent && !ctx.disabled.agent_signal) {
      limited.collaboration = parent.board.endpoint(record);
    }
    const finished = runSubagentTask({
      record, lease, ctx: limited, scope, inherited, rolePrompt: prompt, signal, watchdog,
      lookups: parent?.lookups, chat, pendingApprovals: this.pendingApprovals, prior, followup, verifiedWrites,
    }).finally(() => {
      clearTimeout(timeout);
      watchdog.close();
      this.running.delete(record.id);
    });
    this.running.set(record.id, { sessionId: ctx.sessionId, userId: ctx.userId, name: subagentName(record.contract), stop, finished, writePaths: scope.writablePaths,
      send: (content) => {
        if (typeof content !== "string" || !content.trim()) throw new SubagentRequestError("补充消息不能为空", 400);
        if (content.length > 4_000) throw new SubagentRequestError("补充消息长度不能超过 4000 字符", 400);
        if (signal.aborted || !chat.save) throw new SubagentRequestError("子 Agent 已结束或正在收尾", 409);
        if (chat.messages.slice(historyLength).filter(({ role }) => role === "user").length + chat.pending.length >= 20) {
          throw new SubagentRequestError("当前子任务的补充消息已达上限", 409);
        }
        const message: StoredMessage = { id: randomUUID(), role: "user", content: content.trim(), createdAt: Date.now() };
        chat.pending.push(message);
        try { chat.save(); } catch (error) { chat.pending.pop(); throw error; }
        return message;
      },
    });
    parent?.track(finished);
    return { record, finished };
  }


}
