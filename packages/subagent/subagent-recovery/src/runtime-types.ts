import type { ChatMessage, LLMProvider, ToolCall } from "../../../llm/src/types";
import type { ConversationTraceRecorder } from "../../../conversation-trace/src/recorder";
import type { ApprovalNotice } from "../../../permissions/src/approvals";
import type { Session, StoredMessage } from "../../../protocol/src/lib/shared";
import type { Settings } from "../../../protocol/src/lib/settings";
import type { ApprovalRequest, ToolMeta, ToolRegistry } from "../../../tool-runtime/src/types";
import { RETRYABLE_TASK_STATUSES } from "../../subagent-contract/src/progress-blockers";
import { isFileRevision, type FileWriteVerification, type TaskOwner, type TaskRecord } from "./ownership-claim";
import { canSafelyRecoverWrites } from "./write-verification";

/**
 * 子 Agent 运行期共享上下文与基础不变量。
 * 拆成独立轻量模块，供编排器、单任务执行器、受限工具执行器与工具适配层单向依赖，避免循环引用。
 */
export interface ResearchContext extends TaskOwner {
  provider: LLMProvider;
  /** 可选的子 Agent 维护任务（压缩与收尾复核）专用模型，由调度器在绑定容量后注入。 */
  maintenanceProvider?: LLMProvider;
  /** 按子 Agent 角色或维护任务动态解析模型与上下文窗口，留空则沿用 provider。 */
  resolveProvider?(role: import("../../subagent-contract/src/role-budget").SubagentRole | "maintenance"): { provider: LLMProvider; contextWindow?: number } | undefined;
  /** 瞬时模型错误（429/5xx/流中断）的指数退避重试参数，默认最多 2 次、500ms 起步、封顶 4000ms。 */
  retryPolicy?: { maxRetries?: number; baseDelayMs?: number; maxDelayMs?: number };
  workspace: string;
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
  onOutput?(text: string): void;
  /** 由编排器在每次尝试内绑定，等待资源时暂停空闲计时。 */
  acquireCommand?(): Promise<() => void>;
  /** 只读阶段消费者的提交屏障。上游版本变化时禁止把旧输入派生的事实交给下游。 */
  validateStage?(signal: AbortSignal): Promise<boolean | {
    inherited: ReturnType<typeof import("../../subagent-guardrails/src/context-boundary").selectContext>;
    verifyFile?(signal: AbortSignal): Promise<boolean>;
  }>;
  collaboration?: {
    pending(): string;
    /** 固定联调事件独立于模型信箱。每次只跨越一个版本边界。 */
    sync?(action: "ready" | "failed" | "next", signal: AbortSignal): Promise<"READY" | "FAIL" | "FIXED" | "PASS" | "STOP">;
    exchange(args: Record<string, unknown>, signal: AbortSignal): Promise<string>;
    fact(value: import("../../subagent-contract/src/result-contract").VerifiedFact): void;
    file(path: string, version: string): void;
  };
}

export interface RunningTask extends TaskOwner {
  name: string;
  stop: AbortController;
  finished: Promise<TaskRecord>;
  writePaths: readonly string[];
  send?(content: string): StoredMessage;
  /** 仅排队尝试开放。领取后运行句柄替换，不能再改已交给模型的输入。 */
  replan?(ids: string[], replacement?: string): void;
}

export type ChildChat = { messages: StoredMessage[]; pending: StoredMessage[]; save?: () => void };
export type ChildToolMessage = ChatMessage & Pick<StoredMessage, "createdAt" | "durationMs" | "status" | "isError" | "errorKind">;

/** 待审批状态表接口，由编排器持有内存 Map、单任务执行器写入并清理。 */
export interface PendingApprovalStore {
  get(id: string): ApprovalNotice | undefined;
  set(id: string, notice: ApprovalNotice): void;
  delete(id: string): boolean;
}

/** 跨分支只读去重认领接口，供 subagent-child 解耦消费，避免反向依赖 subagent-orchestration。 */
export interface DelegatedLookupClaimer {
  claim(signature: string, taskId: string): boolean;
}

export const MAX_TOOL_RECEIPT_CHARS = 24_000;

/** 判断任务是否可能改过磁盘文件（包含单文件微调与多文件执行分支的写入尝试）。 */
export const mayHaveWritten = (task: TaskRecord) => isFileRevision(task) || !!task.writeAttempts?.length;

/** 统一的可恢复性判定：终态可重试、线程未被显式暂停，且若动过文件则须非微调并通过逐文件磁盘核验。 */
// 缺少分工记录的旧任务无法证明分叉后的重试归属。新任务以独立的重试键恢复原契约，
// 仍须核对整条线程的暂停状态、运行占用及已写文件，不能把续聊结果当作原任务交付。
export const recoverable = (task: TaskRecord, paused: boolean, verifications?: readonly FileWriteVerification[], branched = false) =>
  RETRYABLE_TASK_STATUSES.has(task.status) && !task.assignment?.feedback && !paused && (!branched || !!task.assignment) &&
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
