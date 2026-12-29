import { randomUUID } from "node:crypto";
import type { SQLOutputValue } from "node:sqlite";
import { claimQueued, finishWorkflow, inspectWorkflowTask, interruptWorkflow, ownsAttempt, reclaimWorkflow, restoreAccepted, revisePlan, type Lease, type TaskWorkflowView } from "./workflow-store";
import { db, tx } from "../../../storage/src/db";
import type { StoredMessage } from "../../../protocol/src/lib/shared";
import { isCommandApprovalMode, type CommandApprovalMode } from "../../../protocol/src/lib/settings";
import type { ApprovalNotice } from "../../../permissions/src/approvals";
import { emptyProgress, RETRYABLE_TASK_STATUSES, type TaskProgress, type TaskStatus } from "../../subagent-contract/src/progress-blockers";
import { cleanSubagentSummary, type Evidence, type TaskResult, type TaskVerification } from "../../subagent-contract/src/result-contract";
import { DEFAULT_FIRST_TOKEN_TIMEOUT_MS, DEFAULT_IDLE_TIMEOUT_MS, type BudgetLimits, type SubagentRole } from "../../subagent-contract/src/role-budget";
import { SubagentRequestError, type TaskContract } from "../../subagent-contract/src/task-contract";

export interface TaskOwner {
  sessionId: string;
  userId: string;
}

export interface TaskOrigin {
  runId: string;
  inputId: string;
  parentCallId?: string;
  retryOf?: string;
}

interface TaskAssignment {
  /** 会话内的用户目标、逻辑分工和首次预留额度。重试继承前两个，原地接管不重置预留。 */
  goalId?: string;
  logicalTaskId?: string;
  reservedTokens?: number;
  reservedSteps?: number;
  reservedCalls?: number;
  /** 批内标识与整体目标供线程回读。子 Agent 仍只接收自己的执行契约。 */
  key?: string;
  objective?: string;
  /** 省略沿用同步批量回执。后台按同用户、同会话和原任务 ID 认领。 */
  dispatch?: "async" | "background";
  workflowId?: string;
  resumes?: number;
  channel?: string;
  /** 仅同批配对任务可交换固定控制事件，不能传递正文或授权。 */
  feedback?: { peer: string; side: "code" | "test" };
  priority?: number;
  requiredFactKeys?: string[];
  stage?: { mode: "fact" | "artifact"; key: string };
  fallbackKey?: string;
  fallbackId?: string;
  /** 后台组共用的绝对到期时间。重启后继续使用，不随重试延长。 */
  deadline?: number;
  providerId?: string;
  backgroundWrites?: boolean;
  mode?: "retry" | "followup" | "revision";
  recoveryInputId?: string;
  tools?: string[];
  revisionPath?: string;
  /** 普通续聊从旧写入契约继承的精确只读文件，供后续轮次继续沿用。 */
  readOnlyFiles?: string[];
  /** 微调轮次临时收窄路径范围前保留的原只读上下文，供后续普通续聊还原。 */
  readScope?: { paths?: string[]; contextFiles?: string[] };
  /** 委派嵌套深度：一级工作线程省略或为 0，二级及以上子任务记为 >= 1。 */
  depth?: number;
}

export interface TaskRecord extends TaskOrigin {
  id: string;
  sessionId: string;
  role: SubagentRole;
  status: TaskStatus;
  /** 对话可继续时为 true，执行结果仍由 status 单独记录。 */
  chatActive: boolean;
  contract: TaskContract;
  assignment?: TaskAssignment;
  /** 保存同会话内的直接上游 ID，续跑时沿原分工查找已验收的尝试。 */
  dependencyIds?: string[];
  limits: BudgetLimits;
  progress: TaskProgress;
  evidence: Evidence[];
  messages?: StoredMessage[];
  pendingMessages?: StoredMessage[];
  /** 活跃执行器内的待审批请求。中断后重新发起审批。 */
  pendingApproval?: ApprovalNotice;
  unansweredMessages?: StoredMessage[];
  interruptedFrom?: "queued" | "running";
  writeAttempts?: string[];
  /** 执行分支仍需通过验证。旧快照缺省时由执行器依据落盘文件和末次回执判断。 */
  verificationPending?: boolean;
  revisionVerification?: { path?: string; status: "matches-expected" | "matches-before" | "changed" | "unreadable" | "not-started" | "unknown" };
  /** 多文件执行分支的逐文件核验结果，仅用于展示与受控恢复决策，不修改原终态。 */
  writeVerifications?: FileWriteVerification[];
  /** 中断写入后仍处于待人工核验的文件锁定态，用于前端展示解锁入口。 */
  writeReviewPending?: boolean;
  /** 关联的工作流细粒度状态视图（仅由工作流引擎托管的新任务包含）。 */
  workflow?: TaskWorkflowView;
  result?: TaskResult;
  createdAt: number;
  updatedAt: number;
}

export interface FileWriteVerification {
  path: string;
  status: "matches-expected" | "matches-before" | "changed" | "unreadable" | "not-started" | "unknown";
}

type Row = Record<string, SQLOutputValue>;
export type TaskFileWrite = { path: string; beforeHash: string | null; expectedHash: string };
type TaskWrites = { fileWrite?: TaskFileWrite; fileWrites?: TaskFileWrite[]; writtenPaths?: string[]; artifactIds?: string[]; verification?: TaskVerification[]; verificationPending?: boolean };
type Checkpoint = Pick<TaskRecord, "progress" | "evidence" | "messages" | "pendingMessages" | "unansweredMessages" | "interruptedFrom"> & {
  /** 只记完整结束的候选，半截流和待执行调用没有候选资格。 */
  candidate?: string;
  carried?: Pick<TaskResult, "facts" | "acceptance">;
  references?: [string, string][];
} & TaskWrites;

const worker = randomUUID();
const owned = "t.session_id = ? AND EXISTS(SELECT 1 FROM sessions s WHERE s.id = t.session_id AND s.user_id = ?)";

export function canAccessTasks(owner: TaskOwner) {
  return !!db().prepare("SELECT 1 FROM sessions WHERE id=? AND user_id=?").get(owner.sessionId, owner.userId);
}

function chatActive(row: Row) {
  return row.chat_active == null ? row.status !== "cancelled" && row.status !== "interrupted" : row.chat_active === 1;
}

function read(row: Row): TaskRecord {
  const { progress, evidence, messages, pendingMessages, unansweredMessages, interruptedFrom, fileWrite, fileWrites, verificationPending } = JSON.parse(String(row.snapshot)) as Checkpoint;
  const recordedWrites = fileWrites?.length ? fileWrites : fileWrite ? [fileWrite] : undefined;
  const { dependencyIds, assignment, ...contract } = JSON.parse(String(row.contract)) as TaskContract & {
    dependencyIds?: string[]; assignment?: TaskAssignment;
  };
  return {
    id: String(row.id), sessionId: String(row.session_id), runId: String(row.run_id), inputId: String(row.input_id),
    parentCallId: row.parent_call_id ? String(row.parent_call_id) : undefined,
    retryOf: row.retry_of ? String(row.retry_of) : undefined,
    role: row.role as SubagentRole, status: row.status as TaskStatus,
    chatActive: chatActive(row),
    contract, assignment, dependencyIds, limits: { firstTokenTimeoutMs: DEFAULT_FIRST_TOKEN_TIMEOUT_MS, idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS, ...JSON.parse(String(row.limits)) },
    progress, evidence, messages, pendingMessages, interruptedFrom, verificationPending, writeAttempts: recordedWrites?.map(({ path }) => path),
    unansweredMessages: interruptedFrom ? unansweredMessages : undefined, result: row.result ? JSON.parse(String(row.result)) : undefined,
    createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
  };
}

/** 当前部署为单个服务进程。保留上一进程退出前的阶段和可验收内容。 */
export function settleInterrupted(owner: TaskOwner) {
  const records = db().prepare(`SELECT t.* FROM subagent_tasks t WHERE ${owned} AND executor <> ? AND status IN ('queued','running')`)
    .all(owner.sessionId, owner.userId, worker);
  for (const row of records) {
    const task = read(row);
    const snapshot = JSON.parse(String(row.snapshot)) as Checkpoint;
    const revision = isFileRevision(task);
    const detail = revision ? "文件微调已中断。请打开当前文件核对实际内容，再发送新的修改要求。"
      : task.status === "queued" ? "原执行进程在等待上游期间结束，子任务尚未启动" : "原执行进程已结束，可从已保存的证据恢复任务";
    snapshot.progress.blockers.push({ code: "interrupted", detail });
    snapshot.interruptedFrom = task.status === "queued" ? "queued" : "running";
    const evidence = snapshot.evidence;
    const summary = snapshot.candidate ? cleanSubagentSummary(snapshot.candidate) : "";
    const result: TaskResult = {
      status: "interrupted",
      summary,
      evidence,
      unresolved: [detail],
      progress: snapshot.progress,
      writtenPaths: snapshot.writtenPaths,
      artifactIds: snapshot.artifactIds,
      verification: snapshot.verification,
    };
    tx(() => {
      const updated = db().prepare(`UPDATE subagent_tasks AS t SET status='interrupted', result=?, snapshot=?, updated_at=?
      WHERE ${owned} AND id=? AND executor=? AND status IN ('queued','running')`).run(
        JSON.stringify(result), JSON.stringify(snapshot),
        Date.now(), owner.sessionId, owner.userId, task.id, row.executor);
      if (updated.changes) interruptWorkflow(owner, task.id);
    });
  }
}

/**
 * 识别单文件微调任务：
 * 1. 新记录以显式 assignment.mode === "revision" 为准；
 * 2. 历史未记录 mode 时：显式带 revisionPath，或非 implementation（旧版不存在 implementation 与 writePaths）且消息中调用过 edit_file。
 */
export function isFileRevision(task: TaskRecord) {
  if (task.assignment?.mode) return task.assignment.mode === "revision";
  if (task.assignment?.revisionPath) return true;
  return task.role !== "implementation" && !task.contract.writePaths?.length &&
    !!task.messages?.some(({ toolCalls }) => toolCalls?.some(({ name }) => name === "edit_file"));
}

/** 同一线程的后续聊天可改变目标，上游引用只跟随原契约的重试；同父节点同时存在续聊与重试时跳过续聊分支。 */
export function latestTaskRetry(owner: TaskOwner, task: TaskRecord): TaskRecord {
  let latest = task;
  const next = db().prepare(`SELECT t.* FROM subagent_tasks t WHERE ${owned} AND retry_of=? ORDER BY created_at DESC, id DESC`);
  while (true) {
    const rows = next.all(owner.sessionId, owner.userId, latest.id);
    const retryAttempt = rows.map(read).find((attempt) => {
      // 未保存执行模式的旧记录用后续用户消息的 ID 区分续聊与重试。缺少历史时保留原分工。
      const legacyRetry = !attempt.assignment && attempt.contract.task === latest.contract.task &&
        attempt.messages?.length && !attempt.messages.some(({ id }) => id === `${attempt.id}:followup`);
      return attempt.assignment?.mode === "retry" || Boolean(legacyRetry);
    });
    if (!retryAttempt) break;
    latest = retryAttempt;
  }
  return latest;
}

// 同一毫秒内的后代比祖先更新。随机 ID 只用来稳定同深度分支的顺序。
const threadAttemptOrder = "CASE WHEN t.status IN ('queued','running') THEN 0 ELSE 1 END, t.created_at DESC, depth DESC, t.id DESC";

/** 查找指定任务所属逻辑线程的当前代表尝试，保留原始 chat_active 供暂停判定。 */
function threadHead(owner: TaskOwner, id: string) {
  return db().prepare(`WITH RECURSIVE up(cur, parent) AS (
      SELECT t.id, t.retry_of FROM subagent_tasks t WHERE ${owned} AND t.id = ?
      UNION ALL
      SELECT p.id, p.retry_of FROM up JOIN subagent_tasks p ON p.id = up.parent AND p.session_id = ?
    ),
    root_node AS (
      SELECT cur AS root_id FROM up
      WHERE parent IS NULL OR NOT EXISTS (SELECT 1 FROM subagent_tasks p WHERE p.id = up.parent AND p.session_id = ?)
      LIMIT 1
    ),
    tree(id, depth) AS (
      SELECT root_id, 0 FROM root_node
      UNION ALL
      SELECT t.id, tree.depth + 1 FROM tree JOIN subagent_tasks t ON t.retry_of = tree.id AND t.session_id = ?
    )
    SELECT t.id, t.status, t.chat_active FROM subagent_tasks t
    JOIN tree ON tree.id = t.id
    WHERE ${owned}
    ORDER BY ${threadAttemptOrder}
    LIMIT 1`).get(owner.sessionId, owner.userId, id, owner.sessionId, owner.sessionId, owner.sessionId, owner.sessionId, owner.userId);
}

/** 新尝试要检查整条线程是否活跃，并保留指定尝试和代表尝试的显式暂停。
 * 进程中断或父轮取消留下的 NULL 不视为用户主动暂停，仍允许受控恢复。 */
export function getTaskThreadState(owner: TaskOwner, id: string) {
  const head = threadHead(owner, id);
  const prior = head && head.id !== id
    ? db().prepare(`SELECT chat_active FROM subagent_tasks t WHERE ${owned} AND id=?`).get(owner.sessionId, owner.userId, id)
    : head;
  return {
    // 当前代表与原尝试不同，恢复时还需区分有分工记录的重试和旧线程分叉。
    branched: !!head && head.id !== id,
    active: head?.status === "queued" || head?.status === "running",
    paused: head?.chat_active === 0 || prior?.chat_active === 0,
  };
}

/** 父轮恢复只读取当前历史链上由服务端识别为中断的输入。连着中断时仍可追溯原分工。 */
export function listRecoverableDelegations(owner: TaskOwner, inputId: string) {
  settleInterrupted(owner);
  const rows = db().prepare(`SELECT t.* FROM subagent_tasks t WHERE ${owned} AND input_id=? AND parent_call_id IS NOT NULL
    ORDER BY created_at, id`);
  const previous = rows.all(owner.sessionId, owner.userId, inputId).map(read);
  const originalInputs = new Set(previous.flatMap(({ assignment }) => assignment?.recoveryInputId ? [assignment.recoveryInputId] : []));
  const candidates = [...previous, ...[...originalInputs].flatMap((id) => rows.all(owner.sessionId, owner.userId, id).map(read))];
  const originals = new Map(candidates.filter(({ assignment }) => !assignment?.recoveryInputId).map((task) => [task.id, task]));
  return [...originals.values()].map((task) => {
    const latest = latestTaskRetry(owner, task);
    // 线程的暂停状态以用户显式暂停（chat_active = 0）为准，同时检查原重试链末尾与整条线程的代表尝试（如续聊分叉 T2）。
    return { task, latest, ...getTaskThreadState(owner, latest.id) };
  });
}

/** 右侧列表仅查询当前运行中的委派分支，正文按任务详情另读。 */
export function listRunningDelegations(owner: TaskOwner, runId: string) {
  return db().prepare(`SELECT t.* FROM subagent_tasks t WHERE ${owned} AND run_id=? AND parent_call_id IS NOT NULL
    AND executor=? AND status='running' ORDER BY created_at, id`).all(owner.sessionId, owner.userId, runId, worker).map((row) => {
    const { id, contract, createdAt, progress } = read(row);
    const name = contract.name || (contract.purpose || contract.task).split(/[。！？\n]/, 1)[0].trim().slice(0, 24) || "子任务";
    return { id, name, createdAt, tokens: progress.inputTokens + progress.outputTokens, estimated: progress.estimated };
  });
}

export type RunningDelegation = ReturnType<typeof listRunningDelegations>[number];

/** 线程列表按根任务（retry_of 为空的祖先）去重，每条逻辑线程只返回最新/活跃代表行，避免续聊与重试分叉后分裂并重复计费。 */
export function listSubagentThreads(owner: TaskOwner, before?: string, currentOnly = false) {
  settleInterrupted(owner);
  const cursor = before ? lookup(owner, before) : undefined;
  if (before && !cursor) throw new SubagentRequestError("任务分页游标不存在", 404);
  const rows = db().prepare(`WITH RECURSIVE roots(id, root_id, depth) AS (
      SELECT t.id, t.id, 0 FROM subagent_tasks t
      WHERE t.session_id = ? AND (
        t.retry_of IS NULL OR NOT EXISTS (SELECT 1 FROM subagent_tasks p WHERE p.id = t.retry_of AND p.session_id = t.session_id)
      )
      UNION ALL
      SELECT t.id, r.root_id, r.depth + 1 FROM subagent_tasks t
      JOIN roots r ON t.retry_of = r.id
      WHERE t.session_id = ?
    ),
    ranked AS (
      SELECT t.id, r.root_id, t.parent_call_id, t.status, t.chat_active, t.role, t.contract, t.created_at, t.updated_at,
        json_extract(t.snapshot, '$.progress') AS progress,
        json_extract(t.snapshot, '$.writtenPaths') AS written_paths,
        json_extract(t.snapshot, '$.artifactIds') AS artifact_ids,
        ROW_NUMBER() OVER (
          PARTITION BY r.root_id
          ORDER BY ${threadAttemptOrder}
        ) AS rn
      FROM subagent_tasks t
      JOIN roots r ON r.id = t.id
      WHERE ${owned}
    )
    SELECT id, root_id, parent_call_id, status, chat_active, role, contract, created_at, updated_at, progress, written_paths, artifact_ids
    FROM ranked
    WHERE rn = 1
      ${currentOnly ? "AND status IN ('queued','running')" : ""}
      ${cursor ? "AND (created_at, id) < (?, ?)" : ""}
    ORDER BY created_at DESC, id DESC LIMIT 50`)
    .all(owner.sessionId, owner.sessionId, owner.sessionId, owner.userId, ...(cursor ? [cursor.createdAt, cursor.id] : []));
  const attempts = currentOnly ? undefined : threadAttemptsByRoot(owner.sessionId, rows.map(({ root_id }) => String(root_id)));
  const now = Date.now();
  return rows.map((row) => {
    const parsed = JSON.parse(String(row.contract)) as TaskContract & { assignment?: TaskAssignment };
    const progress = JSON.parse(String(row.progress)) as TaskProgress;
    const writtenPaths = row.written_paths ? (JSON.parse(String(row.written_paths)) as string[]) : undefined;
    const artifactIds = row.artifact_ids ? (JSON.parse(String(row.artifact_ids)) as string[]) : undefined;
    return {
      id: String(row.id), name: subagentName(parsed),
      role: row.role as SubagentRole,
      ...(row.parent_call_id ? { parentCallId: String(row.parent_call_id) } : {}),
      ...(parsed.assignment?.key ? { taskKey: parsed.assignment.key } : {}),
      ...(parsed.assignment?.depth ? { depth: parsed.assignment.depth } : {}),
      ...(writtenPaths?.length ? { writtenPaths } : {}),
      ...(artifactIds?.length ? { artifactIds } : {}),
      status: row.status as TaskStatus, chatActive: chatActive(row), createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
      tokens: progress.inputTokens + progress.outputTokens, estimated: progress.estimated,
      metrics: attempts && summarizeAttempts(attempts.get(String(row.root_id)) ?? [], now),
    };
  });
}

export type SubagentThread = ReturnType<typeof listSubagentThreads>[number] & {
  awaitingApproval?: boolean;
  /** 将待审批明细随线程列表一并返回，便于主会话顶栏与 ApprovalDock 直接提升展示。 */
  pendingApproval?: ApprovalNotice;
  writeReviewPending?: boolean;
  workflow?: TaskWorkflowView;
};

export function subagentName({ name, purpose, task }: TaskContract) {
  return name || (purpose || task).split(/[。！？\n]/, 1)[0].trim().slice(0, 24) || "子任务";
}

/** 按逻辑线程的根任务向后汇总整棵尝试树（含重试与续聊分叉），单线程只统计一次，杜绝祖先节点重复计费。 */
function threadAttemptsByRoot(sessionId: string, rootIds: string[]) {
  const groups = new Map<string, Row[]>();
  if (!rootIds.length) return groups;
  const rows = db().prepare(`WITH RECURSIVE tree(root_id, attempt) AS (
    SELECT value, value FROM json_each(?)
    UNION
    SELECT tree.root_id, t.id FROM tree
      JOIN subagent_tasks t ON t.retry_of = tree.attempt AND t.session_id = ?
  )
  SELECT tree.root_id, t.id, t.status, t.created_at, t.updated_at, t.snapshot FROM tree
    JOIN subagent_tasks t ON t.id = tree.attempt AND t.session_id = ?`)
    .all(JSON.stringify(rootIds), sessionId, sessionId);
  for (const row of rows) {
    const root = String(row.root_id);
    const group = groups.get(root);
    if (group) group.push(row);
    else groups.set(root, [row]);
  }
  return groups;
}

function summarizeAttempts(attempts: Row[], now: number) {
  const starters = new Set(attempts.map(({ id }) => String(id)));
  const userMessages = new Set<string>();
  const replies = new Set<string>();
  let modelCalls = 0;
  let toolCalls = 0;
  let durationMs = 0;
  let tokens = 0;
  let estimated = false;
  let hasDialogue = false;
  for (const attempt of attempts) {
    const { progress, messages, pendingMessages } = JSON.parse(String(attempt.snapshot)) as Checkpoint;
    const running = attempt.status === "running" || attempt.status === "queued";
    durationMs += Math.max(0, (running ? now : Number(attempt.updated_at)) - Number(attempt.created_at));
    modelCalls += progress.steps;
    toolCalls += progress.toolCalls;
    tokens += progress.inputTokens + progress.outputTokens;
    estimated ||= progress.estimated;
    hasDialogue ||= !!messages;
    // 后续轮次复用历史，按消息 ID 去重，排除初始任务描述和旧版的恢复占位消息。
    for (const message of [...(messages ?? []), ...(pendingMessages ?? [])]) {
      if (message.role === "user" && !starters.has(message.id)) userMessages.add(message.id);
      else if (message.role === "assistant" && message.content.trim()) replies.add(message.id);
    }
  }
  return {
    attempts: attempts.length, modelCalls, toolCalls, durationMs, tokens, estimated,
    dialogue: hasDialogue ? { user: userMessages.size, agent: replies.size } : undefined,
  };
}

/** 冲突提示只需当前状态，在委派事务中避免触发中断清算或加载整段会话。 */
export function readTaskStatus(owner: TaskOwner, id: string): TaskStatus | undefined {
  return db().prepare(`SELECT status FROM subagent_tasks t WHERE ${owned} AND id=?`)
    .get(owner.sessionId, owner.userId, id)?.status as TaskStatus | undefined;
}

export function getSubagentTask(owner: TaskOwner, id: string) {
  settleInterrupted(owner);
  return lookup(owner, id);
}

export function getInterruptedWrite(owner: TaskOwner, id: string) {
  const row = db().prepare(`SELECT snapshot, status FROM subagent_tasks t WHERE ${owned} AND id=?`)
    .get(owner.sessionId, owner.userId, id);
  if (!row || !RETRYABLE_TASK_STATUSES.has(row.status as TaskStatus)) return undefined;
  return (JSON.parse(String(row.snapshot)) as Checkpoint).fileWrite;
}

/** 文件阶段交付必须匹配上游最后确认写入的字节，不能把外部改动当作新版本。 */
export function completedWriteHash(owner: TaskOwner, id: string, path: string) {
  const row = db().prepare(`SELECT snapshot FROM subagent_tasks t WHERE ${owned} AND id=? AND status='completed'`)
    .get(owner.sessionId, owner.userId, id);
  if (!row) return;
  const saved = JSON.parse(String(row.snapshot)) as Checkpoint;
  return (saved.fileWrites ?? (saved.fileWrite ? [saved.fileWrite] : [])).find((item) => item.path === path)?.expectedHash;
}

/** 读取未正常完成子任务保存的全部写入检查点；旧记录仅有单文件 fileWrite 时自动兼容。 */
export function getInterruptedWrites(owner: TaskOwner, id: string): TaskFileWrite[] {
  const row = db().prepare(`SELECT snapshot, status FROM subagent_tasks t WHERE ${owned} AND id=?`)
    .get(owner.sessionId, owner.userId, id);
  if (!row || !RETRYABLE_TASK_STATUSES.has(row.status as TaskStatus)) return [];
  const snapshot = JSON.parse(String(row.snapshot)) as Checkpoint;
  if (snapshot.fileWrites?.length) return snapshot.fileWrites;
  return snapshot.fileWrite ? [snapshot.fileWrite] : [];
}

/** 进程锁消失后从写前检查点恢复隔离。仅已核对的显式重试或人工解除锁定后可以释放路径。 */
export function pendingWriteReviews(owner: TaskOwner) {
  const rows = db().prepare(`SELECT t.id, t.snapshot FROM subagent_tasks t JOIN workflow_tasks w ON w.id=t.id
    WHERE ${owned} AND (t.role='implementation' OR t.role='research') AND
      ((t.executor<>? AND t.status='running')
       OR (json_extract(w.snapshot,'$.state')='blocked' AND json_extract(w.snapshot,'$.blocker')='external_effect'))
      AND NOT EXISTS(SELECT 1 FROM subagent_tasks n WHERE n.retry_of=t.id AND n.dedupe_key='retry:'||t.id)`)
    .all(owner.sessionId, owner.userId, worker);
  return rows.map((row) => {
    const saved = JSON.parse(String(row.snapshot)) as TaskWrites;
    const paths = (saved.fileWrites ?? (saved.fileWrite ? [saved.fileWrite] : [])).map((file) => file.path);
    return { id: String(row.id), name: "中断后待核验", writePaths: paths };
  });
}

/** 暂停和恢复仅允许作用于该逻辑线程的当前代表尝试，拒绝旧标签页篡改已过期分叉节点。 */
export function setSubagentChatActive(owner: TaskOwner, id: string, active: boolean) {
  const head = threadHead(owner, id);
  if (!head || head.id !== id) return undefined;
  const row = db().prepare(`UPDATE subagent_tasks AS t SET chat_active=? WHERE ${owned} AND id=?
    RETURNING *`).get(Number(active), owner.sessionId, owner.userId, id);
  return row && read(row);
}

/** 读取线程级命令确认模式覆盖；未设置时返回 undefined（表示继承会话或全局设置）。 */
export function getSubagentCommandApproval(owner: TaskOwner, id: string): CommandApprovalMode | undefined {
  const row = db().prepare(`SELECT json_extract(t.contract, '$.commandApproval') AS mode FROM subagent_tasks t WHERE ${owned} AND t.id=?`)
    .get(owner.sessionId, owner.userId, id);
  return row && isCommandApprovalMode(row.mode) ? row.mode : undefined;
}

/** 更新或清空（null）线程级命令确认模式覆盖，仅作用于逻辑线程当前代表尝试。 */
export function setSubagentCommandApproval(owner: TaskOwner, id: string, mode: CommandApprovalMode | null): TaskRecord | undefined {
  const head = threadHead(owner, id);
  if (!head || head.id !== id) return undefined;
  const row = mode
    ? db().prepare(`UPDATE subagent_tasks AS t SET contract=json_set(contract, '$.commandApproval', ?) WHERE ${owned} AND t.id=? RETURNING *`)
      .get(mode, owner.sessionId, owner.userId, id)
    : db().prepare(`UPDATE subagent_tasks AS t SET contract=json_remove(contract, '$.commandApproval') WHERE ${owned} AND t.id=? RETURNING *`)
      .get(owner.sessionId, owner.userId, id);
  return row && read(row);
}

function lookup(owner: TaskOwner, id: string) {
  const row = db().prepare(`SELECT t.* FROM subagent_tasks t WHERE ${owned} AND id=?`).get(owner.sessionId, owner.userId, id);
  return row && read(row);
}

export function listSubagentTasks(owner: TaskOwner, before?: string) {
  settleInterrupted(owner);
  const cursor = before ? lookup(owner, before) : undefined;
  if (before && !cursor) throw new SubagentRequestError("任务分页游标不存在", 404);
  const rows = db().prepare(`SELECT t.* FROM subagent_tasks t WHERE ${owned}
    ${cursor ? "AND (created_at, id) < (?, ?)" : ""} ORDER BY created_at DESC, id DESC LIMIT 50`)
    .all(owner.sessionId, owner.userId, ...(cursor ? [cursor.createdAt, cursor.id] : []));
  return rows.map(read);
}

/** 在批次登记事务中按目标合计已授予的上限。保留整笔预留，终态或重启都不能返还后反复申领。 */
export function checkGoalBudget(owner: TaskOwner, records: TaskRecord[]) {
  const limits = [
    ["A_SUBAGENT_GOAL_TASKS", "tasks"],
    ["A_SUBAGENT_GOAL_TOKENS", "tokens"],
    ["A_SUBAGENT_GOAL_STEPS", "steps"],
    ["A_SUBAGENT_GOAL_TOOL_CALLS", "calls"],
  ] as const;
  const enabled = limits.filter(([key]) => process.env[key]);
  if (!enabled.length) return;
  for (const goal of new Set(records.map((t) => t.assignment?.goalId ?? t.inputId))) {
    const total = db().prepare(`SELECT count(*) AS tasks,
      sum(coalesce(json_extract(t.contract,'$.assignment.reservedTokens'),json_extract(t.limits,'$.tokens'))) AS tokens,
      sum(coalesce(json_extract(t.contract,'$.assignment.reservedSteps'),json_extract(t.limits,'$.steps'))) AS steps,
      sum(coalesce(json_extract(t.contract,'$.assignment.reservedCalls'),json_extract(t.limits,'$.toolCalls'))) AS calls
      FROM subagent_tasks t WHERE ${owned} AND coalesce(json_extract(t.contract,'$.assignment.goalId'),t.input_id)=?`)
      .get(owner.sessionId, owner.userId, goal)!;
    for (const [key, field] of enabled) {
      const limit = Number(process.env[key]);
      if (!Number.isSafeInteger(limit) || limit < 1) throw new SubagentRequestError(`${key} 必须为正整数`, 503);
      if (Number(total[field]) > limit) throw new SubagentRequestError(
        `目标预算不足，${field} 累计申请 ${total[field]}，上限 ${limit}。请减少分支或缩小任务预算，本批未启动`, 409);
    }
  }
}

/** 同一会话/去重键只登记一次。已有键的合法性由权限和契约快照共同决定。 */
export function registerTask(owner: TaskOwner, origin: TaskOrigin, contract: TaskContract,
  role: SubagentRole, limits: BudgetLimits, key: string, fingerprint: string,
  dependencies?: { ids: string[]; queued: boolean }, assignment?: TaskAssignment) {
  const id = randomUUID();
  const at = Date.now();
  // 旧入口没有 assignment。该缺省值也是恢复分叉的安全边界，不能仅为预算补出分工对象。
  if (assignment) assignment = { ...assignment, goalId: assignment.goalId ?? origin.inputId,
    logicalTaskId: assignment.logicalTaskId ?? id, reservedTokens: limits.tokens,
    reservedSteps: limits.steps, reservedCalls: limits.toolCalls };
  const inserted = db().prepare(`INSERT INTO subagent_tasks (
    id, session_id, run_id, input_id, parent_call_id, retry_of, dedupe_key, fingerprint, executor,
    role, status, contract, limits, snapshot, created_at, updated_at)
    SELECT ?, s.id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM sessions s WHERE s.id=? AND s.user_id=?
    ON CONFLICT(session_id, dedupe_key) DO NOTHING RETURNING *`).get(
    id, origin.runId, origin.inputId, origin.parentCallId ?? null, origin.retryOf ?? null, key,
    fingerprint, worker, role, dependencies?.queued ? "queued" : "running",
    JSON.stringify({ ...contract, dependencyIds: dependencies?.ids, assignment }), JSON.stringify(limits),
    JSON.stringify({ progress: emptyProgress(), evidence: [] }), at, at, owner.sessionId, owner.userId);
  if (inserted) return { record: read(inserted), created: true };
  const row = db().prepare(`SELECT t.* FROM subagent_tasks t WHERE ${owned} AND dedupe_key=?`).get(owner.sessionId, owner.userId, key);
  if (!row) throw new SubagentRequestError("会话不存在", 404);
  if (row.fingerprint !== fingerprint) throw new SubagentRequestError("该去重键已用于不同的子任务、上下文或权限范围", 409);
  // 保留旧的去重键，避免仅改分工编号就再次写文件。命中后还要核对实际传给模型的目标和回执编号。
  const record = read(row);
  if (record.assignment?.dispatch !== assignment?.dispatch || record.assignment?.channel !== assignment?.channel ||
      JSON.stringify(record.assignment?.feedback) !== JSON.stringify(assignment?.feedback) ||
      (record.assignment?.priority ?? 0) !== (assignment?.priority ?? 0) || record.assignment?.fallbackKey !== assignment?.fallbackKey ||
      JSON.stringify(record.assignment?.requiredFactKeys) !== JSON.stringify(assignment?.requiredFactKeys) ||
      record.assignment?.fallbackId !== assignment?.fallbackId || JSON.stringify(record.assignment?.stage) !== JSON.stringify(assignment?.stage)) {
    throw new SubagentRequestError("原任务的执行生命周期或协作频道已变化", 409);
  }
  if (record.assignment?.objective !== assignment?.objective || record.assignment?.key !== assignment?.key) {
    throw new SubagentRequestError("该去重键对应的整体目标或 taskKey 已变化，请核对原分工后重新派发", 409);
  }
  return { record, created: false };
}

/** 只改尚未领取的任务。旧参数重放不能认领新工作。 */
export function updateQueuedPlan(owner: TaskOwner, record: TaskRecord, ids: string[], task = record.contract.task, version?: number) {
  const next = tx(() => {
    const updated = db().prepare(`UPDATE subagent_tasks AS t
    SET contract=json_set(contract,'$.dependencyIds',json(?),'$.task',?), fingerprint='replanned:' || id, updated_at=?
    WHERE ${owned} AND id=? AND executor=? AND status='queued'`)
    .run(JSON.stringify(ids), task, Date.now(), owner.sessionId, owner.userId, record.id, worker);
    if (!updated.changes) throw new SubagentRequestError("分支已退出排队，不能再改变依赖", 409);
    return revisePlan(owner, record.id, version);
  });
  record.contract = { ...record.contract, task };
  record.dependencyIds = ids;
  return next;
}

/** 单 Host 启动时只扫描显式交给后台的工作流。过期、已暂停或已有新尝试的任务不再领取。 */
export function backgroundGroups() {
  const rows = db().prepare(`SELECT t.id,t.session_id,s.user_id,json_extract(t.contract,'$.assignment.workflowId') AS workflow
    FROM subagent_tasks t JOIN sessions s ON s.id=t.session_id
    WHERE t.status IN ('queued','running','interrupted') AND t.executor<>? AND t.chat_active IS NOT 0
      AND json_extract(t.contract,'$.assignment.dispatch')='background'
      AND json_extract(t.contract,'$.assignment.deadline')>?
      AND NOT EXISTS(SELECT 1 FROM subagent_tasks n WHERE n.retry_of=t.id)
    ORDER BY t.created_at,t.rowid`).all(worker, Date.now());
  const groups = new Map<string, { owner: TaskOwner; ids: string[] }>();
  for (const row of rows) {
    if (!row.workflow) continue;
    const owner = { sessionId: String(row.session_id), userId: String(row.user_id) };
    const key = JSON.stringify([owner.sessionId, row.workflow]);
    const group = groups.get(key) ?? { owner, ids: [] as string[] };
    group.ids.push(String(row.id));
    groups.set(key, group);
  }
  return groups.values();
}

/** 停机只交还本次由 Host 中止的后台工作。用户主动取消、已结算的任务不会进入此路径。 */
function releaseBackground(id: string) {
  db().prepare(`UPDATE subagent_tasks SET executor='shutdown:' || executor,status='interrupted',
    result=json_set(result,'$.status','interrupted'),snapshot=json_set(snapshot,'$.interruptedFrom',
      CASE WHEN json_extract(snapshot,'$.messages') IS NULL THEN 'queued' ELSE 'running' END),updated_at=?
    WHERE id=? AND executor=? AND status='cancelled' AND json_extract(contract,'$.assignment.dispatch')='background'`)
    .run(Date.now(), id, worker);
}

/** 原地认领保留任务 ID、幂等键及下游引用。剩余预算随每次接管递减，不能通过重启刷新。 */
export function reclaimBackground(owner: TaskOwner, prior: TaskRecord, fingerprint: string) {
  if (restoreAccepted(owner, prior, fingerprint)) return { record: lookup(owner, prior.id)!, created: false };
  const { steps, toolCalls, inputTokens, outputTokens } = prior.progress;
  const limits = { ...prior.limits, steps: prior.limits.steps - steps, toolCalls: prior.limits.toolCalls - toolCalls,
    tokens: prior.limits.unlimitedTokens ? prior.limits.tokens : prior.limits.tokens - inputTokens - outputTokens };
  const resumes = (prior.assignment?.resumes ?? 0) + 1;
  if (resumes > 3 || limits.steps < 1 || limits.tokens < 1 || limits.toolCalls < 0) throw new SubagentRequestError("后台恢复预算已耗尽", 409);
  const row = db().prepare(`UPDATE subagent_tasks AS t SET status=?, executor=?, result=NULL, limits=?,
    contract=json_set(contract,'$.assignment.resumes',?),snapshot=json_set(snapshot,'$.progress',json(?)),updated_at=?
    WHERE ${owned} AND id=? AND status='interrupted' AND executor<>? AND fingerprint=? AND chat_active IS NOT 0
      AND json_extract(contract,'$.assignment.deadline')>? AND NOT EXISTS(SELECT 1 FROM subagent_tasks n WHERE n.retry_of=t.id)
    RETURNING *`).get(prior.dependencyIds?.length ? "queued" : "running", worker, JSON.stringify(limits), resumes,
      JSON.stringify(emptyProgress()), Date.now(), owner.sessionId, owner.userId, prior.id, worker, fingerprint, Date.now());
  if (!row) throw new SubagentRequestError("后台任务已变化或不能重新认领", 409);
  const record = read(row);
  reclaimWorkflow(owner, record);
  return { record, created: true };
}

/** 只有当前执行器可以领取仍在等待的任务。取消或结算后，迟到的上游无法重新启动它。 */
export function startQueuedTask(owner: TaskOwner, id: string, version?: number, provisional = false) {
  return tx(() => {
    const row = db().prepare(`UPDATE subagent_tasks AS t SET status='running', updated_at=?
    WHERE ${owned} AND id=? AND executor=? AND status='queued' RETURNING *`)
    .get(Date.now(), owner.sessionId, owner.userId, id, worker);
    if (row) claimQueued(owner, id, version, provisional);
    return row && read(row);
  });
}

export function checkpointTask(owner: TaskOwner, id: string, snapshot: Checkpoint, lease?: Lease) {
  if (!ownsAttempt(owner, id, lease)) return false;
  return !!db().prepare(`UPDATE subagent_tasks AS t SET snapshot=?, updated_at=?
    WHERE ${owned} AND id=? AND executor=? AND status='running'`).run(
      JSON.stringify(snapshot), Date.now(), owner.sessionId, owner.userId, id, worker).changes;
}

/** 比较状态再结算，迟到的进度或重复取消无法覆盖已经提交的结果。 */
export function settleTask(owner: TaskOwner, id: string, result: TaskResult, messages?: StoredMessage[], writes?: TaskWrites, lease?: Lease, handoff = false) {
  return tx(() => {
    const saved = db().prepare(`UPDATE subagent_tasks AS t SET status=?, snapshot=?, result=?, updated_at=?
    WHERE ${owned} AND id=? AND executor=? AND status IN ('queued','running')`).run(
    result.status, JSON.stringify({ progress: result.progress, evidence: result.evidence, messages, ...writes }), JSON.stringify(result),
      Date.now(), owner.sessionId, owner.userId, id, worker).changes;
    if (saved) {
      const transfer = finishWorkflow(owner, id, result, lease, handoff);
      // 旧行未关联工作流，沿用原停机移交协议。新行需要父轮已正式移交。
      if (transfer || (handoff && !inspectWorkflowTask(owner, id))) releaseBackground(id);
    }
    return !!saved;
  });
}
