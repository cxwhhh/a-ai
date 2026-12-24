import { createHash, randomUUID } from "node:crypto";
import { taskRequirementsPrompt } from "../../../context-engine/src/context";
import type { ApprovalNotice } from "../../../permissions/src/approvals";
import type { StoredMessage } from "../../../protocol/src/lib/shared";
import { DEFAULT_MODEL_CONTEXT_WINDOW } from "../../../protocol/src/lib/settings";
import { tx } from "../../../storage/src/db";
import { capabilityScope } from "../../subagent-guardrails/src/capability-scope";
import { runSubagentTask } from "../../subagent-child/src/child-runner";
import { EXCERPT_CHARS, selectContext } from "../../subagent-guardrails/src/context-boundary";
import { admitDelegation, parseDelegationPlan, ParentDelegation } from "./delegation-policy";
import { ChildCapacity, type CapacityLimits } from "./capacity";
import { dependencyIssue, withDependencyContext } from "./dependency-context";
import {
  backgroundGroups, reclaimBackground, releaseBackground, completedWriteHash,
  getInterruptedWrites,
  updateQueuedPlan,
  getSubagentTask,
  getTaskThreadState,
  isFileRevision,
  latestTaskRetry,
  listRecoverableDelegations,
  registerTask,
  settleInterrupted,
  settleTask,
  startQueuedTask,
  subagentName,
  type FileWriteVerification,
  type TaskOrigin,
  type TaskOwner,
  type TaskRecord,
} from "../../subagent-recovery/src/ownership-claim";
import { emptyProgress, RETRYABLE_TASK_STATUSES, stopReason, TaskWatchdog } from "../../subagent-contract/src/progress-blockers";
import { assessResult } from "../../subagent-contract/src/result-contract";
import { EXECUTION_TOOLS, MAX_TASK_TIMEOUT_MS, MIN_TASK_TIMEOUT_MS } from "../../subagent-contract/src/role-budget";
import { readFileHash } from "../../../workspace/src/file-fingerprint";
import { abortable, mayHaveWritten, recoverable, type ChildChat, type ResearchContext, type RunningTask } from "../../subagent-recovery/src/runtime-types";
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
export class SubagentOrchestrator {
  private readonly running = new Map<string, RunningTask>();
  private readonly pendingApprovals = new Map<string, ApprovalNotice>();
  private readonly writeLocks = new WriteLockCoordinator();
  private accepting = true;
  private readonly capacity: ChildCapacity;

  constructor(limits?: Partial<CapacityLimits>) {
    this.capacity = new ChildCapacity(limits);
  }

  resizeModelCapacity(changes: Partial<Omit<CapacityLimits, "commands">>) { this.capacity.resize(changes); }

  /** 历史句柄不跨轮复用。后台任务用原始 ID 和当前会话归属重新订阅。 */
  attachBackground(ctx: ResearchContext, parent: ParentDelegation, id: string) {
    parent.board.bind(ctx);
    settleInterrupted(ctx);
    const record = getSubagentTask(ctx, id);
    if (record?.assignment?.dispatch !== "background" || (record.role === "implementation" && !record.assignment.backgroundWrites)) {
      throw new SubagentRequestError("找不到当前会话的后台任务", 404);
    }
    const live = this.running.get(id);
    if (!live && (record.status === "running" || record.status === "queued")) {
      throw new SubagentRequestError("后台执行器不可用，请核对中断记录", 409);
    }
    parent.board.attach({ record, finished: live?.finished ?? Promise.resolve(record) });
  }

  /** 后台不持有旧父轮的推流、控制器或审批回调，写入走独立子线程的审批路径。 */
  private detached(ctx: ResearchContext): ResearchContext {
    const { userId, sessionId, provider, session, workspace, disabled, registry, contextWindow, projectRules } = ctx;
    return { userId, sessionId, provider, session, workspace, disabled, registry, contextWindow, projectRules, commandApproval: "ask" };
  }

  /** Host 启动先恢复依赖图和写锁，再开放请求。每组独立事务，过期、变权和有副作用的尝试留给人工核对。 */
  async restoreBackground(resolve: (owner: TaskOwner) => Promise<ResearchContext | undefined>) {
    const resumed: string[] = [], deferred: string[] = [];
    for (const { owner, ids } of backgroundGroups()) {
      try {
        settleInterrupted(owner);
        const context = await resolve(owner);
        if (!context || context.sessionId !== owner.sessionId || context.userId !== owner.userId ||
          context.disabled.delegate_tasks || context.disabled.manage_agents) throw new Error("当前会话不能恢复后台分工");
        const ctx = this.detached(context);
        const attempts = new Map<string, ReturnType<SubagentOrchestrator["launch"]>>();
        const pending = tx(() => {
          const ordered = new Map<string, ReturnType<SubagentOrchestrator["prepare"]>>();
          const visiting = new Set<string>();
          const visit = (id: string) => {
            if (attempts.has(id) || ordered.has(id)) return;
            if (visiting.has(id)) throw new Error("后台依赖循环");
            visiting.add(id);
            const old = getSubagentTask(ctx, id);
            if (!old) throw new Error("后台分工已删除");
            if (!ids.includes(id)) {
              if (dependencyIssue(old)) throw new Error("上游尚未验收");
              attempts.set(id, { record: old, finished: Promise.resolve(old) });
              return;
            }
            const plan = old.assignment;
            if (old.status !== "interrupted" || plan?.dispatch !== "background" || !plan.deadline ||
              plan.providerId !== ctx.provider.id || (old.role === "implementation" && !plan.backgroundWrites) ||
              old.writeAttempts?.length || old.messages?.some((m) => m.toolCalls?.some((c) => EXECUTION_TOOLS.has(c.name)))) {
              throw new Error("后台任务需要先核对执行记录");
            }
            for (const source of old.dependencyIds ?? []) visit(source);
            ordered.set(id, this.prepare({}, ctx, old, undefined, old.dependencyIds, plan, undefined, old));
          };
          ids.forEach(visit);
          const keys = [...ordered.keys()];
          const deps = [...ordered.values()].map(({ record }) => (record.dependencyIds ?? []).map((id) => keys.indexOf(id)).filter((i) => i >= 0));
          return this.writeLocks.checkBatchWrites(this.running, ctx, [...ordered.values()], deps);
        });
        const group = new ParentDelegation(Math.max(1, Math.min(...pending.map((p) => p.record.assignment!.deadline!)) - Date.now()));
        for (const task of pending) {
          const dependencies = (task.record.dependencyIds ?? []).map((id) => attempts.get(id)!);
          attempts.set(task.record.id, dependencies.length ? this.queueAfter(task, dependencies, ctx, group) : this.launch(task, ctx, group));
          resumed.push(task.record.id);
        }
        void Promise.allSettled([...attempts.values()].map((a) => a.finished)).then(() => group.close());
      } catch { deferred.push(...ids); }
    }
    return { resumed, deferred };
  }

  start(input: unknown, ctx: ResearchContext, origin: TaskOrigin, parent?: ParentDelegation, verifiedWrites?: readonly FileWriteVerification[]) {
    if (!parent) {
      settleInterrupted(ctx);
      return this.launch(tx(() => this.writeLocks.checkBatchWrites(this.running, ctx, [this.prepare(input, ctx, origin, undefined, undefined, undefined, verifiedWrites)])[0]), ctx);
    }
    const [prepared] = this.registerAssignments([input], ctx, origin, parent);
    return this.launch(prepared, ctx, parent);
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
    return this.launch(tx(() => this.writeLocks.checkBatchWrites(this.running, ctx, [this.prepare({}, ctx, origin, { message, file })])[0]), ctx);
  }

  startPlan(input: Record<string, unknown>, ctx: ResearchContext, origin: TaskOrigin, parent: ParentDelegation) {
    if (ctx.disabled.delegate_tasks) throw new SubagentRequestError("当前运行已禁用任务分工", 403);
    const plan = parseDelegationPlan(input);
    parent.board.bind(ctx);
    if (plan.dispatch && ctx.disabled.manage_agents) throw new SubagentRequestError("异步任务管理已禁用", 403);
    if (ctx.disabled.agent_signal && plan.channels.some(Boolean)) throw new SubagentRequestError("分支通信已禁用", 403);
    const background = plan.dispatch === "background";
    const group = background ? new ParentDelegation() : parent;
    const execution = background ? this.detached(ctx) : ctx;
    const external = plan.external.map((ids) => ids.map((id) => parent.board.upstream(id)));
    // 所有分工登记同成同败。契约、权限或幂等键冲突时，不会先跑起前几个任务。
    const prepared = this.registerAssignments(plan.tasks, ctx, origin, parent, plan);
    const assignments: ReturnType<SubagentOrchestrator["launch"]>[] = [];
    for (const index of plan.order) {
      const task = prepared[index];
      const upstream = [...plan.dependencies[index].map((dependency) => assignments[dependency]), ...external[index]];
      assignments[index] = upstream.length && task.created
        ? this.queueAfter(task, upstream, execution, group)
        : this.launch(task, execution, group);
      if (plan.dispatch) {
        const scope = plan.channels[index] ? createHash("sha256").update(JSON.stringify([task.scope.identity, task.inherited.text,
          [...task.inherited.excerpts], task.record.dependencyIds])).digest("hex") : "";
        parent.board.attach(assignments[index], scope);
      }
    }
    if (background) parent.ownBackground(group, assignments.map((item) => item.finished));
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
        record.assignment?.channel || record.assignment?.stage || record.assignment?.fallbackKey) {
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
      const entries = new Map<string, { record: TaskRecord; prepared?: ReturnType<SubagentOrchestrator["prepare"]>; upstream: string[] }>();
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
      parent.validate([...entries.values()].map(({ record }) => record));
      const created = [...entries.values()].flatMap(({ prepared }) => prepared ? [prepared] : []);
      const indexById = new Map(created.map((item, idx) => [item.record.id, idx]));
      const deps = created.map(({ record }) => (record.dependencyIds ?? []).flatMap((depId) => {
        const idx = indexById.get(depId);
        return idx === undefined ? [] : [idx];
      }));
      this.writeLocks.checkBatchWrites(this.running, ctx, created, deps);
      return entries;
    });
    parent.assign([...plan.values()].map(({ record }) => record));
    const attempts = new Map<string, ReturnType<SubagentOrchestrator["launch"]>>();
    for (const [id, { record, prepared, upstream }] of plan) {
      const running = this.running.get(record.id);
      const current = !prepared ? { record, finished: running?.finished ?? Promise.resolve(record) }
        : upstream.length && prepared.created ? this.queueAfter(prepared, upstream.map((source) => attempts.get(source)!), ctx, parent)
        : this.launch(prepared, ctx, parent);
      attempts.set(id, current);
    }
    return [...attempts.values()];
  }

  private registerAssignments(inputs: unknown[], ctx: ResearchContext, origin: TaskOrigin, parent: ParentDelegation,
    schedule?: ReturnType<typeof parseDelegationPlan>) {
    parent.assertOpen();
    const prepared = tx(() => {
      settleInterrupted(ctx);
      const assignments: ReturnType<SubagentOrchestrator["prepare"]>[] = [];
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
            ...(schedule.dispatch && { workflowId }),
            ...(schedule.dispatch === "background" && { deadline, providerId: ctx.provider.id,
              backgroundWrites: schedule.tasks[index].role === "implementation" }) });
      }
      parent.validate(assignments.map(({ record }) => record));
      if (schedule?.dispatch) parent.board.validate(assignments.map(({ record }) => record));
      return this.writeLocks.checkBatchWrites(this.running, ctx, assignments, schedule?.dependencies);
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
      !!verifiedWrites && canSafelyRecoverWrites(verifiedWrites);
    if (!followup && prior && mayHaveWritten(prior) && !safeWriteRecovery) {
      throw new SubagentRequestError("请打开文件核对实际内容，再向子 Agent 发送新的修改要求", 409);
    }
    const saved = prior?.contract;
    const savedTimeout = saved?.budget?.timeoutMs;
    // 旧契约在重试时按新下限执行。原记录和已经登记的重试任务仍可按原键读回。
    const retryContract = saved && savedTimeout !== undefined && savedTimeout < MIN_TASK_TIMEOUT_MS
      ? { ...saved, budget: { ...saved.budget, timeoutMs: MIN_TASK_TIMEOUT_MS } } : saved;
    const revisionFile = followup?.file && prior ? referencedRevisionFile(ctx.workspace, followup.file, prior) : undefined;
    const readOnlyFollowup = Boolean(followup && !revisionFile && retryContract?.role === "implementation");
    // 延续原可写目标的精确读取范围，不把文件当目录授权，也不挤占用户 paths 的数量上限。
    // 微调轮次临时把 paths 收窄为单文件，同时将原 paths/contextFiles 与可写目标保存在 assignment，供后续普通续聊还原。
    const inheritedReadOnlyFiles = retryContract?.role === "implementation"
      ? (retryContract.writePaths ?? prior?.assignment?.readOnlyFiles)
      : prior?.assignment?.readOnlyFiles;
    const readOnlyFiles = revisionFile ? undefined : (readOnlyFollowup ? inheritedReadOnlyFiles : prior?.assignment?.readOnlyFiles);
    const savedReadScope = revisionFile && retryContract?.role === "implementation"
      ? (prior?.assignment?.readScope ?? { paths: retryContract.paths, contextFiles: retryContract.contextFiles })
      : undefined;
    const followupPaths = readOnlyFollowup && prior?.assignment?.readScope
      ? prior.assignment.readScope.paths
      : revisionFile && retryContract?.role === "implementation" ? [revisionFile.shown] : retryContract?.paths;
    const followupContextFiles = !revisionFile && retryContract?.role === "implementation"
      ? (prior?.assignment?.readScope ? prior.assignment.readScope.contextFiles : retryContract.contextFiles)
      : undefined;
    const contract = parseTaskContract(followup && retryContract ? {
      task: followup.message, name: subagentName(retryContract),
      role: retryContract.role, budget: retryContract.budget,
      paths: followupPaths,
      // 普通子线程续聊与微调均收敛非执行工具：微调仅开放单文件读写/编辑，普通续聊保留只读工具。
      tools: retryContract.role === "implementation"
        ? retryContract.tools?.filter((name) => !EXECUTION_TOOLS.has(name))
        : retryContract.tools,
      contextFiles: followupContextFiles, hosts: retryContract.hosts,
    } : retryContract ?? input);
    const { role, definition, limits } = admitDelegation(contract, ctx.disabled, ctx.contextWindow ?? DEFAULT_MODEL_CONTEXT_WINDOW);
    const scope = capabilityScope(contract, definition.tools, { ...ctx, revisionFile, readOnlyFollowup, readOnlyFiles, priorTools: followup ? undefined : prior?.assignment?.tools });
    if (revisionFile && (!scope.find("read_file") || !scope.find("edit_file"))) throw new SubagentRequestError("当前运行已禁用文件微调", 403);
    if (!revisionFile) {
      // 显式工具是父 Agent 对子任务的执行安排。发现与范围冲突时，在登记前返回可修正的错误。
      const missing = contract.tools?.filter((name) => !scope.find(name));
      if (missing?.length) {
        const hint = missing.includes("web_search") && contract.hosts !== undefined ? "通用搜索需要省略 hosts。" : "请核对工具启用状态和材料范围。";
        throw new SubagentRequestError(`子任务「${subagentName(contract)}」无法使用所选工具 ${missing.join("、")}。${hint}`, 403);
      }
    }
    const inherited = selectContext(contract, ctx.session, scope);
    const dependencyIds = queuedDependencyIds ?? (followup ? undefined : prior?.dependencyIds);
    // 独立重试也必须读取原来的上游结果。失败的上游不会因重试按钮而被跳过。
    const retryUpstream = queuedDependencyIds ? [] : (dependencyIds ?? []).map((id) => {
      const original = getSubagentTask(ctx, id);
      const source = original && latestTaskRetry(ctx, original);
      const issue = source ? dependencyIssue(source) : `上游任务 ${id} 的原始结果不可用`;
      if (!source || issue) throw new SubagentRequestError(`${issue}。请先补齐上游，再恢复此任务。`, 409);
      return source;
    });
    const instructions = [ctx.projectRules, taskRequirementsPrompt(ctx.session?.messages ?? [])].filter(Boolean);
    // 指纹标识提交的契约。省略总时限的提交仍按原格式去重，实际运行使用当前预算。
    // 任务名用于显示。父模型换了简称时仍认领同一份工作。
    const { name: _name, ...fingerprintContract } = followup ? contract : saved ?? contract;
    const { idleTimeoutMs: _idleTimeoutMs, ...fingerprintLimits } = limits;
    fingerprintLimits.timeoutMs = fingerprintContract.budget?.timeoutMs ?? LEGACY_FINGERPRINT_TIMEOUT_MS;
    fingerprintLimits.tokens = fingerprintContract.budget?.tokens ?? 24_000;
    const dependencyFingerprint = dependencyIds ? [[...dependencyIds].sort()] : [];
    const hash = createHash("sha256")
      .update(JSON.stringify([fingerprintContract, fingerprintLimits, scope.identity, inherited.text, ctx.provider.id, ...instructions, ...dependencyFingerprint]));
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
      key: prior?.assignment?.key, objective: prior?.assignment?.objective,
      mode: revisionFile ? "revision" as const : followup ? "followup" as const : prior ? "retry" as const : undefined,
      revisionPath: revisionFile?.shown, tools: scope.identity.tools,
      readOnlyFiles: revisionFile ? inheritedReadOnlyFiles : readOnlyFiles,
      readScope: savedReadScope,
      ...assignment,
    };
    return {
      ...(restart ? reclaimBackground(ctx, restart, fingerprint) :
        registerTask(ctx, origin, contract, role, limits, key, fingerprint, dependencies, taskAssignment)),
      scope, inherited: withDependencyContext(inherited, retryUpstream), prompt, prior, followup: Boolean(followup), verifiedWrites,
    };
  }

  private queueAfter(prepared: ReturnType<SubagentOrchestrator["prepare"]>,
    upstream: ReturnType<SubagentOrchestrator["launch"]>[], ctx: ResearchContext, parent: ParentDelegation) {
    const { record } = prepared;
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, parent.signal, ...(ctx.signal ? [ctx.signal] : [])]);
    const ready = (sources: typeof upstream) => Promise.all(sources.map((source) => source.finished.then((settled) => {
      const issue = dependencyIssue(settled);
      if (issue) throw new Error(issue);
      return settled;
    }, () => { throw new Error(`上游「${source.record.contract.name ?? source.record.contract.task}」无法保存终态`); })));

    let revision = new AbortController();
    const run = async (): Promise<TaskRecord> => {
      let sources: TaskRecord[] = [];
      let input = prepared.inherited;
      let execution = ctx;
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
              updateQueuedPlan(ctx, record, [backup.record.id]);
              upstream = [backup];
              parent.board.changed(record.id);
            }
          }
        }
        signal.throwIfAborted();
      } catch (error) {
        const { status, blocker } = signal.aborted ? stopReason(signal, false) : {
          status: "blocked" as const, blocker: { code: "dependency" as const, detail: (error as Error).message },
        };
        const progress = emptyProgress();
        progress.blockers.push(blocker);
        const checks = assessResult("", record.contract.acceptance ?? [], [], record.contract.factKeys);
        settleTask(ctx, record.id, { ...checks, status, progress, summary: blocker.detail, evidence: [],
          unresolved: [blocker.detail, ...checks.unresolved] });
        const settled = getSubagentTask(ctx, record.id);
        if (!settled) throw new Error("无法读取等待中的子任务结果");
        return settled;
      }
      // 这一步与启动模型同在一个同步段。只有领取成功的任务会开启执行计时。
      const active = startQueuedTask(ctx, record.id);
      if (!active) throw new Error("无法领取等待中的子任务");
      record.status = active.status;
      record.updatedAt = active.updatedAt;
      if (parent.board.has(record.id)) parent.board.changed(record.id);
      return this.launch({ ...prepared, record: active, inherited: withDependencyContext(input, sources) }, execution, parent).finished;
    };
    const finished = run().finally(() => {
      if (this.running.get(record.id)?.finished === finished) this.running.delete(record.id);
    });
    this.running.set(record.id, { sessionId: ctx.sessionId, userId: ctx.userId, name: subagentName(record.contract), stop, finished,
      writePaths: prepared.scope.writablePaths,
      replan: (ids, replacement) => {
        signal.throwIfAborted();
        const next = ids.map((id) => parent.board.upstream(id));
        updateQueuedPlan(ctx, record, ids, replacement);
        upstream = next;
        revision.abort();
        revision = new AbortController();
      },
    });
    parent.track(finished);
    return { record, finished };
  }

  private launch(prepared: ReturnType<SubagentOrchestrator["prepare"]>, ctx: ResearchContext, parent?: ParentDelegation) {
    const { record, created, scope, inherited, prompt, prior, followup, verifiedWrites } = prepared;
    const existing = this.running.get(record.id);
    if (!created) return { record, finished: existing?.finished ?? Promise.resolve(record) };

    const stop = new AbortController();
    const timeout = setTimeout(() => stop.abort(new DOMException("子任务达到时间上限", "TimeoutError")), record.limits.timeoutMs);
    timeout.unref();
    const watchdog = new TaskWatchdog(record.limits.idleTimeoutMs, stop);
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
    const limited = this.capacity.bind(ctx, signal, watchdog, record.assignment?.priority);
    if (record.assignment?.dispatch === "async" && !record.assignment.stage && parent && !ctx.disabled.agent_signal) {
      limited.collaboration = parent.board.endpoint(record);
    }
    const finished = runSubagentTask({
      record, ctx: limited, scope, inherited, rolePrompt: prompt, signal, watchdog,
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
    const stopped = preserveBackground ? [...this.running].filter(([, item]) => !item.stop.signal.aborted) : [];
    for (const item of items) item.stop.abort();
    await Promise.allSettled(items.map(({ finished }) => finished));
    for (const [id] of stopped) releaseBackground(id);
  }
}
