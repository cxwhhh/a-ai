import { randomUUID } from "node:crypto";
import type { RouteContext } from "../../../../../../router";
import { currentUser, notFound, unauthorized } from "../../../../../../../../../packages/application/users/src/auth";
import { getSettings } from "../../../../../../../../../packages/application/settings/src/settings";
import { getProject } from "../../../../../../../../../packages/application/projects/src/projects";
import { readProjectRules } from "../../../../../../../../../packages/application/projects/src/rules";
import { unavailableTools } from "../../../../../../../../../packages/sandbox/src/sandbox";
import { currentOption, isCommandApprovalMode, type CommandApprovalMode } from "../../../../../../../../../packages/protocol/src/lib/settings";
import { resolveModelSelection } from "../../../../../../../../../packages/session/src/model-selection";
import { createConversationTrace } from "../../../../../../../../../packages/conversation-trace/src/recorder";
import { workspaceOf } from "../../../../../../../../../packages/tools/src/files";
import { openSessionWorkspace } from "../../../../../../../../../packages/workspace/src/session-workspace";
import { resolvePath } from "../../../../../../../../../packages/workspace/src/access";
import { readFileHash } from "../../../../../../../../../packages/workspace/src/file-fingerprint";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { appendSessionArtifact, getSessionCommandApproval } from "../../../../../../../../../packages/storage/src/store";
import { artifactExt } from "../../../../../../../../../packages/protocol/src/lib/outputs";
import { artifactDirectory } from "../../../../../../../../../packages/tool-runtime/src/targets";
import { getProvider, getReasoningSummaryProvider, makeSubagentResolver } from "../../../../../../../../../packages/llm/src/index";
import { inspectWorkflowTasks, readWorkflowEvents } from "../../../../../../../../../packages/subagent/subagent-recovery/src/workflow-store";
import { canAccessTasks, getInterruptedWrite, getInterruptedWrites, getSubagentCommandApproval, getSubagentTask, isFileRevision, listRunningDelegations, listSubagentTasks,
  listSubagentThreads, pendingWriteReviews, setSubagentChatActive, setSubagentCommandApproval, type FileWriteVerification, type TaskOwner, type TaskRecord } from "../../../../../../../../../packages/subagent/subagent-recovery/src/ownership-claim";
import { REASONING_EFFORTS } from "../../../../../../../../../packages/protocol/src/lib/reasoning-effort";
import type { ReasoningEffort } from "../../../../../../../../../packages/protocol/src/agent-events";
import { SubagentRequestError, type SubagentModelOverride } from "../../../../../../../../../packages/subagent/subagent-contract/src/task-contract";
import { RETRYABLE_TASK_STATUSES } from "../../../../../../../../../packages/subagent/subagent-contract/src/progress-blockers";
import { verifyTaskWrites } from "../../../../../../../../../packages/subagent/subagent-recovery/src/write-verification";

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } });

function requestFailure(error: unknown) {
  if (error instanceof SubagentRequestError) return json({ error: error.message }, error.status);
  throw error;
}

/** 详情查询按当前字节核验最近一次写入，不提交修改或改变中断终态。 */
async function verifyRevision(owner: TaskOwner, task: TaskRecord, signal: AbortSignal): Promise<TaskRecord["revisionVerification"]> {
  if (!RETRYABLE_TASK_STATUSES.has(task.status) || !isFileRevision(task)) return;
  const write = getInterruptedWrite(owner, task.id);
  if (!write) return { path: task.assignment?.revisionPath, status: task.assignment?.mode === "revision" ? "not-started" : "unknown" };
  const path = write.path;
  try {
    const scope = openSessionWorkspace(owner.userId, owner.sessionId);
    if (!scope) return { path, status: "unreadable" };
    const file = resolvePath(scope.workspace, path, "read");
    if (!file.inWorkspace || file.shown !== path) return { path, status: "unreadable" };
    const hash = await readFileHash(file.full, signal);
    return { path, status: hash === write.expectedHash ? "matches-expected" : hash === write.beforeHash ? "matches-before" : "changed" };
  } catch (error) {
    if (signal.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
    return { path, status: "unreadable" };
  }
}

/** 核验多文件执行分支记录的写入检查点，返回逐文件状态供详情展示与受控恢复使用。 */
async function verifyWrites(owner: TaskOwner, task: TaskRecord, signal: AbortSignal): Promise<FileWriteVerification[] | undefined> {
  if (!task.writeAttempts?.length && !isFileRevision(task)) return;
  const scope = openSessionWorkspace(owner.userId, owner.sessionId);
  if (!scope) return task.writeAttempts?.map((path) => ({ path, status: "unreadable" }));
  const results = await verifyTaskWrites(scope.workspace, task, getInterruptedWrites(owner, task.id), signal);
  return results.length ? results : undefined;
}

export async function GET(req: Request, { params, runtime }: RouteContext) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  const owner = { sessionId: (await params).id, userId: user.id };
  if (!canAccessTasks(owner)) return notFound();
  const query = new URL(req.url).searchParams;
  const workflowId = query.get("workflowId");
  if (workflowId) {
    const rawAfter = query.get("after");
    const after = rawAfter === null ? 0 : Number(rawAfter);
    if (!Number.isSafeInteger(after) || after < 0) return json({ error: "游标 after 必须是非负整数" }, 400);
    const taskId = query.get("taskId")?.trim();
    if (taskId === "") return json({ error: "任务 ID 不能为空" }, 400);
    const events = readWorkflowEvents(owner, workflowId, after, taskId);
    return json({ events, nextAfter: events.length ? Number(events.at(-1)!.seq) : after });
  }
  const id = query.get("taskId");
  if (id) {
    const task = getSubagentTask(owner, id);
    if (!task) return notFound();
    const reviewPending = new Set(pendingWriteReviews(owner).map(({ id: pendingId }) => pendingId));
    const workflow = inspectWorkflowTasks(owner, [id]).get(id);
    const [revisionVerification, writeVerifications] = await Promise.all([
      verifyRevision(owner, task, req.signal),
      verifyWrites(owner, task, req.signal),
    ]);
    return json({ task: { ...task, pendingApproval: runtime?.subagents?.pendingApproval(owner, id),
      revisionVerification, writeVerifications, writeReviewPending: reviewPending.has(id), workflow } });
  }
  const runId = query.get("runId");
  if (runId) return json({ tasks: listRunningDelegations(owner, runId) });
  try {
    const before = query.get("before") ?? undefined;
    const threadMode = query.get("threads");
    const reviewPending = new Set(pendingWriteReviews(owner).map(({ id: pendingId }) => pendingId));
    if (threadMode === "active" || threadMode === "1") {
      // 独立工作线程仅在项目内存在；普通对话调用的 Subagent 属于工具生命周期，不在右侧线程列表暴露。
      const session = runtime.agentSessions.get(owner.sessionId, owner.userId);
      if (!session?.projectId) return json({ tasks: [], nextBefore: undefined });
      const threads = listSubagentThreads(owner, before, threadMode === "active");
      const workflows = inspectWorkflowTasks(owner, threads.map((t) => t.id));
      const tasks = threads.map((thread) => {
        // 同一次查询同时提供审批卡片与状态标记，工作流和中断写锁仍按当前任务 ID 关联。
        const pendingApproval = runtime?.subagents?.pendingApproval(owner, thread.id);
        return {
          ...thread, awaitingApproval: Boolean(pendingApproval), pendingApproval,
          writeReviewPending: reviewPending.has(thread.id),
          workflow: workflows.get(thread.id),
        };
      });
      return json({ tasks, nextBefore: tasks.length === 50 ? tasks.at(-1)?.id : undefined });
    }
    const rawTasks = listSubagentTasks(owner, before);
    const workflows = inspectWorkflowTasks(owner, rawTasks.map((t) => t.id));
    const tasks = rawTasks
      .map(({ messages: _messages, pendingMessages: _pending, unansweredMessages: _unanswered, ...task }) =>
        ({ ...task, pendingApproval: runtime?.subagents?.pendingApproval(owner, task.id),
          writeReviewPending: reviewPending.has(task.id), workflow: workflows.get(task.id) }));
    return json({ tasks, nextBefore: tasks.length === 50 ? tasks.at(-1)?.id : undefined });
  } catch (error) {
    return requestFailure(error);
  }
}

/** Host 持有独立任务。用户从子线程提交后续消息时，可以指定一个已引用的文件。 */
export async function POST(req: Request, { params, runtime }: RouteContext) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  const owner = { sessionId: (await params).id, userId: user.id };
  if (!canAccessTasks(owner)) return notFound();
  const body: unknown = await req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "子任务参数必须是对象" }, 400);
  const taskId = new URL(req.url).searchParams.get("taskId");
  if (taskId) {
    const ownerSession = runtime.agentSessions.get(owner.sessionId, owner.userId);
    if (!ownerSession) return notFound();
    if (!ownerSession.projectId) return json({ error: "独立工作线程仅在项目内可用，普通对话请直接调用 Subagent" }, 403);
    const task = getSubagentTask(owner, taskId);
    if (!task) return notFound();
    if (runtime.agentSessions.isArchived(owner.sessionId, owner.userId)) return json({ error: "对话或项目已归档" }, 409);
    if (!task.chatActive) return json({ error: "线程对话已暂停，请先恢复对话" }, 409);
    const text = "message" in body && typeof body.message === "string" ? body.message.trim() : "";
    if (!text || text.length > 4_000 || Object.keys(body).length !== 1) return json({ error: "请输入 1 至 4000 字的消息" }, 400);
    try { return json({ message: runtime.subagents.sendMessage(owner, taskId, text) }, 202); }
    catch (error) { return requestFailure(error); }
  }
  const retryOf = "retryTaskId" in body ? body.retryTaskId : undefined;
  if (retryOf !== undefined && (typeof retryOf !== "string" || !retryOf.trim() || Object.keys(body).length !== 1)) {
    return json({ error: "重试只接受一个有效的 retryTaskId" }, 400);
  }
  const continuation = "continueTaskId" in body ? body.continueTaskId : undefined;
  const message = "message" in body && typeof body.message === "string" ? body.message.trim() : "";
  const file = "path" in body ? body.path : undefined;
  const rawModelOverride = "modelOverride" in body ? body.modelOverride : undefined;
  let continueModelOverride: SubagentModelOverride | null | undefined;
  if (rawModelOverride === null) {
    continueModelOverride = null;
  } else if (rawModelOverride !== undefined) {
    if (!rawModelOverride || typeof rawModelOverride !== "object" || Array.isArray(rawModelOverride)) {
      return json({ error: "modelOverride 参数无效" }, 400);
    }
    const ov = rawModelOverride as Record<string, unknown>;
    const model = typeof ov.model === "string" ? ov.model.trim() : "";
    const effort = ov.effort === undefined ? undefined : (typeof ov.effort === "string" ? ov.effort : "");
    if (!model || (effort !== undefined && !(REASONING_EFFORTS as readonly string[]).includes(effort))) {
      return json({ error: "modelOverride 模型或思考强度无效" }, 400);
    }
    continueModelOverride = effort ? { model, effort: effort as ReasoningEffort } : { model };
  }
  const rawCommandApproval = "commandApproval" in body ? body.commandApproval : undefined;
  let continueCommandApproval: CommandApprovalMode | null | undefined;
  if (rawCommandApproval === null) {
    continueCommandApproval = null;
  } else if (rawCommandApproval !== undefined) {
    if (!isCommandApprovalMode(rawCommandApproval)) {
      return json({ error: "命令权限模式无效" }, 400);
    }
    continueCommandApproval = rawCommandApproval;
  }
  if (continuation !== undefined && (typeof continuation !== "string" || !continuation.trim() || !message || message.length > 4_000 ||
    (file !== undefined && (typeof file !== "string" || !file.trim() || file.length > 500)) ||
    Object.keys(body).some((key) => !["continueTaskId", "message", "path", "modelOverride", "commandApproval"].includes(key)))) {
    return json({ error: "请输入 1 至 4000 字的子线程消息，并选择有效文件" }, 400);
  }
  const disabled = await unavailableTools();
  const session = runtime.agentSessions.get(owner.sessionId, owner.userId);
  if (!session) return notFound();
  if (!session.projectId) return json({ error: "独立工作线程仅在项目内可用，普通对话请直接调用 Subagent" }, 403);
  if (runtime.agentSessions.isArchived(owner.sessionId, owner.userId)) return json({ error: "对话或项目已归档，请先恢复" }, 409);
  const defaults = getSettings(user.id);
  let selection;
  try { selection = resolveModelSelection(session.id, user.id, defaults); }
  catch (error) { return json({ error: error instanceof Error ? error.message : "模型选择不可用" }, 409); }
  const settings = { ...defaults, currentModel: selection.model, reasoningEffort: selection.effort };
  const scope = openSessionWorkspace(user.id, session.id);
  if (!scope) return Response.json({ error: "会话不存在" }, { status: 404 });
  const { workspace } = scope;
  let projectRules: string;
  try { projectRules = await readProjectRules(workspaceOf(user.id), getProject(session.projectId, user.id)?.rulesFile); }
  catch (error) { return json({ error: error instanceof Error ? error.message : "项目规则不可用" }, 409); }
  const runId = `subagent-run:${randomUUID()}`;
  const inputId = `subagent-input:${randomUUID()}`;
  try {
    const context = {
      ...owner, inputId, projectId: session.projectId, projectWorker: true, depth: 0,
      session, disabled, workspace, projectRules, provider: runtime.models(settings),
      resolveProvider: makeSubagentResolver(settings, runtime.models),
      reasoningSummary: {
        enabled: settings.reasoningSummary?.enabled !== false,
        provider: getReasoningSummaryProvider(settings),
      },
      resolveExplicitModel: (ov: { model: string; effort?: typeof defaults.reasoningEffort }) => {
        try {
          const picked = { connections: defaults.connections, currentModel: ov.model, reasoningEffort: ov.effort ?? "default" as const };
          return {
            provider: getProvider(picked),
            contextWindow: currentOption({ ...defaults, currentModel: ov.model }).contextWindow,
          };
        } catch {
          return undefined;
        }
      },
      emitArtifact: (a: Omit<import("../../../../../../../../../packages/protocol/src/lib/shared").Artifact, "id" | "createdAt">) => {
        const art = { ...a, id: `a_${randomUUID().slice(0, 8)}`, createdAt: Date.now() };
        if (!art.workspaceApp) {
          const dir = path.join(workspace, artifactDirectory(session.id));
          mkdirSync(dir, { recursive: true });
          const safe = art.title.replace(/[^\p{L}\p{N}_-]+/gu, "_").slice(0, 40) || "artifact";
          const fileName = `${safe}-${art.id.slice(-4)}.${artifactExt(art)}`;
          const rel = path.posix.join(artifactDirectory(session.id), fileName);
          writeFileSync(path.join(workspace, rel), art.content, "utf8");
          art.file = rel;
          art.fileCreated = true;
        }
        appendSessionArtifact(owner.userId, session.id, art);
        return art;
      },
      commandApproval: getSessionCommandApproval(session.id, user.id) ?? settings.commandApproval,
      resolveCommandApproval: (taskId: string) =>
        getSubagentCommandApproval(owner, taskId)
        ?? getSessionCommandApproval(session.id, user.id)
        ?? getSettings(user.id).commandApproval,
      contextWindow: currentOption(settings).contextWindow,
      trace: { recorder: createConversationTrace({ sessionId: session.id, runId, inputId, ...selection }), step: 1 },
    };
    const verifiedWrites = typeof retryOf === "string"
      ? await (async () => {
        const prior = getSubagentTask(owner, retryOf);
        if (!prior || isFileRevision(prior) || !prior.writeAttempts?.length) return undefined;
        return verifyTaskWrites(workspace, prior, getInterruptedWrites(owner, prior.id), req.signal);
      })()
      : undefined;
    const { record, finished } = typeof continuation === "string"
      ? runtime.subagents.continueTask(message, typeof file === "string" ? file : undefined, context, { runId, inputId, retryOf: continuation }, continueModelOverride, continueCommandApproval)
      : runtime.subagents.start(body, context, { runId, inputId, retryOf }, undefined, verifiedWrites);
    void finished.catch(() => console.warn("[subagent] 无法保存独立任务终态"));
    return json({ task: record }, 202);
  } catch (error) {
    return requestFailure(error);
  }
}

/** 恢复子线程对话状态，或在人工核对写入后显式解除 external_effect 文件锁定。 */
export async function PATCH(req: Request, { params, runtime }: RouteContext) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  const owner = { sessionId: (await params).id, userId: user.id };
  const session = runtime.agentSessions.get(owner.sessionId, owner.userId);
  if (!session) return notFound();
  if (!session.projectId) return json({ error: "独立工作线程仅在项目内可用，普通对话请直接调用 Subagent" }, 403);
  if (runtime.agentSessions.isArchived(owner.sessionId, owner.userId)) return json({ error: "对话或项目已归档，请先恢复" }, 409);
  const id = new URL(req.url).searchParams.get("taskId");
  if (!id) return json({ error: "需要 taskId" }, 400);
  if (!getSubagentTask(owner, id)) return notFound();
  const body: unknown = await req.json().catch(() => null);
  const record = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
  const acknowledgeWrites = record && Object.keys(record).length === 1 && record.acknowledgeWrites === true;
  const resumeChat = record && Object.keys(record).length === 1 && record.active === true;
  const updateApproval = record && Object.keys(record).length === 1 && "commandApproval" in record;
  if (!acknowledgeWrites && !resumeChat && !updateApproval) {
    return json({ error: "请传入 active=true、acknowledgeWrites=true 或有效的 commandApproval" }, 400);
  }
  if (updateApproval) {
    const mode = record.commandApproval;
    if (mode !== null && !isCommandApprovalMode(mode)) {
      return json({ error: "命令权限模式无效" }, 400);
    }
    const task = setSubagentCommandApproval(owner, id, mode);
    return task ? json({ task }) : json({ error: "线程已开始新的轮次，请重新打开线程" }, 409);
  }
  if (acknowledgeWrites) {
    try {
      const task = runtime.subagents.reconcileWriteReview(owner, id);
      return task ? json({ task: { ...task, writeReviewPending: false } }) : notFound();
    } catch (error) {
      return requestFailure(error);
    }
  }
  const task = setSubagentChatActive(owner, id, true);
  return task ? json({ task }) : json({ error: "线程已开始新的轮次，请重新打开线程" }, 409);
}

export async function DELETE(req: Request, { params, runtime }: RouteContext) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  const owner = { sessionId: (await params).id, userId: user.id };
  const session = runtime.agentSessions.get(owner.sessionId, owner.userId);
  if (!session) return notFound();
  if (!session.projectId) return json({ error: "独立工作线程仅在项目内可用，普通对话请直接调用 Subagent" }, 403);
  const id = new URL(req.url).searchParams.get("taskId");
  if (!id) return json({ error: "需要 taskId" }, 400);
  if (!getSubagentTask(owner, id)) return notFound();
  if (!setSubagentChatActive(owner, id, false)) return json({ error: "线程已开始新的轮次，请重新打开线程" }, 409);
  runtime.subagents.cancel(owner, id);
  return new Response(null, { status: 204 });
}
