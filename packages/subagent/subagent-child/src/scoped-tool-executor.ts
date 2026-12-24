import type { ToolCall, ToolSpec } from "../../../llm/src/types";
import type { TraceToolResult } from "../../../conversation-trace/src/types";
import { parseToolArgs } from "../../../agent-loop/src/args";
import { inferStatus } from "../../../protocol/src/lib/shared";
import type { ApprovalRequest } from "../../../tool-runtime/src/types";
import { checkArgs } from "../../../tool-runtime/src/validate";
import { resolvePath } from "../../../workspace/src/access";
import { readFileHash } from "../../../workspace/src/file-fingerprint";
import { FILE_TOOLS, resolveRevisionFile, type CapabilityScope } from "../../subagent-guardrails/src/capability-scope";
import type { TaskRecord } from "../../subagent-recovery/src/ownership-claim";
import { WRITE_TOOLS } from "../../subagent-contract/src/role-budget";
import { MAX_TOOL_RECEIPT_CHARS, type DelegatedLookupClaimer, type ResearchContext } from "../../subagent-recovery/src/runtime-types";
import { SubagentRequestError } from "../../subagent-contract/src/task-contract";

/** 当子任务声明了负责的 factKeys 时，要求每次工具调用标注其所属 factKey，防止跨事实混用证据。 */
export function scopedToolSpecs(specs: ToolSpec[], keys: string[]) {
  if (!keys.length) return specs;
  return specs.map((spec): ToolSpec => ({
    ...spec,
    parameters: {
      ...spec.parameters,
      properties: { ...spec.parameters.properties, factKey: { type: "string", enum: keys } },
      required: [...(spec.parameters.required ?? []), "factKey"],
    },
  }));
}

export interface ScopedToolAssignment {
  taskId: string;
  role: TaskRecord["role"];
  factKey?: string;
  facts: string[];
  lookups?: DelegatedLookupClaimer;
  confirm(request: ApprovalRequest): Promise<boolean>;
  checkpointFileWrite(path: string, beforeHash: string | null, expectedHash: string): void;
  fileCommitted(path: string): void;
  onLookup(signature: string): void;
  onOutput(delta: string): void;
}

/**
 * 在子任务的权限边界内执行单次工具调用：
 * 1. 参数校验 + 读写路径/URL 范围审查；
 * 2. 跨分支只读去重认领（implementation 分支共享头文件不做只读互斥）；
 * 3. 写入前取磁盘指纹 + 审批确认 + 写前 CAS 校验，防止审批后文件被外部改写。
 */
export async function executeScopedTool(
  call: ToolCall,
  ctx: ResearchContext,
  scope: CapabilityScope,
  signal: AbortSignal,
  assignment: ScopedToolAssignment,
): Promise<TraceToolResult> {
  const tool = scope.find(call.name);
  if (!tool) return { content: "当前子任务未获准使用此工具", isError: true, status: "denied", errorKind: "blocked" };
  const parsed = parseToolArgs(call.arguments);
  if (!parsed.ok) return { content: parsed.error, isError: true, status: "error", errorKind: "args" };
  if (assignment.facts.length && (!assignment.factKey || !assignment.facts.includes(assignment.factKey))) {
    return { content: "此事实没有分配给当前子任务", isError: true, status: "denied", errorKind: "blocked" };
  }
  let args;
  try {
    const { factKey: _factKey, ...toolArgs } = parsed.args;
    args = checkArgs(tool.spec, toolArgs, { strict: WRITE_TOOLS.has(call.name) || call.name === "run_python" || call.name === "run_command" });
  } catch (error) {
    return { content: String(error), isError: true, status: "error", errorKind: "args" };
  }
  const writing = WRITE_TOOLS.has(call.name);
  let file: ReturnType<CapabilityScope["writePath"]> | undefined;
  try {
    file = writing ? scope.writePath(String(args.path))
      : FILE_TOOLS.has(call.name) ? scope.readPath(args.path as string | undefined) : undefined;
    if (WRITE_TOOLS.has(call.name) && file) args.path = file.shown;
    const url = call.name === "web_fetch" ? new URL(String(args.url)) : undefined;
    if (url) { scope.checkUrl(url); url.hash = ""; }
    const lookup = { ...args };
    if (file) lookup.path = file.full;
    if (url) lookup.url = url.href;
    if (typeof lookup.query === "string") lookup.query = lookup.query.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
    const signature = lookupSignature(call.name, lookup);
    assignment.onLookup(signature);
    // 同一原文可能包含不同的事实。各分支在自己的路径或网址范围内读取，证据按所属事实登记。
    // implementation 分支并行开发不同模块时天然需要共享读取公共头文件/配置，不做跨分支只读互斥拦截。
    const sourceRead = call.name === "read_file" || call.name === "read_document" || call.name === "web_fetch";
    const claimKey = sourceRead && assignment.factKey ? JSON.stringify([signature, assignment.factKey]) : signature;
    if (assignment.lookups && assignment.role !== "implementation" && !WRITE_TOOLS.has(call.name) && call.name !== "run_python" && call.name !== "run_command" && !assignment.lookups.claim(claimKey, assignment.taskId)) {
      return { content: "同一分工中已有其他子任务负责同一查询，请按当前分工推进", isError: true, status: "skipped", errorKind: "dependency" };
    }
  } catch (error) {
    return { content: String(error), isError: true, status: "denied", errorKind: "blocked" };
  }
  try {
    signal.throwIfAborted();
    let approvedVersion: string | null | undefined;
    if (writing && file) {
      approvedVersion = await readFileHash(file.full, signal);
      const action = call.name === "edit_file" ? "局部编辑" : approvedVersion === null ? "创建文件" : "替换文件";
      const allowed = await assignment.confirm({ command: `${action} ${file.shown}`,
        reason: `子 Agent 请求执行 ${call.name}。${typeof args.purpose === "string" ? args.purpose.slice(0, 300) : ""}`, readonly: false });
      if (!allowed) return { content: "此文件操作未获批准", isError: true, status: "denied", errorKind: "blocked" };
      signal.throwIfAborted();
    }
    const command = call.name === "run_command";
    const result = await tool.run(args, {
      sessionId: ctx.sessionId, userId: ctx.userId, workspace: ctx.workspace, signal,
      readPath: scope.readPath, checkWebUrl: scope.checkUrl,
      writePath: writing || command ? scope.writePath : undefined,
      checkpointFileWrite: writing ? ((path, before, expected) => {
        if (before !== approvedVersion) throw new Error("文件在审批后发生变化，请重新读取并申请确认");
        assignment.checkpointFileWrite(path, before, expected);
      }) : command ? assignment.checkpointFileWrite : undefined,
      fileCommitted: command ? assignment.fileCommitted : undefined,
      isolatedCommand: command ? { inputs: scope.commandInputs, ownedFiles: scope.writablePaths } : undefined,
      isolatedPython: call.name === "run_python" ? { inputs: scope.pythonInputs, optionalOutputs: scope.writablePaths } : undefined,
      onOutput: assignment.onOutput,
      emitArtifact: () => { throw new Error("子 Agent 没有写入产物的权限"); },
      confirm: assignment.confirm,
    });
    signal.throwIfAborted();
    const facts = result.status ? { status: result.status, errorKind: result.errorKind } : inferStatus(result.content);
    return { content: result.content, isError: facts.status !== "ok", ...facts };
  } catch (error) {
    return { content: signal.aborted ? "子任务已停止" : String(error), isError: true,
      status: signal.aborted ? "cancelled" : "error", errorKind: "tool" };
  }
}

/** 只从工具返回的结构化状态提取验证回执，模型正文和命令输出中的文字都不参与判定。 */
export function codeOutcome(content: string) {
  try {
    const { exitCode, timedOut } = JSON.parse(content) as Record<string, unknown>;
    if (typeof exitCode === "number" && (timedOut === undefined || typeof timedOut === "boolean")) {
      return { exitCode, timedOut: Boolean(timedOut) };
    }
    if (exitCode === null && typeof timedOut === "boolean") return { exitCode, timedOut };
  } catch { /* 工具被拒绝或未启动时没有测试结论。 */ }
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
    catch { /* 历史文件可能已移动，继续检查其它引用。 */ }
  }
  throw new SubagentRequestError("选择此子 Agent 已成功读取或修改的文件", 403);
}

/** 调用 ID 和展示说明可以变化，真正的工具参数才决定是否是同一操作。 */
export function lookupSignature(name: string, args: Record<string, unknown>) {
  const entries = Object.entries(args).filter(([key]) => key !== "purpose" && key !== "factKey");
  entries.sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify([name, entries]);
}

/** 工具原始 JSON 留在轨迹。子任务看到可引用的正文和对应页首偏移，截短段落时不会跳过中间内容。 */
export function documentExcerpt(raw: string, offset: unknown) {
  try {
    const page = JSON.parse(raw) as { content?: unknown; totalChars?: unknown };
    if (typeof page.content !== "string") return;
    const text = page.content.slice(0, MAX_TOOL_RECEIPT_CHARS);
    const start = typeof offset === "number" ? Math.max(0, Math.floor(offset)) : 0;
    const nextOffset = start + text.length;
    return { text, next: text.length && typeof page.totalChars === "number" && nextOffset < page.totalChars
      ? `\n（文档下一段使用 offset=${nextOffset} 继续读取。）` : "" };
  } catch { return undefined; }
}

/** 提取工具证据的来源标识；FILE_TOOLS 严守路径语义，不把搜索模式 pattern 混入 source。 */
export function resultSource(call: ToolCall, content: string) {
  try {
    const value = JSON.parse(content);
    if (typeof value?.url === "string") return value.url.slice(0, 500);
    if (typeof value?.path === "string") return value.path.slice(0, 500);
  } catch { /* 文本工具结果使用调用的指向。 */ }
  const parsed = parseToolArgs(call.arguments);
  const args = parsed.ok ? parsed.args : {};
  // FILE_TOOLS（如 grep/glob/list_files）未传 path 时实际搜索范围为工作区根目录 "."，不能把 pattern 当路径存进 source。
  if (FILE_TOOLS.has(call.name)) return String(args.path ?? ".").slice(0, 500);
  return String(args.path ?? args.url ?? args.query ?? args.pattern ?? call.name).slice(0, 500);
}
