import type { StoredMessage, ToolStatus } from "../../../protocol/src/lib/shared";
import type { TaskProgress, TerminalTaskStatus } from "./progress-blockers";

export interface Evidence {
  id: string;
  kind: "tool" | "message" | "artifact";
  source: string;
  tool?: string;
  childStep?: number;
  callId?: string;
  traceId?: string;
  factKey?: string;
}

export interface VerifiedFact {
  key: string;
  value: string;
  evidenceIds: string[];
  quote: string;
}

export interface AcceptanceResult {
  criterion: string;
  met: boolean;
  evidenceIds: string[];
}

export interface TaskVerification {
  command: string;
  exitCode: number | null;
  timedOut: boolean;
}

export interface TaskResult {
  status: TerminalTaskStatus;
  summary: string;
  evidence: Evidence[];
  unresolved: string[];
  progress: TaskProgress;
  /** 本任务实际落盘的文件路径（客观采集，不依赖模型自报）。 */
  writtenPaths?: string[];
  /** 本任务通过 create_artifact / deploy_app 直接交付的右侧产物 ID。 */
  artifactIds?: string[];
  /** 本任务执行的命令/脚本与真实退出码。 */
  verification?: TaskVerification[];
  /** 用户在运行期间直接发给这个分支的内容，随结算结果交给父轮。 */
  dialogue?: { messages: string[]; reply?: string; unanswered: number };
  /** 历史兼容字段（旧记录读取用，V2 不再强制生成或校验）。 */
  acceptance?: AcceptanceResult[];
  facts?: VerifiedFact[];
  omittedFactKeys?: string[];
}

export const MAX_SUMMARY_CHARS = 16_000;

/** 剥离模型思维链标签并保留完整正文，不再强行截断或转写为 JSON。 */
export function cleanSubagentSummary(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim().slice(0, MAX_SUMMARY_CHARS);
}

/** 从模型回复中提取 JSON 对象正文（供压缩摘要等内部结构化步骤使用）。 */
export function unwrapJsonOutput(text: string): string {
  const stripped = text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  if (stripped.startsWith("{") && stripped.endsWith("}")) return stripped;
  const fenced = /```(?:json)?[ \t]*(?:\r?\n)?([\s\S]*?)```/i.exec(stripped);
  if (fenced) return fenced[1].trim();
  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");
  if (start >= 0 && end > start) return stripped.slice(start, end + 1);
  return stripped;
}

/** 只有成功正文回执能支持旧证据回读。 */
export function savedToolExcerpts(messages: readonly StoredMessage[] = []) {
  const excerpts = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== "tool" || message.isError) continue;
    const proof = /^\[(E\d+\.\d+)\]\n([\s\S]*)/.exec(message.content);
    if (proof) excerpts.set(proof[1], proof[2].split("\n（文档下一段", 1)[0]);
  }
  return excerpts;
}

export function resultToolStatus(status: TerminalTaskStatus): ToolStatus {
  if (status === "completed") return "ok";
  if (status === "cancelled") return "cancelled";
  if (status === "timed-out") return "timeout";
  if (status === "partial" || status === "interrupted") return "unknown";
  if (status === "blocked") return "skipped";
  return "error";
}

/** 保留可读正文和客观交付元数据，供任务 API 与前端展示。 */
export function formatTaskResult(id: string, result: TaskResult) {
  const sections = [result.summary || "子 Agent 暂无结论。"];
  if (result.writtenPaths?.length) sections.push(`已写入文件：${result.writtenPaths.join("、")}`);
  if (result.artifactIds?.length) sections.push(`已交付产物 ID：${result.artifactIds.join("、")}`);
  if (result.verification?.length) {
    const lines = result.verification.map((v) => `- ${v.command} → ${v.timedOut ? "超时" : `退出码 ${v.exitCode ?? "未知"}`}`);
    sections.push(`执行验证：\n${lines.join("\n")}`);
  }
  const meta = {
    taskId: id,
    status: result.status,
    writtenPaths: result.writtenPaths,
    artifactIds: result.artifactIds,
    verification: result.verification,
    unresolved: result.unresolved,
    blockers: result.progress.blockers,
  };
  return `${sections.join("\n\n")}\n\n---\n\`\`\`json\n${JSON.stringify(meta)}\n\`\`\``;
}
