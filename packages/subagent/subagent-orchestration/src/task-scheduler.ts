import { randomUUID } from "node:crypto";
import type { StoredMessage } from "../../../protocol/src/lib/shared";
import type { LLMProvider } from "../../../llm/src/types";
import type { ApprovalNotice } from "../../../permissions/src/approvals";
import { runSubagentTask } from "../../subagent-child/src/child-runner";
import { emptyProgress, stopReason, TaskWatchdog } from "../../subagent-contract/src/progress-blockers";
import { SubagentRequestError, taskReadScope } from "../../subagent-contract/src/task-contract";
import type { capabilityScope } from "../../subagent-guardrails/src/capability-scope";
import type { selectContext } from "../../subagent-guardrails/src/context-boundary";
import { getSubagentTask, settleTask, startQueuedTask, subagentName, type FileWriteVerification, type TaskRecord } from "../../subagent-recovery/src/ownership-claim";
import { inspectWorkflowTask, leaseFor, park } from "../../subagent-recovery/src/workflow-store";
import { abortable, type ChildChat, type ResearchContext, type RunningTask } from "../../subagent-recovery/src/runtime-types";
import { ParentDelegation } from "./delegation-policy";
import type { ChildCapacity } from "./capacity";
import { dependencyIssue, withDependencyContext } from "./dependency-context";
import type { WorkflowEngine } from "./workflow-engine";

type Prepared = {
  record: TaskRecord;
  created: boolean;
  scope: ReturnType<typeof capabilityScope>;
  inherited: ReturnType<typeof selectContext>;
  extraRules: string;
  prior?: TaskRecord;
  followup: boolean;
  verifiedWrites?: readonly FileWriteVerification[];
  provider?: LLMProvider;
  contextWindow?: number;
};
export type Assignment = { record: TaskRecord; finished: Promise<TaskRecord> };

/** 订阅直接上游；所有上游完成后交接结果并启动，模型额度由 ChildCapacity 统一调度。 */
export class TaskScheduler {
  constructor(
    private readonly running: Map<string, RunningTask>,
    private readonly pendingApprovals: Map<string, ApprovalNotice>,
    private readonly capacity: ChildCapacity,
    private readonly acquireWriteLock?: (taskId: string, taskName: string, owner: ResearchContext, filePath: string, includeDescendants?: boolean) => () => void,
    private readonly orchestrator?: WorkflowEngine,
  ) {}

  queueAfter(prepared: Prepared, upstream: Assignment[], ctx: ResearchContext, parent: ParentDelegation) {
    const { record } = prepared;
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, parent.signal, ...(ctx.signal ? [ctx.signal] : [])]);
    const ready = () => Promise.all(upstream.map((source) => source.finished.then((settled) => {
      const issue = dependencyIssue(settled);
      if (issue) throw new Error(issue);
      return settled;
    }, () => {
      throw new Error(`上游「${source.record.contract.name ?? source.record.contract.task.slice(0, 24)}」无法保存终态`);
    })));
    const workflow = inspectWorkflowTask(ctx, record.id);
    const version = workflow?.task.taskVersion;

    const run = async (): Promise<TaskRecord> => {
      let sources: TaskRecord[] = [];
      let active: TaskRecord | undefined;
      try {
        sources = await abortable(ready(), signal);
        signal.throwIfAborted();
        if (workflow && workflow.task.deadline <= Date.now()) {
          stop.abort(new DOMException("工作流已到期", "TimeoutError"));
          signal.throwIfAborted();
        }
        active = startQueuedTask(ctx, record.id, version, false);
      } catch (error) {
        const { status, blocker } = signal.aborted ? stopReason(signal, false) : {
          status: "blocked" as const,
          blocker: { code: "dependency" as const, detail: (error as Error).message },
        };
        const progress = emptyProgress();
        progress.blockers.push(blocker);
        settleTask(ctx, record.id, {
          status, progress, summary: blocker.detail, evidence: [], unresolved: [blocker.detail],
        }, undefined, undefined, undefined, signal.reason?.name === "HostShutdown");
        const settled = getSubagentTask(ctx, record.id);
        if (!settled) throw new Error("无法读取等待中的子任务结果");
        return settled;
      }
      if (!active) throw new Error("无法领取等待中的子任务");
      record.status = active.status;
      record.updatedAt = active.updatedAt;
      if (parent.board.has(record.id)) parent.board.changed(record.id);
      return this.launch({
        ...prepared,
        record: active,
        inherited: withDependencyContext(prepared.inherited, sources),
      }, ctx, parent).finished;
    };

    const finished = run().finally(() => {
      if (this.running.get(record.id)?.finished === finished) this.running.delete(record.id);
    });
    this.running.set(record.id, {
      sessionId: ctx.sessionId,
      userId: ctx.userId,
      name: subagentName(record.contract),
      stop,
      finished,
      writePaths: prepared.scope.writablePaths,
      activeWriteLocks: new Set(),
    });
    parent.track(finished);
    return { record, finished };
  }

  launch(prepared: Prepared, ctx: ResearchContext, parent?: ParentDelegation) {
    const { record, created, scope, inherited, extraRules, prior, followup, verifiedWrites } = prepared;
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
        id: followup ? `${record.id}:followup` : record.id,
        role: "user",
        content: record.contract.task,
        createdAt: record.createdAt,
      });
    }
    const historyLength = chat.messages.length;
    const effectiveCtx: ResearchContext = {
      ...ctx,
      inputId: ctx.inputId ?? record.inputId,
      ...(prepared.provider ? { provider: prepared.provider } : {}),
      ...(prepared.contextWindow !== undefined ? { contextWindow: prepared.contextWindow } : {}),
    };
    const onCapacityWait = lease ? () => park(ctx, record.id, leaseFor(ctx, record.id), "capacity") : undefined;
    const limited = this.capacity.bind(effectiveCtx, signal, watchdog, record.assignment?.priority, onCapacityWait);
    const maintenance = ctx.resolveProvider?.("maintenance");
    if (maintenance && maintenance.provider !== effectiveCtx.provider) {
      const boundMaint = this.capacity.bind(
        { ...effectiveCtx, provider: maintenance.provider }, signal, watchdog, record.assignment?.priority, onCapacityWait,
      );
      limited.maintenanceProvider = boundMaint.provider;
    }
    const taskName = subagentName(record.contract);
    if (this.acquireWriteLock) {
      limited.acquireWriteLock = (filePath, includeDescendants) =>
        this.acquireWriteLock!(record.id, taskName, ctx, filePath, includeDescendants);
    }
    // 仅项目一级工作线程注入极克制的二级派生入口；二级子任务结束后随本线程一同清理，并严格继承/收窄父权限边界。
    const childParent = scope.canDelegate ? new ParentDelegation(Math.max(1, duration)) : undefined;
    if (childParent) {
      const parentReadScope = taskReadScope(record.contract) ?? ctx.parentScope?.readScope;
      const parentHosts = record.contract.hosts ?? ctx.parentScope?.hosts;
      const inheritedParentScope = {
        access: scope.access === "workspace" ? "workspace" as const : "readonly" as const,
        ...(scope.writeScopeLabels.length > 0 ? { writeScope: [...scope.writeScopeLabels] } : {}),
        ...(parentReadScope?.length ? { readScope: [...parentReadScope] } : {}),
        ...(parentHosts !== undefined ? { hosts: [...parentHosts] } : {}),
      };
      limited.drainDelegations = () => childParent.board.drain();
      limited.runDelegation = async (call, callSignal, parentCallId) => {
        const { runSubagentTool } = await import("./tool-adapter");
        const mergedSignal = callSignal !== signal ? AbortSignal.any([signal, callSignal]) : signal;
        const result = await runSubagentTool(call, {
          ...effectiveCtx,
          runDelegation: undefined,
          drainDelegations: undefined,
          signal: mergedSignal,
          projectWorker: true,
          depth: (ctx.depth ?? 0) + 1,
          parentTaskId: record.id,
          parentScope: inheritedParentScope,
          origin: { runId: record.runId, inputId: record.inputId, parentCallId },
          parent: childParent,
          orchestrator: this.orchestrator,
        });
        return {
          content: result.content,
          isError: result.isError,
          status: result.status,
          ...("errorKind" in result && result.errorKind ? { errorKind: result.errorKind } : {}),
        };
      };
    }

    const finished = (async () => {
      try {
        return await runSubagentTask({
          record, lease, ctx: limited, scope, inherited, extraRules, signal, watchdog,
          chat, pendingApprovals: this.pendingApprovals, prior, followup, verifiedWrites,
        });
      } finally {
        clearTimeout(timeout);
        watchdog.close();
        try { await childParent?.close(); }
        finally { this.running.delete(record.id); }
      }
    })();
    this.running.set(record.id, {
      sessionId: ctx.sessionId,
      userId: ctx.userId,
      name: taskName,
      parentTaskId: ctx.parentTaskId,
      stop,
      finished,
      writePaths: scope.writablePaths,
      activeWriteLocks: new Set(),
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
