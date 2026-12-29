import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { taskRequirementsPrompt } from "../../../context-engine/src/context";
import { resolvePath } from "../../../workspace/src/access";
import type { ApprovalNotice } from "../../../permissions/src/approvals";
import { PlanCompiler } from "./plan-compiler";
import { TaskScheduler, type Assignment } from "./task-scheduler";
import { enroll, inspectWorkflowTask, pruneWorkflowHistory, reconcileWriteReview, requestCancel } from "../../subagent-recovery/src/workflow-store";
import { DEFAULT_MODEL_CONTEXT_WINDOW, type CommandApprovalMode, type SubagentModelTier } from "../../../protocol/src/lib/settings";
import { activeSkills, skillsPrompt } from "../../../skills/src/skills";
import { tx } from "../../../storage/src/db";
import { capabilityScope } from "../../subagent-guardrails/src/capability-scope";
import { EXCERPT_CHARS, selectContext } from "../../subagent-guardrails/src/context-boundary";
import { admitDelegation, parseDelegationPlan, ParentDelegation } from "./delegation-policy";
import { ChildCapacity, type CapacityLimits } from "./capacity";
import { dependencyIssue, withDependencyContext } from "./dependency-context";
import {
  getInterruptedWrites,
  getSubagentTask,
  getTaskThreadState,
  isFileRevision,
  latestTaskRetry,
  listRecoverableDelegations,
  pendingWriteReviews,
  registerTask,
  checkGoalBudget,
  settleInterrupted,
  subagentName,
  type FileWriteVerification,
  type TaskOrigin,
  type TaskOwner,
  type TaskRecord,
} from "../../subagent-recovery/src/ownership-claim";
import { RETRYABLE_TASK_STATUSES } from "../../subagent-contract/src/progress-blockers";
import { EXECUTION_TOOLS, MAX_TASK_TIMEOUT_MS, MIN_TASK_TIMEOUT_MS } from "../../subagent-contract/src/role-budget";
import { mayHaveWritten, recoverable, type ResearchContext, type RunningTask } from "../../subagent-recovery/src/runtime-types";
import { referencedRevisionFile } from "../../subagent-child/src/scoped-tool-executor";
import { splitAttachments } from "../../../protocol/src/lib/attachments";
import { parseTaskContract, SubagentRequestError, taskReadScope, taskWriteScope, type SubagentModelOverride, type SubagentTaskTier } from "../../subagent-contract/src/task-contract";
import { WriteLockCoordinator } from "./write-lock";
import { canSafelyRecoverWrites, verifyTaskWrites } from "../../subagent-recovery/src/write-verification";

/**
 * V2 子任务生命周期编排器：
 * - 单任务、批内 DAG 分工与受控中断恢复的事务性登记与调度；
 * - 双向动态文件写锁（WriteLockCoordinator），无需派发前预猜全部文件名；
 * - 按算力档位（default/fast/strong/maintenance）或显式 modelOverride 路由模型与思考强度。
 */
export class WorkflowEngine {
  private readonly running = new Map<string, RunningTask>();
  private readonly pendingApprovals = new Map<string, ApprovalNotice>();
  private readonly writeLocks = new WriteLockCoordinator(pendingWriteReviews);
  private accepting = true;
  private readonly capacity: ChildCapacity;
  private readonly scheduler: TaskScheduler;

  constructor(limits?: Partial<CapacityLimits>, private readonly mode = process.env.A_SUBAGENT_ENGINE ?? "workflow") {
    if (!["workflow", "readonly", "shadow", "legacy"].includes(mode)) throw new Error("无效的子任务引擎配置");
    this.capacity = new ChildCapacity(limits);
    this.scheduler = new TaskScheduler(
      this.running,
      this.pendingApprovals,
      this.capacity,
      (taskId, taskName, owner, filePath, includeDescendants) =>
        this.writeLocks.acquireChildWrite(this.running, owner, taskId, taskName, filePath, includeDescendants),
      this,
    );
  }

  resizeModelCapacity(changes: Partial<Omit<CapacityLimits, "commands">>) { this.capacity.resize(changes); }

  pruneHistory(options?: Parameters<typeof pruneWorkflowHistory>[0]) {
    return pruneWorkflowHistory(options);
  }

  /** V2 已下线跨轮后台守护模式，保留空实现以兼容服务端启动钩子。 */
  async restoreBackground(_resolve: (owner: TaskOwner) => Promise<ResearchContext | undefined>) {
    return { resumed: [] as string[], deferred: [] as string[] };
  }

  /** 按显式覆盖（控制台 1:1 模型选择器）或算力档位（default/fast/strong）解析子 Agent 模型与思考强度。 */
  private routedContext(ctx: ResearchContext, tier: SubagentTaskTier = "default", override?: SubagentModelOverride): ResearchContext {
    if (override?.model) {
      const explicit = ctx.resolveExplicitModel?.(override);
      if (explicit) return { ...ctx, provider: explicit.provider, contextWindow: explicit.contextWindow ?? ctx.contextWindow };
    }
    const routed = ctx.resolveProvider?.(tier as SubagentModelTier);
    if (!routed) return ctx;
    return { ...ctx, provider: routed.provider, contextWindow: routed.contextWindow ?? ctx.contextWindow };
  }

  reconcileWriteReview(owner: TaskOwner, id: string) {
    settleInterrupted(owner);
    const active = this.running.get(id);
    if (active && active.sessionId === owner.sessionId && active.userId === owner.userId) {
      throw new SubagentRequestError("子任务仍在运行，请先停止再解除锁定", 409);
    }
    reconcileWriteReview(owner, id);
    return getSubagentTask(owner, id);
  }

  private admit(ctx: ResearchContext, assignments: { created: boolean; record: TaskRecord }[],
    workflowId: string = randomUUID(), deadline = Date.now() + MAX_TASK_TIMEOUT_MS, readOnly = true) {
    checkGoalBudget(ctx, assignments.flatMap(({ created, record }) => (created ? [record] : [])));
    if (this.mode !== "workflow" && !(this.mode === "readonly" && readOnly)) return;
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
      return this.single(ctx, () => this.prepare(input, ctx, origin, undefined, undefined, undefined, verifiedWrites, true));
    }
    const [prepared] = this.registerAssignments([input], ctx, origin, parent);
    return this.scheduler.launch(prepared, ctx, parent);
  }

  activeWriteOwner(owner: TaskOwner, filePath: string, includeDescendants = false) {
    return this.writeLocks.activeWriteOwner(this.running, owner, filePath, includeDescendants);
  }

  trackParentWrite(owner: TaskOwner, filePath: string, includeDescendants = false) {
    return this.writeLocks.trackParentWrite(this.running, owner, filePath, includeDescendants);
  }

  continueTask(
    message: string,
    file: string | undefined,
    ctx: ResearchContext,
    origin: TaskOrigin & { retryOf: string },
    modelOverride?: SubagentModelOverride | null,
    commandApproval?: CommandApprovalMode | null,
  ) {
    settleInterrupted(ctx);
    return this.single(ctx, () => this.prepare({}, ctx, origin, { message, file, modelOverride, commandApproval }, undefined, undefined, undefined, true));
  }

  startPlan(input: Record<string, unknown>, ctx: ResearchContext, origin: TaskOrigin, parent: ParentDelegation) {
    parent.board.bind(ctx);
    const defaultAccess = ctx.parentScope?.access === "readonly"
      ? "readonly" as const
      : (ctx.projectWorker ? "workspace" as const : "readonly" as const);
    const { plan, external, readOnly } = PlanCompiler.compile(input, ctx.disabled, (id) => parent.board.upstream(id), { defaultAccess });
    const prepared = this.registerAssignments(plan.tasks, ctx, origin, parent, plan, readOnly);
    const assignments: Assignment[] = [];
    for (const index of plan.order) {
      const task = prepared[index];
      const upstream = [...plan.dependencies[index].map((dependency) => assignments[dependency]), ...external[index]];
      assignments[index] = upstream.length && task.created
        ? this.scheduler.queueAfter(task, upstream, ctx, parent)
        : this.scheduler.launch(task, ctx, parent);
      if (plan.dispatch) parent.board.attach(assignments[index]);
    }
    return { plan, assignments };
  }

  /** 在一个事务里重建所选中断任务的依赖顺序；含写入记录的分支须先通过磁盘核验。 */
  async recoverTasks(ids: string[], ctx: ResearchContext, origin: TaskOrigin, parent: ParentDelegation, inputId: string) {
    parent.assertOpen();
    const available = new Map(listRecoverableDelegations(ctx, inputId).map((entry) => [entry.task.id, entry]));
    const verified = new Map<string, FileWriteVerification[]>();
    for (const entry of available.values()) {
      const { latest } = entry;
      if (latest.writeAttempts?.length && !isFileRevision(latest) && RETRYABLE_TASK_STATUSES.has(latest.status)) {
        verified.set(latest.id, await verifyTaskWrites(ctx.workspace, latest, getInterruptedWrites(ctx, latest.id), ctx.signal));
      }
    }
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
          throw new SubagentRequestError(`子任务「${subagentName(latest.contract)}」本轮已尝试恢复但未完成，无法在同一父轮重复恢复`, 409);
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
      const created = [...entries.values()].flatMap(({ prepared }) => (prepared ? [prepared] : []));
      const indexById = new Map(created.map((item, idx) => [item.record.id, idx]));
      const deps = created.map(({ record }) => (record.dependencyIds ?? []).flatMap((depId) => {
        const idx = indexById.get(depId);
        return idx === undefined ? [] : [idx];
      }));
      this.writeLocks.checkBatchWrites(this.running, ctx, created, deps);
      this.admit(ctx, created);
      return entries;
    });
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

  private registerAssignments(
    inputs: unknown[],
    ctx: ResearchContext,
    origin: TaskOrigin,
    parent: ParentDelegation,
    schedule?: ReturnType<typeof parseDelegationPlan>,
    readOnly = true,
  ) {
    parent.assertOpen();
    return tx(() => {
      settleInterrupted(ctx);
      const assignments: ReturnType<WorkflowEngine["prepare"]>[] = [];
      const workflowId = randomUUID();
      const deadline = Date.now() + MAX_TASK_TIMEOUT_MS;
      for (const index of schedule?.order ?? inputs.map((_, idx) => idx)) {
        const ids = schedule
          ? [...schedule.dependencies[index].map((dependency) => assignments[dependency].record.id), ...schedule.external[index]]
          : undefined;
        assignments[index] = this.prepare(
          inputs[index], ctx, origin, undefined, ids?.length ? ids : undefined,
          schedule && {
            key: schedule.taskKeys[index],
            objective: schedule.objective,
            dispatch: schedule.dispatch,
            ...(schedule.dispatch ? { workflowId } : {}),
          },
        );
      }
      this.writeLocks.checkBatchWrites(this.running, ctx, assignments, schedule?.dependencies, ctx.parentTaskId);
      this.admit(ctx, assignments, workflowId, deadline, readOnly);
      return assignments;
    });
  }

  private prepare(
    input: unknown,
    ctx: ResearchContext,
    origin: TaskOrigin,
    followup?: { message: string; file?: string; modelOverride?: SubagentModelOverride | null; commandApproval?: CommandApprovalMode | null },
    queuedDependencyIds?: string[],
    assignment?: TaskRecord["assignment"],
    verifiedWrites?: readonly FileWriteVerification[],
    allowCommandApproval = false,
  ) {
    if (!this.accepting) throw new SubagentRequestError("子任务服务正在关闭", 503);
    const prior = origin.retryOf ? getSubagentTask(ctx, origin.retryOf) : undefined;
    if (origin.retryOf && !prior) throw new SubagentRequestError("找不到要重试的子任务", 404);
    if (prior) {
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

    const isProjectWorker = Boolean(ctx.projectWorker);
    const depth = ctx.depth ?? 0;
    const saved = prior?.contract;
    const savedTimeout = saved?.budget?.timeoutMs;
    const retryContract = saved && savedTimeout !== undefined && savedTimeout < MIN_TASK_TIMEOUT_MS
      ? { ...saved, budget: { ...saved.budget, timeoutMs: MIN_TASK_TIMEOUT_MS } } : saved;
    const revisionFile = followup?.file && prior ? referencedRevisionFile(ctx.workspace, followup.file, prior) : undefined;
    const wasWriter = Boolean(retryContract && (retryContract.access === "workspace" || retryContract.role === "implementation" || taskWriteScope(retryContract)?.length || prior?.assignment?.readOnlyFiles));
    // 项目独立线程续聊保持完整可写权限；非项目普通子 Agent 续聊仍收敛为只读。
    const projectWritableFollowup = Boolean(isProjectWorker && followup && !revisionFile && wasWriter);
    const readOnlyFollowup = Boolean(followup && !revisionFile && wasWriter && !projectWritableFollowup);
    const inheritedReadOnlyFiles = wasWriter
      ? (taskWriteScope(retryContract!) ?? prior?.assignment?.readOnlyFiles)
      : prior?.assignment?.readOnlyFiles;
    const readOnlyFiles = revisionFile || projectWritableFollowup ? undefined : (readOnlyFollowup ? inheritedReadOnlyFiles : prior?.assignment?.readOnlyFiles);
    const savedReadScope = revisionFile && wasWriter
      ? (prior?.assignment?.readScope ?? { paths: taskReadScope(retryContract!), contextFiles: retryContract!.contextFiles })
      : undefined;
    const baseFollowupPaths = readOnlyFollowup && prior?.assignment?.readScope
      ? prior.assignment.readScope.paths
      : revisionFile && wasWriter ? [revisionFile.shown] : taskReadScope(retryContract ?? { task: "" });
    // 用户在续聊里新上传的图片/附件必须放通读取权限，否则限定范围的子 Agent 无法读取新附件。
    const attachedFiles = followup ? splitAttachments(followup.message).files : [];
    const followupPaths = baseFollowupPaths?.length && attachedFiles.length
      ? [...new Set([...baseFollowupPaths, ...attachedFiles])]
      : baseFollowupPaths;
    const followupContextFiles = !revisionFile && wasWriter
      ? (prior?.assignment?.readScope ? prior.assignment.readScope.contextFiles : retryContract!.contextFiles)
      : undefined;

    const followupAccess = projectWritableFollowup
      ? "workspace"
      : (isProjectWorker && !revisionFile && retryContract ? (retryContract.access ?? "workspace") : "readonly");
    const followupWriteScope = projectWritableFollowup && retryContract ? taskWriteScope(retryContract) : undefined;
    const defaultAccess = ctx.parentScope?.access === "readonly"
      ? "readonly" as const
      : (isProjectWorker ? "workspace" as const : "readonly" as const);
    let contract = parseTaskContract(followup && retryContract ? {
      task: followup.message,
      name: subagentName(retryContract),
      access: followupAccess,
      modelTier: retryContract.modelTier,
      modelOverride: followup.modelOverride === undefined ? retryContract.modelOverride : (followup.modelOverride ?? undefined),
      commandApproval: followup.commandApproval === undefined ? retryContract.commandApproval : (followup.commandApproval ?? undefined),
      budget: retryContract.budget,
      readScope: followupPaths,
      ...(followupWriteScope?.length ? { writeScope: followupWriteScope } : {}),
      tools: projectWritableFollowup
        ? retryContract.tools
        : wasWriter
          ? retryContract.tools?.filter((name) => !EXECUTION_TOOLS.has(name))
          : retryContract.tools,
      contextFiles: followupContextFiles,
      hosts: retryContract.hosts,
    } : retryContract ?? input, { defaultAccess, allowCommandApproval });

    // 二级派生权限严格收窄：只能维持或收窄直系父任务边界，绝不可越权放大读写范围或外网主机。
    if (ctx.parentScope) {
      const parentScope = ctx.parentScope;
      const isWithinAny = (targetFull: string, roots: readonly string[]) => roots.some((root) => {
        const rel = path.relative(root, targetFull);
        return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
      });
      const childWrites = taskWriteScope(contract);
      const childReads = taskReadScope(contract);
      const childAccess = contract.access ?? defaultAccess;
      if (parentScope.access === "readonly" && (childAccess === "workspace" || childWrites?.length)) {
        throw new SubagentRequestError("readonly 父任务无权派生具备写入权限的二级子任务", 403);
      }
      const nextPatch: Partial<typeof contract> = {};
      const parentWriteRoots = (parentScope.writeScope ?? []).map((p) => resolvePath(ctx.workspace, p, "write").full);
      if (parentWriteRoots.length > 0 && childAccess === "workspace") {
        if (!childWrites?.length) {
          nextPatch.writeScope = [...parentScope.writeScope!];
        } else {
          for (const target of childWrites) {
            const resolved = resolvePath(ctx.workspace, target, "write");
            if (!resolved.inWorkspace || !isWithinAny(resolved.full, parentWriteRoots)) {
              throw new SubagentRequestError(`二级子任务写入范围 ${target} 超出父任务 writeScope（${parentScope.writeScope!.join("、")}）`, 403);
            }
          }
        }
      }
      if (parentScope.readScope?.length) {
        const parentReadRoots = [
          ...parentScope.readScope.map((p) => resolvePath(ctx.workspace, p, "read").full),
          ...parentWriteRoots,
        ];
        if (!childReads?.length) {
          nextPatch.readScope = [...parentScope.readScope];
        } else {
          for (const target of childReads) {
            const resolved = resolvePath(ctx.workspace, target, "read");
            if (!isWithinAny(resolved.full, parentReadRoots)) {
              throw new SubagentRequestError(`二级子任务读取范围 ${target} 超出父任务 readScope`, 403);
            }
          }
        }
      }
      if (parentScope.hosts !== undefined) {
        const allowedHosts = new Set(parentScope.hosts.map((h) => h.toLowerCase()));
        if (contract.hosts === undefined) {
          nextPatch.hosts = [...parentScope.hosts];
        } else {
          for (const host of contract.hosts) {
            if (!allowedHosts.has(host.toLowerCase())) {
              throw new SubagentRequestError(`二级子任务外网主机 ${host} 超出父任务 hosts 限制`, 403);
            }
          }
        }
      }
      if (Object.keys(nextPatch).length) {
        contract = { ...contract, ...nextPatch };
      }
    }

    const routed = this.routedContext(ctx, contract.modelTier ?? "default", contract.modelOverride);
    const { access, limits } = admitDelegation(contract, ctx.disabled, routed.contextWindow ?? DEFAULT_MODEL_CONTEXT_WINDOW, depth, isProjectWorker ? 1 : 0);
    const scope = capabilityScope(contract, {
      ...ctx,
      revisionFile,
      readOnlyFollowup,
      readOnlyFiles,
      canEmitArtifact: Boolean(ctx.emitArtifact),
      projectWorker: isProjectWorker,
      canDelegate: isProjectWorker && depth === 0 && !followup && !revisionFile && !ctx.disabled.delegate_tasks,
    });
    if (revisionFile && (!scope.find("read_file") || !scope.find("edit_file"))) {
      throw new SubagentRequestError("当前运行已禁用文件微调", 403);
    }
    if (!revisionFile) {
      const missing = contract.tools?.filter((name) => !scope.find(name));
      if (missing?.length) {
        const hint = access === "readonly"
          ? "当前为 readonly 模式；如需写文件、跑命令或交付网页，请改用 access=\"workspace\"（或省略 tools）。"
          : "请核对工具是否已启用，或直接省略 tools 由系统自动继承当前沙箱下全部可用工具。";
        throw new SubagentRequestError(`子任务「${subagentName(contract)}」请求的以下工具不可用：${missing.join("、")}。${hint}`, 403);
      }
    }

    const inherited = selectContext(contract, ctx.session, scope);
    let dependencyIds = queuedDependencyIds ?? (followup ? undefined : prior?.dependencyIds);
    const retryUpstream = queuedDependencyIds ? [] : (dependencyIds ?? []).map((id) => {
      const original = getSubagentTask(ctx, id);
      const source = original && latestTaskRetry(ctx, original);
      const issue = source ? dependencyIssue(source) : `上游任务 ${id} 的原始结果不可用`;
      if (!source || issue) throw new SubagentRequestError(`${issue}。请先补齐上游，再恢复此任务。`, 409);
      return source;
    });
    if (retryUpstream.length) dependencyIds = retryUpstream.map((source) => source.id);

    const skillCatalog = scope.find("load_skill") && ctx.userId
      ? (() => { try { return skillsPrompt(activeSkills(ctx.userId)); } catch { return ""; } })()
      : "";
    const extraRules = [ctx.projectRules, skillCatalog, taskRequirementsPrompt(ctx.session?.messages ?? [])].filter(Boolean).join("\n\n");
    const { name: _name, ...fingerprintContract } = followup ? contract : saved ?? contract;
    const dependencyFingerprint = dependencyIds ? [[...dependencyIds].sort()] : [];
    const hash = createHash("sha256")
      .update(JSON.stringify([fingerprintContract, scope.identity, inherited.text, routed.provider.id, extraRules, ...dependencyFingerprint]));
    for (const [eid, text] of inherited.excerpts) {
      if (text.length > EXCERPT_CHARS) hash.update(`${eid}:${text.length}:`).update(text);
    }
    const fingerprint = hash.digest("hex");
    const key = prior
      ? (followup ? `${revisionFile ? "revision" : "followup"}:${prior.id}:${origin.runId}` : `retry:${prior.id}`)
      : origin.parentCallId
        ? `parent:${origin.inputId}:${contract.idempotencyKey ?? fingerprint}`
        : contract.idempotencyKey ? `background:${contract.idempotencyKey}` : `background:${origin.runId}`;

    const dependencies = dependencyIds && { ids: dependencyIds, queued: Boolean(queuedDependencyIds) };
    const taskAssignment = {
      ...(prior && !followup && {
        goalId: prior.assignment?.goalId ?? prior.inputId,
        logicalTaskId: prior.assignment?.logicalTaskId ?? prior.id,
      }),
      key: prior?.assignment?.key,
      objective: prior?.assignment?.objective,
      mode: revisionFile ? "revision" as const : followup ? "followup" as const : prior ? "retry" as const : undefined,
      revisionPath: revisionFile?.shown,
      tools: scope.identity.tools,
      readOnlyFiles: revisionFile ? inheritedReadOnlyFiles : readOnlyFiles,
      readScope: savedReadScope,
      ...(depth > 0 ? { depth } : {}),
      ...assignment,
      providerId: routed.provider.id,
    };

    return {
      ...registerTask(ctx, origin, contract, access, limits, key, fingerprint, dependencies, taskAssignment),
      scope,
      inherited: withDependencyContext(inherited, retryUpstream),
      extraRules,
      prior,
      followup: Boolean(followup),
      verifiedWrites,
      provider: routed.provider,
      contextWindow: routed.contextWindow,
    };
  }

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

  async close() {
    this.accepting = false;
    const items = [...this.running.values()];
    for (const item of items) item.stop.abort();
    await Promise.allSettled(items.map(({ finished }) => finished));
  }
}
