import type { ToolCall } from "../../../llm/src/types";
import type { TraceToolResult } from "../../../conversation-trace/src/types";
import { parseToolArgs } from "../../../agent-loop/src/args";
import { inferStatus, type Artifact } from "../../../protocol/src/lib/shared";
import { resolveToolMeta, type ApprovalRequest } from "../../../tool-runtime/src/types";
import { checkedToolArgs } from "../../../tool-runtime/src/validate";
import { resolvePath } from "../../../workspace/src/access";
import { FILE_TOOLS, resolveRevisionFile, type CapabilityScope } from "../../subagent-guardrails/src/capability-scope";
import type { TaskRecord } from "../../subagent-recovery/src/ownership-claim";
import { ARTIFACT_TOOLS, WRITE_TOOLS } from "../../subagent-contract/src/role-budget";
import type { ResearchContext } from "../../subagent-recovery/src/runtime-types";
import { SubagentRequestError } from "../../subagent-contract/src/task-contract";

export interface ScopedToolAssignment {
  taskId: string;
  confirm(request: ApprovalRequest): Promise<boolean>;
  checkpointFileWrite(path: string, beforeHash: string | null, expectedHash: string): void;
  fileCommitted(path: string): void;
  onArtifact(artifact: Artifact): void;
  onLookup(signature: string): void;
  onOutput(delta: string): void;
}

/**
 * 在子任务的最小安全边界内执行单次工具调用：
 * - 不再注入 factKey，不做跨分支只读互斥拦截；
 * - 写入前通过 acquireWriteLock 申请运行期动态写锁，防止未预声明 writeScope 时的并发覆盖；
 * - 直接透传真实的 emitArtifact / projectId，使网页/应用任务能直接交付右侧产物；
 * - 工作区普通写文件（write_file / edit_file / write_document / make_chart）不再强弹多余确认，
 *   保留 run_command / run_python / http_request / file_op 删除类等高风险操作的用户审批。
 */
export async function executeScopedTool(
  call: ToolCall,
  ctx: ResearchContext,
  scope: CapabilityScope,
  signal: AbortSignal,
  assignment: ScopedToolAssignment,
): Promise<TraceToolResult> {
  const tool = scope.find(call.name);
  if (!tool) {
    return { content: `当前子任务（access=${scope.access}）未开放工具 ${call.name}`, isError: true, status: "denied", errorKind: "blocked" };
  }
  const parsed = parseToolArgs(call.arguments);
  if (!parsed.ok) return { content: parsed.error, isError: true, status: "error", errorKind: "args" };
  let args: Record<string, unknown>;
  try {
    args = checkedToolArgs(tool, parsed.args);
  } catch (error) {
    return { content: String(error), isError: true, status: "error", errorKind: "args" };
  }

  const writing = WRITE_TOOLS.has(call.name);
  const runsExec = call.name === "run_command" || call.name === "run_python";
  const singleFileWrite = call.name === "write_file" || call.name === "edit_file" || call.name === "write_document" || call.name === "make_chart" || call.name === "download_file";
  let file: ReturnType<CapabilityScope["writePath"]> | undefined;
  const releaseLocks: (() => void)[] = [];
  try {
    if (singleFileWrite && typeof args.path === "string") {
      file = scope.writePath(args.path);
      args.path = file.shown;
    } else if (FILE_TOOLS.has(call.name)) {
      file = scope.readPath(args.path as string | undefined);
    }
    const url = call.name === "web_fetch" || call.name === "download_file" || call.name === "http_request"
      ? new URL(String(args.url))
      : undefined;
    if (url) { scope.checkUrl(url); url.hash = ""; }
    const lookup = { ...args };
    if (file) lookup.path = file.full;
    if (url) lookup.url = url.href;
    if (typeof lookup.query === "string") lookup.query = lookup.query.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
    assignment.onLookup(lookupSignature(call.name, lookup));

    // 运行期动态写锁：支持单文件、多目标 writeTargets（file_op / archive / create_artifact）及 exec 级联锁。
    if (ctx.acquireWriteLock) {
      if (file && singleFileWrite) {
        releaseLocks.push(ctx.acquireWriteLock(file.shown, false));
      } else {
        const meta = resolveToolMeta(tool);
        const targets = meta.writeTargets?.(args, { workspace: ctx.workspace, sessionId: ctx.sessionId }) ?? [];
        for (const target of targets) {
          if (typeof target.raw !== "string" || !target.raw.trim()) continue;
          const resolved = resolvePath(ctx.workspace, target.raw, "write");
          if (resolved.inWorkspace) releaseLocks.push(ctx.acquireWriteLock(resolved.shown, Boolean(target.includeDescendants)));
        }
      }
    }
  } catch (error) {
    while (releaseLocks.length) releaseLocks.pop()!();
    const status = error instanceof SubagentRequestError && error.status === 409 ? "skipped" : "denied";
    return { content: (error as Error).message, isError: true, status, errorKind: "blocked" };
  }

  try {
    signal.throwIfAborted();
    if (ARTIFACT_TOOLS.has(call.name) && !ctx.emitArtifact) {
      return { content: "当前执行环境未挂载产物面板通道，请使用 write_file 直接保存文件", isError: true, status: "denied", errorKind: "blocked" };
    }
    const result = await tool.run(args, {
      contextWindow: ctx.contextWindow,
      disabledTools: scope.workerDisabled ?? ctx.disabled,
      sessionId: ctx.sessionId,
      inputId: ctx.inputId,
      userId: ctx.userId,
      projectId: ctx.projectId,
      workspace: ctx.workspace,
      signal,
      readPath: scope.readPath,
      checkWebUrl: scope.checkUrl,
      writePath: writing || runsExec ? scope.writePath : undefined,
      checkpointFileWrite: writing || runsExec ? assignment.checkpointFileWrite : undefined,
      fileCommitted: runsExec ? assignment.fileCommitted : undefined,
      onOutput: assignment.onOutput,
      emitArtifact: (artifact) => {
        if (!ctx.emitArtifact) throw new Error("当前环境不支持直接展示产物");
        const saved = ctx.emitArtifact(artifact);
        assignment.onArtifact(saved);
        return saved;
      },
      confirm: assignment.confirm,
    });
    signal.throwIfAborted();
    const facts = result.status ? { status: result.status, errorKind: result.errorKind } : inferStatus(result.content);
    return { content: result.content, isError: facts.status !== "ok", ...facts };
  } catch (error) {
    return {
      content: signal.aborted ? "子任务已停止" : String(error),
      isError: true,
      status: signal.aborted ? "cancelled" : "error",
      errorKind: "tool",
    };
  } finally {
    while (releaseLocks.length) releaseLocks.pop()!();
  }
}

/** 只从工具返回的结构化状态提取验证回执。 */
export function codeOutcome(content: string) {
  try {
    const { exitCode, timedOut } = JSON.parse(content) as Record<string, unknown>;
    if (typeof exitCode === "number" && (timedOut === undefined || typeof timedOut === "boolean")) {
      return { exitCode, timedOut: Boolean(timedOut) };
    }
    if (exitCode === null && typeof timedOut === "boolean") return { exitCode, timedOut };
  } catch { /* 非结构化输出不含退出码。 */ }
}

/** 以已成功读取或修改过的路径为准，用户提供的路径只用于选择该线程的文件。 */
export function referencedRevisionFile(workspace: string, requested: string, prior: TaskRecord) {
  let file;
  try { file = resolveRevisionFile(workspace, requested); }
  catch { throw new SubagentRequestError("只支持微调当前对话中存在的 UTF-8 普通文本文件（最大 1 MB）", 403); }
  const calls = new Map<string, ToolCall>();
  for (const message of prior.messages ?? []) {
    for (const call of message.toolCalls ?? []) calls.set(call.id, call);
    if (message.role !== "tool" || !message.toolCallId) continue;
    const call = calls.get(message.toolCallId);
    calls.delete(message.toolCallId);
    if (!call || message.status !== "ok" || message.isError || !["read_file", "read_document", "write_file", "edit_file"].includes(call.name)) continue;
    const args = parseToolArgs(call.arguments);
    if (!args.ok || typeof args.args.path !== "string") continue;
    try { if (resolvePath(workspace, args.args.path, "read").full === file.full) return file; }
    catch { /* 历史文件可能已移动。 */ }
  }
  throw new SubagentRequestError("选择此子 Agent 已成功读取或修改的文件", 403);
}

/** 调用 ID 和展示说明可以变化，真正的工具参数才决定是否是同一操作。 */
export function lookupSignature(name: string, args: Record<string, unknown>) {
  const entries = Object.entries(args).filter(([key]) => key !== "purpose");
  entries.sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify([name, entries]);
}

/** 工具原始 JSON 留在轨迹。子任务看到可引用的正文和对应页首偏移。 */
export function documentExcerpt(raw: string, offset: unknown) {
  try {
    const page = JSON.parse(raw) as { content?: unknown; totalChars?: unknown };
    if (typeof page.content !== "string") return;
    // read_document 已按模型窗口分页，保留整页才能让下一段的偏移与实际读取量一致。
    const text = page.content;
    const start = typeof offset === "number" ? Math.max(0, Math.floor(offset)) : 0;
    const nextOffset = start + text.length;
    return { text, next: text.length && typeof page.totalChars === "number" && nextOffset < page.totalChars
      ? `\n（文档下一段使用 offset=${nextOffset} 继续读取。）` : "" };
  } catch { return undefined; }
}

/** 提取工具证据的来源标识；FILE_TOOLS 严守路径语义。 */
export function resultSource(call: ToolCall, content: string) {
  try {
    const value = JSON.parse(content);
    if (typeof value?.url === "string") return value.url.slice(0, 500);
    if (typeof value?.path === "string") return value.path.slice(0, 500);
  } catch { /* 文本工具结果使用调用指向。 */ }
  const parsed = parseToolArgs(call.arguments);
  const args = parsed.ok ? parsed.args : {};
  if (FILE_TOOLS.has(call.name)) return String(args.path ?? ".").slice(0, 500);
  return String(args.path ?? args.url ?? args.query ?? args.pattern ?? call.name).slice(0, 500);
}
