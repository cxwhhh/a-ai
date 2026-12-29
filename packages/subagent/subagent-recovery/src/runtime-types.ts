import type { LLMProvider, ToolCall } from "../../../llm/src/types";
import type { ConversationTraceRecorder } from "../../../conversation-trace/src/recorder";
import type { ApprovalNotice } from "../../../permissions/src/approvals";
import type { Artifact, Session, StoredMessage } from "../../../protocol/src/lib/shared";
import type { Settings, SubagentModelTier } from "../../../protocol/src/lib/settings";
import type { ApprovalRequest, ToolMeta, ToolRegistry } from "../../../tool-runtime/src/types";
import { RETRYABLE_TASK_STATUSES } from "../../subagent-contract/src/progress-blockers";
import { isFileRevision, type FileWriteVerification, type TaskOwner, type TaskRecord } from "./ownership-claim";
import { canSafelyRecoverWrites } from "./write-verification";

/**
 * 子 Agent 运行期共享上下文与基础不变量。
 * 供编排器、单任务执行器、受限工具执行器与工具适配层单向依赖，避免循环引用。
 */
export interface ResearchContext extends TaskOwner {
  provider: LLMProvider;
  /** 可选的子 Agent 维护任务（压缩摘要）专用模型，由调度器绑定容量后注入。 */
  maintenanceProvider?: LLMProvider;
  /** 全局 CoT 思考摘要配置（不经由 capacity.bind 绑定并发槽位，防止与并行子线程死锁）。 */
  reasoningSummary?: { enabled: boolean; provider?: LLMProvider };
  /** 按算力档位或维护任务解析模型与思考强度，留空则沿用 provider。 */
  resolveProvider?(tier: SubagentModelTier): { provider: LLMProvider; contextWindow?: number; model?: string; effort?: Settings["reasoningEffort"] } | undefined;
  /** 按用户指定的模型 ID 与思考强度直接构造 provider（供控制台 1:1 模型选择器使用）。 */
  resolveExplicitModel?(selection: { model: string; effort?: Settings["reasoningEffort"] }): { provider: LLMProvider; contextWindow?: number } | undefined;
  /** 瞬时模型错误（429/5xx/流中断）的指数退避重试参数，默认最多 2 次、500ms 起步、封顶 4000ms。 */
  retryPolicy?: { maxRetries?: number; baseDelayMs?: number; maxDelayMs?: number };
  workspace: string;
  /** 当前主轮次输入 ID，透传给项目工作线程以按轮隔离终端操作。 */
  inputId?: string;
  projectId?: string;
  /** 仅项目总控台派发的一等公民工作线程为 true；非项目子 Agent 保持原有受限策略。 */
  projectWorker?: boolean;
  /** 委派嵌套深度：主对话 0，项目工作线程 1，二级子任务 2。 */
  depth?: number;
  /** 二级派生时的直系父任务 ID，供写锁跳过直系祖先的静态声明并防循环。 */
  parentTaskId?: string;
  /** 二级派生时父任务的有效权限边界，子任务只能维持或收窄，绝不可越权放大。 */
  parentScope?: {
    access: "readonly" | "workspace";
    writeScope?: readonly string[];
    readScope?: readonly string[];
    hosts?: readonly string[];
  };
  signal?: AbortSignal;
  disabled: Record<string, string>;
  registry?: Pick<ToolRegistry, "toolSpecs">;
  session?: Pick<Session, "messages" | "artifacts">;
  contextWindow?: number;
  projectRules?: string;
  trace?: { recorder: ConversationTraceRecorder; step: number };
  confirm?(task: TaskRecord, call: ToolCall, request: ApprovalRequest, signal: AbortSignal,
    onPending?: (notice: ApprovalNotice | undefined) => void, approvalPolicy?: ToolMeta["approvalPolicy"]): Promise<boolean>;
  commandApproval?: Settings["commandApproval"];
  /** 运行期动态解析命令确认模式（优先读取线程覆盖 → 会话覆盖 → 全局设置）。 */
  resolveCommandApproval?(taskId: string): Settings["commandApproval"] | undefined;
  onOutput?(text: string): void;
  /** 让 workspace 子任务直接通过 create_artifact / deploy_app 交付真实网页或应用产物。 */
  emitArtifact?(artifact: Omit<Artifact, "id" | "createdAt">): Artifact;
  /** 由编排器在每次尝试内绑定，等待资源时暂停空闲计时。 */
  acquireCommand?(): Promise<() => void>;
  /** 运行期动态文件写锁，由编排器注入，防止未预声明 writeScope 的并发写冲突。 */
  acquireWriteLock?(filePath: string, includeDescendants?: boolean): () => void;
  /** 项目一级工作线程极克制发起二级派生时由调度器注入，避免 subagent-child 反向依赖编排层。 */
  runDelegation?(call: ToolCall, signal: AbortSignal, parentCallId: string): Promise<import("../../../conversation-trace/src/types").TraceToolResult>;
  /** 项目一级工作线程结束前补收尚未等待的二级异步子任务，防止 finally 直接强杀。 */
  drainDelegations?(): Promise<readonly { taskId: string; status: string; summary?: string; writtenPaths?: string[]; artifactIds?: string[] }[]>;
}

export interface RunningTask extends TaskOwner {
  name: string;
  /** 发起本任务的直系父任务 ID（若为二级派生），用于写锁祖先豁免判断。 */
  parentTaskId?: string;
  stop: AbortController;
  finished: Promise<TaskRecord>;
  /** 静态声明的精确可写文件（用于启动期并发校验）。 */
  writePaths: readonly string[];
  /** 运行期实际持有写入锁的文件/目录键（exact / tree）。 */
  activeWriteLocks?: Set<string>;
  send?(content: string): StoredMessage;
}

export type ChildChat = { messages: StoredMessage[]; pending: StoredMessage[]; save?: () => void };
export type PendingApprovalStore = {
  get(id: string): ApprovalNotice | undefined;
  set(id: string, notice: ApprovalNotice): void;
  delete(id: string): boolean;
};

export const MAX_TOOL_RECEIPT_CHARS = 64_000;

/** 判断任务是否可能改过磁盘文件（包含单文件微调与执行写入尝试）。 */
export const mayHaveWritten = (task: TaskRecord) => isFileRevision(task) || !!task.writeAttempts?.length;

/** 统一的可恢复性判定：终态可重试、线程未被显式暂停，且若动过文件则须非微调并通过逐文件磁盘核验。 */
export const recoverable = (task: TaskRecord, paused: boolean, verifications?: readonly FileWriteVerification[], branched = false) =>
  RETRYABLE_TASK_STATUSES.has(task.status) && !paused && (!branched || !!task.assignment) &&
  (!mayHaveWritten(task) || (!isFileRevision(task) && !!verifications && canSafelyRecoverWrites(verifications)));

/** 取消后立即退出异步等待，调用方随后在 finally 中做流迭代器清理。 */
export async function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
  try { return await Promise.race([work, stopped]); }
  finally { signal.removeEventListener("abort", abort); }
}
