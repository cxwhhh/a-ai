import { createHash, randomUUID } from "node:crypto";
import { taskRequirementsPrompt } from "../../../context-engine/src/context";
import type { ApprovalNotice } from "../../../permissions/src/approvals";
import { PlanCompiler } from "./plan-compiler";
import { TaskScheduler, type Assignment } from "./task-scheduler";
import { enroll, handOff, inspectWorkflowTask, pruneWorkflowHistory, reconcileWriteReview, requestCancel } from "../../subagent-recovery/src/workflow-store";
import { observeShadow, type ShadowReport } from "./shadow";
import { DEFAULT_MODEL_CONTEXT_WINDOW } from "../../../protocol/src/lib/settings";
import { tx } from "../../../storage/src/db";
import { capabilityScope } from "../../subagent-guardrails/src/capability-scope";
import { EXCERPT_CHARS, selectContext } from "../../subagent-guardrails/src/context-boundary";
import { admitDelegation, parseDelegationPlan, ParentDelegation } from "./delegation-policy";
import { ChildCapacity, type CapacityLimits } from "./capacity";
import { dependencyIssue, withDependencyContext } from "./dependency-context";
import {
  backgroundGroups, reclaimBackground,
  getInterruptedWrites,
  getSubagentTask,
  readTaskStatus,
  getTaskThreadState,
  isFileRevision,
  latestTaskRetry,
  listRecoverableDelegations,
  pendingWriteReviews,
  registerTask, checkGoalBudget,
  settleInterrupted,
  subagentName,
  type FileWriteVerification,
  type TaskOrigin,
  type TaskOwner,
  type TaskRecord,
} from "../../subagent-recovery/src/ownership-claim";
import { RETRYABLE_TASK_STATUSES } from "../../subagent-contract/src/progress-blockers";
import { EXECUTION_TOOLS, MAX_TASK_TIMEOUT_MS, MIN_TASK_TIMEOUT_MS, WRITE_TOOLS, type SubagentRole } from "../../subagent-contract/src/role-budget";
import { mayHaveWritten, recoverable, type ResearchContext, type RunningTask } from "../../subagent-recovery/src/runtime-types";
import { referencedRevisionFile } from "../../subagent-child/src/scoped-tool-executor";
import { parseTaskContract, SubagentRequestError } from "../../subagent-contract/src/task-contract";
import { WriteLockCoordinator } from "./write-lock";
import { canSafelyRecoverWrites, verifyTaskWrites } from "../../subagent-recovery/src/write-verification";

const LEGACY_FINGERPRINT_TIMEOUT_MS = 120_000;

/**
 * 子任务生命周期编排器：
 * - 负责单任务、批内 DAG 分工与受控恢复的事务性登记、幂等去重与依赖排队；
 * - 通过 WriteLockCoordinator 与主对话双向协调文件/目录写入冲突；
 * - 管理运行期取消、补充消息（sendMessage）、待审批态查询与优雅停机。
 * 具体单任务执行循环由 child-runner.ts 承载。
 */
export class WorkflowEngine {
  private readonly running = new Map<string, RunningTask>();
  private readonly pendingApprovals = new Map<string, ApprovalNotice>();
  private readonly writeLocks = new WriteLockCoordinator(pendingWriteReviews);
  private accepting = true;
  private readonly capacity: ChildCapacity;

  private readonly scheduler: TaskScheduler;
  constructor(limits?: Partial<CapacityLimits>, private readonly mode = process.env.A_SUBAGENT_ENGINE ?? "workflow",
    private readonly onShadow?: (report: ShadowReport) => void) {
    if (!["workflow", "readonly", "shadow", "legacy"].includes(mode)) throw new Error("无效的子任务引擎配置");
    this.capacity = new ChildCapacity(limits);
    this.scheduler = new TaskScheduler(this.running, this.pendingApprovals, this.capacity);
  }

  resizeModelCapacity(changes: Partial<Omit<CapacityLimits, "commands">>) { this.capacity.resize(changes); }

  /** 历史句柄不跨轮复用。后台任务用原始 ID 和当前会话归属重新订阅。 */
  attachBackground(ctx: ResearchContext, parent: ParentDelegation, id: string) {
    parent.board.bind(ctx);
    settleInterrupted(ctx);
    const record = getSubagentTask(ctx, id);
    if (record?.assignment?.dispatch !== "background" || ((record.role === "implementation" || record.contract.writePaths?.length) && !record.assignment.backgroundWrites)) {
      throw new SubagentRequestError("找不到当前会话的后台任务", 404);
    }
    const live = this.running.get(id);
    if (!live && (record.status === "running" || record.status === "queued")) {
      throw new SubagentRequestError("后台执行器不可用，请核对中断记录", 409);
    }
    parent.board.attach({ record, finished: live?.finished ?? Promise.resolve(record) });
  }

  /** 清理已过期终态工作流的冗余事件与旧计划版本，不触碰活跃任务与正式输出。 */
  pruneHistory(options?: Parameters<typeof pruneWorkflowHistory>[0]) {
    return pruneWorkflowHistory(options);
  }

  /** 按子 Agent 角色解析专用模型和上下文窗口；未配置时沿用父上下文。 */
  private routedContext(ctx: ResearchContext, role: SubagentRole): ResearchContext {
    const routed = ctx.resolveProvider?.(role);
    if (!routed) return ctx;
    return { ...ctx, provider: routed.provider, contextWindow: routed.contextWindow ?? ctx.contextWindow };
  }

  /** 后台不持有旧父轮的推流或控制器，但保留只写 SQLite 的 Trace 记录器；commandApproval 固定为最严格的 "ask"，避免脱离父轮后静默放行写操作。 */
  private detached(ctx: ResearchContext): ResearchContext {
    const { userId, sessionId, provider, session, workspace, disabled, registry, contextWindow, projectRules, trace, resolveProvider, retryPolicy } = ctx;
    return { userId, sessionId, provider, session, workspace, disabled, registry, contextWindow, projectRules, trace, resolveProvider, retryPolicy, commandApproval: "ask" };
  }

  /** 人工核对磁盘写入后解除 external_effect 保护锁定，拒绝操作仍在运行的任务。 */
  reconcileWriteReview(owner: TaskOwner, id: string) {
    settleInterrupted(owner);
    const active = this.running.get(id);
    if (active && active.sessionId === owner.sessionId && active.userId === owner.userId) {
      throw new SubagentRequestError("子任务仍在运行，请先停止再解除锁定", 409);
    }
    reconcileWriteReview(owner, id);
    return getSubagentTask(owner, id);
  }

  /** Host 启动先恢复依赖图和写锁，再开放请求。单分支异常只延后该分支及其下游，不影响同组其他独立健康分支。 */
  async restoreBackground(resolve: (owner: TaskOwner) => Promise<ResearchContext | undefined>) {
    const resumed: string[] = [], deferred: string[] = [];
    for (const { owner, ids } of backgroundGroups()) {
      try {
        settleInterrupted(owner);
        const context = await resolve(owner);
        if (!context || context.sessionId !== owner.sessionId || context.userId !== owner.userId ||
          context.disabled.delegate_tasks || context.disabled.manage_agents) throw new Error("当前会话不能恢复后台分工");
        const ctx = this.detached(context);
        const idSet = new Set(ids);
        const records = new Map<string, TaskRecord | undefined>();
        const order: string[] = [];
        const visiting = new Set<string>();
        const visited = new Set<string>();
        const loadOld = (id: string) => {
          if (!records.has(id)) records.set(id, getSubagentTask(ctx, id));
          return records.get(id);
        };
        const visit = (id: string) => {
          if (visited.has(id)) return;
          if (visiting.has(id)) throw new Error("后台依赖循环");
          visiting.add(id);
          const old = loadOld(id);
          for (const source of old?.dependencyIds ?? []) {
            if (idSet.has(source)) visit(source);
          }
          visiting.delete(id);
          visited.add(id);
          order.push(id);
        };
        for (const id of ids) visit(id);

        const attempts = new Map<string, Assignment>();
        const bad = new Set<string>();
        const preparedList: ReturnType<WorkflowEngine["prepare"]>[] = [];
        for (const id of order) {
          const old = loadOld(id);
          const plan = old?.assignment;
          const upstreamIds = old?.dependencyIds ?? [];
          const expectedProviderId = this.routedContext(ctx, old?.role ?? "research").provider.id;
          if (!old || old.status !== "interrupted" || plan?.dispatch !== "background" || !plan.deadline ||
            plan.providerId !== expectedProviderId || ((old.role === "implementation" || old.contract.writePaths?.length) && !plan.backgroundWrites) ||
            old.writeAttempts?.length || (old.messages?.some((m) => m.toolCalls?.some((c) => EXECUTION_TOOLS.has(c.name))) &&
              inspectWorkflowTask(ctx, id)?.task.state !== "pending") ||
            upstreamIds.some((source) => bad.has(source))) {
            bad.add(id);
            deferred.push(id);
            continue;
          }
          let externalInvalid = false;
          for (const source of upstreamIds) {
            if (idSet.has(source) || attempts.has(source)) continue;
            const upstream = loadOld(source);
            if (!upstream || dependencyIssue(upstream)) { externalInvalid = true; break; }
            attempts.set(source, { record: upstream, finished: Promise.resolve(upstream) });
          }
          if (externalInvalid) {
            bad.add(id);
            deferred.push(id);
            continue;
          }
          try {
            const prepared = tx(() => {
              const candidate = this.prepare({}, ctx, old, undefined, old.dependencyIds, plan, undefined, old);
              const batch = [...preparedList, candidate];
              const indexById = new Map(batch.map((item, idx) => [item.record.id, idx]));
              const deps = batch.map(({ record }) => (record.dependencyIds ?? []).flatMap((depId) => {
                const idx = indexById.get(depId);
                return idx === undefined ? [] : [idx];
              }));
              this.writeLocks.checkBatchWrites(this.running, ctx, batch, deps);
              return candidate;
            });
            preparedList.push(prepared);
          } catch {
            bad.add(id);
            deferred.push(id);
          }
        }
        if (!preparedList.length) continue;
        const group = new ParentDelegation(Math.max(1, Math.min(...preparedList.map((p) => p.record.assignment!.deadline!)) - Date.now()));
        for (const task of preparedList) {
          const dependencies = (task.record.dependencyIds ?? []).map((id) => attempts.get(id)!);
          attempts.set(task.record.id, task.created && dependencies.length ? this.scheduler.queueAfter(task, dependencies, ctx, group) : this.scheduler.launch(task, ctx, group));
          resumed.push(task.record.id);
        }
        void Promise.allSettled([...attempts.values()].map((a) => a.finished)).then(() => group.close());
      } catch { deferred.push(...ids); }
    }
    return { resumed, deferred };
  }

  /** 只登记新任务。重放保留原引擎和回执，即使进程已切换准入模式。 */
  private admit(ctx: ResearchContext, assignments: { created: boolean; record: TaskRecord }[],
    workflowId: string = randomUUID(), deadline = Date.now() + MAX_TASK_TIMEOUT_MS, readOnly = true) {
    checkGoalBudget(ctx, assignments.flatMap(({ created, record }) => created ? [record] : []));
    if (this.mode !== "workflow" && !(this.mode === "readonly" && readOnly && assignments.every((a) => a.record.role !== "implementation" && !a.record.contract.writePaths?.length))) return;
    for (const { created, record } of assignments) if (created) enroll(ctx, record, workflowId, deadline);
  }

  private single(ctx: ResearchContext, prepare: () => ReturnType<WorkflowEngine["prepare"]>) {
    const prepared = tx(() => {
      const tasks = this.writeLocks.checkBatchWrites(this.running, ctx, [prepare()]);
      this.admit(ctx, tasks);
      return tasks[0];
    });
    return this.scheduler.launch(prepared, ctx);
  }

  start(input: unknown, ctx: ResearchContext, origin: TaskOrigin, parent?: ParentDelegation, verifiedWrites?: readonly FileWriteVerification[]) {
    if (!parent) {
      settleInterrupted(ctx);
      return this.single(ctx, () => this.prepare(input, ctx, origin, undefined, undefined, undefined, verifiedWrites));
    }
    const [prepared] = this.registerAssignments([input], ctx, origin, parent);
    return this.scheduler.launch(prepared, ctx, parent);
  }

  /** 查询指定路径（或目录及其子文件）是否正被本会话的活跃子任务独占写入。 */
  activeWriteOwner(owner: TaskOwner, filePath: string, includeDescendants = false) {
    return this.writeLocks.activeWriteOwner(this.running, owner, filePath, includeDescendants);
  }

  /** 主对话写入/删除/移动/解压文件前登记占位，写完后释放；若子任务已独占该文件（或目录下文件）则抛 409。 */
  trackParentWrite(owner: TaskOwner, filePath: string, includeDescendants = false) {
    return this.writeLocks.trackParentWrite(this.running, owner, filePath, includeDescendants);
  }

  /** 用户在子线程发起后续轮次。沿用线程历史，预算、取消和结算独立于父轮。 */
  continueTask(message: string, file: string | undefined, ctx: ResearchContext, origin: TaskOrigin & { retryOf: string }) {
    settleInterrupted(ctx);
    return this.single(ctx, () => this.prepare({}, ctx, origin, { message, file }));
  }

  startPlan(input: Record<string, unknown>, ctx: ResearchContext, origin: TaskOrigin, parent: ParentDelegation) {
    parent.board.bind(ctx);
    const { plan, external, readOnly } = PlanCompiler.compile(input, ctx.disabled, (id) => parent.board.upstream(id));
    const background = plan.dispatch === "background";
    const group = background ? new ParentDelegation() : parent;
    const execution = background ? this.detached(ctx) : ctx;
    // 所有分工登记同成同败。契约、权限或幂等键冲突时，不会先跑起前几个任务。
    const prepared = this.registerAssignments(plan.tasks, ctx, origin, parent, plan, readOnly);
    const assignments: Assignment[] = [];
    for (const index of plan.order) {
      const task = prepared[index];
      const upstream = [...plan.dependencies[index].map((dependency) => assignments[dependency]), ...external[index]];
      assignments[index] = upstream.length && task.created
        ? this.scheduler.queueAfter(task, upstream, execution, group)
        : this.scheduler.launch(task, execution, group);
      if (plan.dispatch || plan.scheduling[index].feedback) {
        const scope = plan.channels[index] ? createHash("sha256").update(JSON.stringify([task.scope.identity, task.inherited.text,
          [...task.inherited.excerpts], task.record.dependencyIds])).digest("hex") : "";
        parent.board.attach(assignments[index], scope);
      }
    }
    if (this.mode === "shadow") for (const item of assignments) observeShadow(item, this.onShadow);
    if (background) parent.ownBackground(group, assignments.map((item) => item.finished),
      () => handOff(ctx, assignments.map((item) => item.record.id)));
    return { plan, assignments };
  }

  /** 原增边入口保留兼容。 */
  addDependency(ctx: ResearchContext, parent: ParentDelegation, id: string, source: string) {
    this.replan(ctx, parent, id, "add_dependency", source);
  }

  /** 替换排队工作说明不改变验收、角色、工具、文件权限和事实归属。 */
  replan(ctx: ResearchContext, parent: ParentDelegation, id: string, action: "add_dependency" | "remove_dependency" | "replace_task", value: string) {
    parent.assertOpen();
    parent.board.bind(ctx);
    const { record } = parent.board.upstream(id);
    const task = this.running.get(id);
    if (!task?.replan || task.userId !== ctx.userId || task.sessionId !== ctx.sessionId ||
        record.assignment?.channel || record.assignment?.feedback || record.assignment?.stage || record.assignment?.requiredFactKeys || record.assignment?.fallbackKey) {
      throw new SubagentRequestError("排队任务不可修改", 409);
    }
    const ids = record.dependencyIds ?? [];
    if (action === "replace_task") {
      const replacement = parseTaskContract({ ...record.contract, task: value });
      const topic = (text: string) => text.normalize("NFKC").replace(/\s+/g, "").toLowerCase();
      if (parent.board.ids.some((other) => other !== id &&
          topic(parent.board.upstream(other).record.contract.task) === topic(replacement.task))) {
        throw new SubagentRequestError("替换后的工作说明与现有分工重复", 409);
      }
      task.replan(ids, replacement.task);
    } else if (action === "remove_dependency") task.replan(parent.board.checkRemoval(id, value));
    else task.replan([...ids, parent.board.checkEdge(id, value).record.id]);
    parent.board.changed(id);
  }

  /** 在一个事务里重建所选分工的依赖顺序。已验收结果和本轮已启动的尝试作为现成输入；含写入记录的分支需先通过磁盘核验。 */
  async recoverTasks(ids: string[], ctx: ResearchContext, origin: TaskOrigin, parent: ParentDelegation, inputId: string) {
    parent.assertOpen();
    const available = new Map(listRecoverableDelegations(ctx, inputId).map((entry) => [entry.task.id, entry]));
    // 磁盘哈希核验在数据库事务外完成，避免持锁期间阻塞事件循环。
    const verified = new Map<string, FileWriteVerification[]>();
    for (const entry of available.values()) {
      const { latest } = entry;
      if (latest.writeAttempts?.length && !isFileRevision(latest) && RETRYABLE_TASK_STATUSES.has(latest.status)) {
        verified.set(latest.id, await verifyTaskWrites(ctx.workspace, latest, getInterruptedWrites(ctx, latest.id), ctx.signal));
      }
    }
    // 文件核验期间父轮可能关闭，进入登记事务前重新确认归属。
    ctx.signal?.throwIfAborted();
    parent.assertOpen();
    const plan = tx(() => {
      const entries = new Map<string, { record: TaskRecord; prepared?: ReturnType<WorkflowEngine["prepare"]>; upstream: string[] }>();
      const visit = (id: string) => {
        if (entries.has(id)) return;
        const entry = available.get(id);
        if (!entry) throw new SubagentRequestError("只能恢复上一轮中断记录中的子任务", 404);
        const { task, latest } = entry;
        if (!dependencyIssue(latest) || (latest.inputId === origin.inputId && entry.active)) {
          entries.set(id, { record: latest, upstream: [] });
          return;
        }
        if (latest.inputId === origin.inputId) {
          throw new SubagentRequestError(`子任务「${subagentName(latest.contract)}」本轮已尝试恢复但未通过验收，无法在同一父轮重复恢复`, 409);
        }
        const verifications = verified.get(latest.id);
        const thread = getTaskThreadState(ctx, latest.id);
        if (thread.active || !recoverable(latest, thread.paused, verifications, thread.branched)) {
          const unsafe = verifications?.filter(({ status }) => status === "changed" || status === "unreadable").map(({ path }) => path);
          const detail = unsafe?.length
            ? `子任务「${subagentName(latest.contract)}」的文件 ${unsafe.join("、")} 已被外部修改或不可读，请先核对实际内容`
            : `子任务「${subagentName(latest.contract)}」当前无法由父 Agent 恢复`;
          throw new SubagentRequestError(detail, 409);
        }
        const upstream = task.dependencyIds ?? [];
        for (const source of upstream) visit(source);
        const dependencyIds = upstream.map((source) => entries.get(source)!.record.id);
        const prepared = this.prepare({}, ctx, { ...origin, retryOf: latest.id }, undefined,
          dependencyIds.length ? dependencyIds : undefined, { recoveryInputId: task.inputId }, verifications);
        entries.set(id, { record: prepared.record, upstream, prepared });
      };
      for (const id of ids) visit(id);
      parent.validate([...entries.values()].map(({ record }) => record), (id) => readTaskStatus(ctx, id));
      const created = [...entries.values()].flatMap(({ prepared }) => prepared ? [prepared] : []);
      const indexById = new Map(created.map((item, idx) => [item.record.id, idx]));
      const deps = created.map(({ record }) => (record.dependencyIds ?? []).flatMap((depId) => {
        const idx = indexById.get(depId);
        return idx === undefined ? [] : [idx];
      }));
      this.writeLocks.checkBatchWrites(this.running, ctx, created, deps);
      this.admit(ctx, created);
      return entries;
    });
    parent.assign([...plan.values()].map(({ record }) => record));
    const attempts = new Map<string, Assignment>();
    for (const [id, { record, prepared, upstream }] of plan) {
      const running = this.running.get(record.id);
      const current = !prepared ? { record, finished: running?.finished ?? Promise.resolve(record) }
        : upstream.length && prepared.created ? this.scheduler.queueAfter(prepared, upstream.map((source) => attempts.get(source)!), ctx, parent)
        : this.scheduler.launch(prepared, ctx, parent);
      attempts.set(id, current);
    }
    return [...attempts.values()];
  }

  private registerAssignments(inputs: unknown[], ctx: ResearchContext, origin: TaskOrigin, parent: ParentDelegation,
    schedule?: ReturnType<typeof parseDelegationPlan>, readOnly = true) {
    parent.assertOpen();
    const prepared = tx(() => {
      settleInterrupted(ctx);
      const assignments: ReturnType<WorkflowEngine["prepare"]>[] = [];
      const workflowId = randomUUID(), deadline = Date.now() + MAX_TASK_TIMEOUT_MS;
      for (const index of schedule?.order ?? inputs.map((_, index) => index)) {
        const fallbackKey = schedule?.scheduling[index].fallbackKey;
        // 备用来源必须是根节点，拓扑顺序保证此处已取得真实 ID。即使跨批复用旧来源也不会误认同名任务。
        const fallbackId = schedule && fallbackKey ? assignments[schedule.taskKeys.indexOf(fallbackKey)].record.id : undefined;
        const ids = schedule && [...schedule.dependencies[index].map((dependency) => assignments[dependency].record.id),
          ...schedule.external[index]];
        assignments[index] = this.prepare(inputs[index], ctx, origin, undefined, ids?.length ? ids : undefined,
          schedule && { key: schedule.taskKeys[index], objective: schedule.objective, dispatch: schedule.dispatch, channel: schedule.channels[index],
            ...schedule.scheduling[index], fallbackId,
            ...((schedule.dispatch || schedule.scheduling[index].feedback) && { workflowId }),
            ...(schedule.dispatch === "background" && { deadline, providerId: ctx.provider.id,
              backgroundWrites: schedule.tasks[index].role === "implementation" || !!schedule.tasks[index].writePaths?.length }) });
      }
      // 重放仅允许整对命中同一批次，禁止旧句柄与新任务半配对。
      for (const task of assignments) {
        const pair = task.record.assignment?.feedback;
        if (!pair) continue;
        const peer = assignments.find(x => x.record.assignment?.key === pair.peer);
        if (!peer || task.created !== peer.created || task.record.assignment?.workflowId !== peer.record.assignment?.workflowId) {
          throw new SubagentRequestError("联调分支必须成对登记，请使用一组新分工", 409);
        }
      }
      parent.validate(assignments.map(({ record }) => record), (id) => readTaskStatus(ctx, id));
      if (schedule?.dispatch) parent.board.validate(assignments.map(({ record }) => record));
      this.writeLocks.checkBatchWrites(this.running, ctx, assignments, schedule?.dependencies);
      this.admit(ctx, assignments, workflowId, deadline, readOnly);
      return assignments;
    });
    parent.assign(prepared.map(({ record }) => record));
    return prepared;
  }

  private prepare(input: unknown, ctx: ResearchContext, origin: TaskOrigin,
    followup?: { message: string; file?: string }, queuedDependencyIds?: string[], assignment?: TaskRecord["assignment"],
    verifiedWrites?: readonly FileWriteVerification[], restart?: TaskRecord) {
    if (!this.accepting) throw new SubagentRequestError("子任务服务正在关闭", 503);
    const prior = restart ?? (origin.retryOf ? getSubagentTask(ctx, origin.retryOf) : undefined);
    if (origin.retryOf && !prior) throw new SubagentRequestError("找不到要重试的子任务", 404);
    if (prior?.assignment?.feedback && !followup) {
      throw new SubagentRequestError("联调需要重新成对分工，不能单独重试并沿用旧测试结果", 409);
    }
    if (prior) {
      // 旧标签页可能持有已结算的祖先。在线程级检查与登记同一事务内阻止并发尝试。
      const thread = getTaskThreadState(ctx, prior.id);
      if (thread.active || (prior.status !== "completed" && !RETRYABLE_TASK_STATUSES.has(prior.status))) {
        throw new SubagentRequestError("任务还在运行，等待结束后再恢复", 409);
      }
      if (thread.paused || (followup && !prior.chatActive)) {
        throw new SubagentRequestError("子 Agent 对话已暂停，请先恢复对话", 409);
      }
    }
    const safeWriteRecovery = !followup && !!prior && RETRYABLE_TASK_STATUSES.has(prior.status) && !isFileRevision(prior) &&
      !!verifiedWrites && canSafelyRecoverWrites(verifiedWrites) &&
      (prior.writeAttempts ?? []).every((path) => verifiedWrites.some((item) => item.path === path));
    if (!followup && prior && mayHaveWritten(prior) && !safeWriteRecovery) {
      throw new SubagentRequestError("请打开文件核对实际内容，再向子 Agent 发送新的修改要求", 409);
    }
    const saved = prior?.contract;
    const savedTimeout = saved?.budget?.timeoutMs;
    // 旧契约在重试时按新下限执行。原记录和已经登记的重试任务仍可按原键读回。
    const retryContract = saved && savedTimeout !== undefined && savedTimeout < MIN_TASK_TIMEOUT_MS
      ? { ...saved, budget: { ...saved.budget, timeoutMs: MIN_TASK_TIMEOUT_MS } } : saved;
    const revisionFile = followup?.file && prior ? referencedRevisionFile(ctx.workspace, followup.file, prior) : undefined;
    const wasWriter = retryContract && (retryContract.role === "implementation" || !!retryContract.writePaths?.length || !!prior?.assignment?.readOnlyFiles);
    const readOnlyFollowup = Boolean(followup && !revisionFile && wasWriter);
    // 延续原可写目标的精确读取范围，不把文件当目录授权，也不挤占用户 paths 的数量上限。
    // 微调轮次临时把 paths 收窄为单文件，同时将原 paths/contextFiles 与可写目标保存在 assignment，供后续普通续聊还原。
    const inheritedReadOnlyFiles = wasWriter
      ? (retryContract.writePaths ?? prior?.assignment?.readOnlyFiles)
      : prior?.assignment?.readOnlyFiles;
    const readOnlyFiles = revisionFile ? undefined : (readOnlyFollowup ? inheritedReadOnlyFiles : prior?.assignment?.readOnlyFiles);
    const savedReadScope = revisionFile && wasWriter
      ? (prior?.assignment?.readScope ?? { paths: retryContract.paths, contextFiles: retryContract.contextFiles })
      : undefined;
    const followupPaths = readOnlyFollowup && prior?.assignment?.readScope
      ? prior.assignment.readScope.paths
      : revisionFile && wasWriter ? [revisionFile.shown] : retryContract?.paths;
    const followupContextFiles = !revisionFile && wasWriter
      ? (prior?.assignment?.readScope ? prior.assignment.readScope.contextFiles : retryContract.contextFiles)
      : undefined;
    const contract = parseTaskContract(followup && retryContract ? {
      task: followup.message, name: subagentName(retryContract),
      role: retryContract.role, budget: retryContract.budget,
      paths: followupPaths,
      // 普通子线程续聊与微调均收敛非执行工具：微调仅开放单文件读写/编辑，普通续聊保留只读工具。
      tools: wasWriter
        ? retryContract.tools?.filter((name) => !EXECUTION_TOOLS.has(name))
        : retryContract.tools,
      contextFiles: followupContextFiles, hosts: retryContract.hosts,
    } : retryContract ?? input);
    const routed = this.routedContext(ctx, contract.role ?? "research");
    const { role, definition, limits } = admitDelegation(contract, ctx.disabled, routed.contextWindow ?? DEFAULT_MODEL_CONTEXT_WINDOW);
    const scope = capabilityScope(contract, definition.tools, { ...ctx, revisionFile, readOnlyFollowup, readOnlyFiles, priorTools: followup ? undefined : prior?.assignment?.tools });
    if (assignment?.feedback?.side === "test" && !scope.find("run_command") && !scope.find("run_python")) {
      throw new SubagentRequestError("反馈测试分支需要可用的沙箱命令或脚本工具", 403);
    }
    if (revisionFile && (!scope.find("read_file") || !scope.find("edit_file"))) throw new SubagentRequestError("当前运行已禁用文件微调", 403);
    if (!revisionFile) {
      // 显式工具是父 Agent 对子任务的执行安排。发现与范围冲突时，在登记前返回可直接修正的具体原因。
      const missing = contract.tools?.filter((name) => !scope.find(name));
      if (missing?.length) {
        const hints: string[] = [];
        if (missing.includes("web_search") && contract.hosts !== undefined) hints.push("通用搜索需要省略 hosts。");
        if (missing.includes("run_python")) {
          hints.push("run_python 仅在 Docker 沙箱下可用，当前环境请移除 run_python 或直接省略 tools（系统会自动开放当前可用的 run_command 等工具）。");
        }
        if (missing.some((name) => WRITE_TOOLS.has(name)) && !contract.writePaths?.length) {
          hints.push("写入工具须在 research 或 implementation 角色下同时声明 writePaths。");
        }
        if (missing.some((name) => name === "list_files" || name === "glob") && !contract.paths?.length) {
          hints.push("list_files/glob 需要声明可读 paths 目录；仅创建新文件时请直接省略 tools 并使用 write_file。");
        }
        if (!hints.length) {
          hints.push("请核对工具启用状态和材料范围，或直接省略 tools 由系统自动按角色与当前沙箱开放可用工具。");
        }
        throw new SubagentRequestError(`子任务「${subagentName(contract)}」无法使用所选工具 ${missing.join("、")}。${hints.join("")}`, 403);
      }
    }
    const inherited = selectContext(contract, ctx.session, scope);
    let dependencyIds = queuedDependencyIds ?? (followup ? undefined : prior?.dependencyIds);
    // 独立重试也必须读取原来的上游结果。失败的上游不会因重试按钮而被跳过。
    const requiredFactKeys = assignment?.requiredFactKeys ?? (!followup ? prior?.assignment?.requiredFactKeys : undefined);
    const retryUpstream = queuedDependencyIds ? [] : (dependencyIds ?? []).map((id) => {
      const original = getSubagentTask(ctx, id);
      const source = original && latestTaskRetry(ctx, original);
      const issue = source ? dependencyIssue(source, requiredFactKeys) : `上游任务 ${id} 的原始结果不可用`;
      if (!source || issue) throw new SubagentRequestError(`${issue}。请先补齐上游，再恢复此任务。`, 409);
      return source;
    });
    if (retryUpstream.length) dependencyIds = retryUpstream.map((source) => source.id);
    const instructions = [ctx.projectRules, taskRequirementsPrompt(ctx.session?.messages ?? [])].filter(Boolean);
    // 指纹标识提交的契约。省略总时限的提交仍按原格式去重，实际运行使用当前预算。
    // 任务名用于显示。父模型换了简称时仍认领同一份工作。
    const { name: _name, ...fingerprintContract } = followup ? contract : saved ?? contract;
    const { unlimitedTokens: _unlimited, firstTokenTimeoutMs: _firstTokenTimeoutMs, idleTimeoutMs: _idleTimeoutMs, ...fingerprintLimits } = limits;
    fingerprintLimits.timeoutMs = fingerprintContract.budget?.timeoutMs ?? LEGACY_FINGERPRINT_TIMEOUT_MS;
    // 指纹保留旧角色默认值；预算上调不能使同一提交再次落盘。
    fingerprintLimits.steps = fingerprintContract.budget?.steps ?? ({ research: 8, review: 6, analysis: 7, implementation: 24 })[role];
    fingerprintLimits.toolCalls = fingerprintContract.budget?.toolCalls ?? (role === "implementation" ? 36 : 16);
    fingerprintLimits.tokens = fingerprintContract.budget?.tokens ?? 24_000;
    const dependencyFingerprint = dependencyIds ? [[...dependencyIds].sort()] : [];
    const hash = createHash("sha256")
      .update(JSON.stringify([fingerprintContract, fingerprintLimits, scope.identity, inherited.text, routed.provider.id, ...instructions, ...dependencyFingerprint]));
    // 相同预览可能对应不同尾文。短引用仍沿用旧指纹，长引用按编号和长度分隔。
    for (const [id, text] of inherited.excerpts) {
      if (text.length > EXCERPT_CHARS) hash.update(`${id}:${text.length}:`).update(text);
    }
    const fingerprint = hash.digest("hex");
    // 重试恢复与普通续聊/文件微调使用正交的去重键空间：避免用户续聊一次就占死 retry:<id> 锁死后续恢复。
    const key = prior
      ? (followup ? `${revisionFile ? "revision" : "followup"}:${prior.id}:${origin.runId}` : `retry:${prior.id}`)
      : origin.parentCallId
        ? `parent:${origin.inputId}:${contract.idempotencyKey ?? fingerprint}`
        : contract.idempotencyKey ? `background:${contract.idempotencyKey}` : `background:${origin.runId}`;
    const prompt = [definition.prompt, ...instructions].filter(Boolean).join("\n\n");
    const dependencies = dependencyIds && { ids: dependencyIds, queued: Boolean(queuedDependencyIds) };
    const taskAssignment = {
      // 续聊和文件微调代表新的用户指令。仅原任务的受控重试复用目标和逻辑分工。
      ...(prior && !followup && { goalId: prior.assignment?.goalId ?? prior.inputId,
        logicalTaskId: prior.assignment?.logicalTaskId ?? prior.id }),
      key: prior?.assignment?.key, objective: prior?.assignment?.objective,
      mode: revisionFile ? "revision" as const : followup ? "followup" as const : prior ? "retry" as const : undefined,
      revisionPath: revisionFile?.shown, tools: scope.identity.tools,
      readOnlyFiles: revisionFile ? inheritedReadOnlyFiles : readOnlyFiles,
      readScope: savedReadScope,
      ...assignment, requiredFactKeys,
      ...(assignment?.providerId !== undefined ? { providerId: routed.provider.id } : {}),
    };
    return {
      ...(restart ? reclaimBackground(ctx, restart, fingerprint) :
        registerTask(ctx, origin, contract, role, limits, key, fingerprint, dependencies, taskAssignment)),
      scope, inherited: withDependencyContext(inherited, retryUpstream, requiredFactKeys), prompt, prior, followup: Boolean(followup), verifiedWrites,
      provider: routed.provider, contextWindow: routed.contextWindow,
    };
  }

  /** 消息只交给指定分支，在其下一次模型请求前领取。 */
  sendMessage(owner: TaskOwner, id: string, content: string) {
    const item = this.running.get(id);
    if (item?.sessionId !== owner.sessionId || item.userId !== owner.userId || !item.send) {
      throw new SubagentRequestError("子 Agent 当前不可接收消息", 409);
    }
    return item.send(content);
  }

  cancel(owner: TaskOwner, id: string) {
    const item = this.running.get(id);
    if (item?.sessionId !== owner.sessionId || item.userId !== owner.userId) return false;
    if (!item.stop.signal.aborted) requestCancel(owner, id);
    item.stop.abort();
    return true;
  }

  isBusy(owner: TaskOwner) {
    return [...this.running.values()].some((item) => item.sessionId === owner.sessionId && item.userId === owner.userId);
  }

  pendingApproval(owner: TaskOwner, id: string) {
    const task = this.running.get(id);
    return task?.sessionId === owner.sessionId && task.userId === owner.userId ? this.pendingApprovals.get(id) : undefined;
  }

  async cancelSession(owner: TaskOwner) {
    const items = [...this.running.values()].filter((item) => item.sessionId === owner.sessionId && item.userId === owner.userId);
    for (const item of items) item.stop.abort();
    await Promise.allSettled(items.map(({ finished }) => finished));
  }

  async close(preserveBackground = false) {
    this.accepting = false;
    const items = [...this.running.values()];
    for (const item of items) item.stop.abort(preserveBackground ? new DOMException("服务正在移交后台任务", "HostShutdown") : undefined);
    await Promise.allSettled(items.map(({ finished }) => finished));
  }
}
