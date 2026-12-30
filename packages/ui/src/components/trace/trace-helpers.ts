import type { StoredMessage, ToolStatus } from "../../../../protocol/src/lib/shared";
import { displayReasoning } from "../../../../protocol/src/lib/reasoning";
import { estimateTokens } from "../../../../protocol/src/lib/tokens";
import { PLAN_MARK } from "../../../../protocol/src/plan";
import type { ToolCall } from "../../../../llm/src/types";

export type TraceRecord = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** run 进行中 · done 成功 · err 失败（红色）· skip 没有执行（拒绝、取消、跳过：灰色，不算出错） */
export type RowState = "run" | "done" | "err" | "skip";

/** 工具状态 → 行的样式。结果不确定（unknown）按失败显示：可能改了东西，要用户注意 */
export function rowState(s: ToolStatus): RowState {
  return s === "ok" || s === "running" ? "done" : s === "denied" || s === "cancelled" || s === "skipped" ? "skip" : "err";
}

export const str = (v: unknown) => (v === undefined || v === null ? "" : String(v));
export const firstLine = (s: string) => s.split("\n").find((l) => l.trim())?.trim() ?? "";
export const fmtBytes = (n: number) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`);
export const sec = (ms: number) => (ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`);
export const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + "…" : s);

export const isPlan = (t: string) => t.trimStart().startsWith(PLAN_MARK);

/** 第一步的规划：去掉标记并转成加粗标签的 Markdown 列表。 */
export function planMd(t: string) {
  const lines = t.trimStart().slice(PLAN_MARK.length).split("\n").map((l) => l.trim()).filter(Boolean);
  return "**规划**\n\n" + lines.map((l) => "- " + l.replace(/^[-*]\s*/, "").replace(/^([^：:]{1,6})[：:]/, "**$1**：")).join("\n");
}

export const failedCmd = (r: TraceRecord) => r.status !== "running" && !!(r.denied || r.timedOut || r.signal || r.exitCode !== 0);

export function cmdStatus(r: TraceRecord) {
  if (r.denied) return "已拒绝";
  if (r.status === "cancelled") return "已停止";
  if (r.error) return firstLine(str(r.error));
  if (r.timedOut) return "超时";
  if (r.signal) return `被结束（${str(r.signal)}）`;
  return r.exitCode === 0 ? "成功" : `退出码 ${str(r.exitCode)}`;
}

export function lastNonEmptyLine(s: string) {
  const lines = s.split(/\r?\n|\r/);
  for (let i = lines.length - 1; i >= 0; i--) if (lines[i].trim()) return lines[i].trim().slice(0, 120);
  return "";
}

/** 这个工具的代码是什么语言：写文件看扩展名，run_python 是 Python，run_command 是 Bash */
export function codeLang(name: string, a: Record<string, unknown>) {
  if (name === "run_python") return "python";
  if (name === "run_command") return "bash";
  return str(a.path);
}

/** 参数里某个字段的语言：stdout / stderr / 报错是纯文本，其余的跟着工具的语言走 */
export function fieldLang(key: string, lang?: string) {
  if (/^(stdout|stderr|output|error|traceback|message)$/i.test(key)) return "plaintext";
  if (key === "content" || key === "code" || key === "command" || key === "preview" || key.endsWith("_string")) return lang;
  return "plaintext";
}

/** 剥离子 Agent 成功工具回执开头的证据编号前缀（如 "[E1.2]\n"），使 JSON 解析与结果展示兼容子/父双端。 */
export function stripEvidencePrefix(s: string): string {
  return s.replace(/^\[E\d+\.\d+\]\r?\n/, "");
}

export function parse(s: string): TraceRecord {
  try {
    const v = JSON.parse(stripEvidencePrefix(s));
    return v && typeof v === "object" ? v : { value: v };
  } catch {
    return {};
  }
}

/**
 * 解析“还没生成完”的 JSON 参数，例如 {"path": "index.html", "content": "<html>\n<bo
 * 完整的直接 JSON.parse；不完整时用正则取出每个字符串字段（最后一个字段可以没有结尾引号）。
 */
export function parsePartial(s: string): TraceRecord {
  const whole = parse(s);
  if (Object.keys(whole).length) return whole;
  const out: TraceRecord = {};
  const re = /"(\w+)"\s*:\s*"((?:[^"\\]|\\.)*)("?)/g;
  for (let m; (m = re.exec(s)); ) {
    // 末尾可能停在半个转义符上（如 \ 或 \u12），先去掉再解码
    const raw = m[3] ? m[2] : m[2].replace(/\\(u[0-9a-fA-F]{0,3})?$/, "");
    try {
      out[m[1]] = JSON.parse(`"${raw}"`);
    } catch {
      out[m[1]] = raw;
    }
  }
  return out;
}

/** 思考行的单行预览：思考中显示最新一行，完成后显示第一行。 */
export function thoughtLine(s: string, live: boolean) {
  const lines = s.split("\n").map((l) => l.trim()).filter(Boolean);
  return (live ? lines[lines.length - 1] : lines[0]) ?? "";
}

/** 完成后的一行摘要：说清楚“这一轮做了什么” */
export function summarize(
  assistants: StoredMessage[],
  calls: ToolCall[],
  failed: number,
  getLabel: (name: string) => string | undefined,
) {
  if (!calls.length) {
    const ms = assistants.reduce((n, a) => n + (a.reasoningMs ?? 0), 0);
    return ms ? `思考了 ${sec(ms)}` : "直接回答";
  }
  const labels = [...new Set(calls.map((c) => getLabel(c.name) ?? c.name))];
  const shown = labels.slice(0, 4).join("、") + (labels.length > 4 ? ` 等 ${labels.length} 类` : "");
  return `${shown}，共 ${calls.length} 次操作${failed ? `，${failed} 次失败` : ""}`;
}

/** 运行中的标题行：显示“此刻真正在发生什么” */
export function currentPhase(
  assistants: StoredMessage[],
  calls: ToolCall[],
  results: Map<string, StoredMessage>,
  running: Record<string, number>,
  getRunVerb: (name: string) => string | undefined,
) {
  const toolPhrase = (name: string, args: string) => {
    const a = parsePartial(args);
    const target = str(a.path ?? a.title ?? a.expression ?? a.url ?? a.query ?? a.pattern ?? (a.command ? `$ ${firstLine(str(a.command))}` : a.code ? firstLine(str(a.code)) : ""));
    return `${getRunVerb(name) ?? `正在调用 ${name}`}${target ? ` ${target}` : ""}`;
  };
  const runningCall = calls.find((c) => running[c.id] && !results.has(c.id));
  if (runningCall) return toolPhrase(runningCall.name, runningCall.arguments);

  const a = assistants[assistants.length - 1];
  const modelLive = a && a.durationMs === undefined;
  const draft = modelLive ? a.drafts?.filter(Boolean).at(-1) : undefined;
  if (draft?.name) return toolPhrase(draft.name, draft.arguments);
  if (modelLive && !a.content) {
    if (a.reasoningSummary?.trim()) return thoughtLine(a.reasoningSummary, true);
    if (a.reasoningFormat === "raw" && a.reasoningSummarySource !== "passthrough") return "正在提炼思考要点…";
    if (a.reasoning) return thoughtLine(a.reasoning, true);
  }

  const lastThought = [...assistants].reverse().map((x) => displayReasoning(x)).find((t) => t.trim());
  if (lastThought) return thoughtLine(lastThought, true);
  return modelLive && a.content ? "正在回答" : "正在思考";
}

/** 去除单行思考摘要中的 Markdown 修饰符并截短，供顶部状态栏紧凑展示。 */
export function stripMarkdownLine(s: string, maxChars = 88): string {
  const cleaned = s
    .replace(/^\s*(?:[-*+•]|\d+\.)\s+/, "")
    .replace(/^\s*#{1,6}\s+/, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1)}…` : cleaned;
}

/** 英文版运行状态标题：思考态极简显示 "Thinking…"，工具态简洁显示英文动词与目标，避免与下方预览或盒内内容重复。 */
export function currentPhaseEn(
  assistants: StoredMessage[],
  calls: ToolCall[],
  results: Map<string, StoredMessage>,
  running: Record<string, number>,
  getEnRunVerb: (name: string) => string | undefined,
): string {
  const toolPhrase = (name: string, args: string) => {
    const a = parsePartial(args);
    const target = str(a.path ?? a.title ?? a.expression ?? a.url ?? a.query ?? a.pattern ?? (a.command ? `$ ${firstLine(str(a.command))}` : a.code ? firstLine(str(a.code)) : ""));
    return `${getEnRunVerb(name) ?? `Calling ${name}`}${target ? ` ${target}` : ""}`;
  };
  const runningCall = calls.find((c) => running[c.id] && !results.has(c.id));
  if (runningCall) return toolPhrase(runningCall.name, runningCall.arguments);

  const a = assistants[assistants.length - 1];
  const modelLive = a && a.durationMs === undefined;
  const draft = modelLive ? a.drafts?.filter(Boolean).at(-1) : undefined;
  if (draft?.name) return toolPhrase(draft.name, draft.arguments);
  const trimmedContent = a?.content?.trim() ?? "";
  if (modelLive && trimmedContent) {
    return isPlan(a.content) ? "Planning…" : "Writing response…";
  }
  return "Thinking…";
}

/** 提取实时思考预览的末尾 N 行，保证收起态预览始终跟随最新进展而非卡在开头。 */
export function latestThoughtPreview(text: string, maxLines = 3): string {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return "";
  return lines.slice(-maxLines).join("\n");
}

/** 格式化顶部总控栏耗时（如 live: "4.2s" / done: "42s" / "2m 15s"）。 */
export function fmtWorkedDuration(seconds: number, live = false): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  if (safe < 60) {
    return live ? `${safe.toFixed(1)}s` : `${Math.max(1, Math.round(safe))}s`;
  }
  const totalSec = Math.floor(safe);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return s > 0 ? `${m}m ${s}s` : `${m}m`;
}

/** 英文版完成态自然计数汇总（对标图一：如 "Edited 3 files, ran 4 commands"）。 */
export function summarizeEn(
  assistants: StoredMessage[],
  calls: ToolCall[],
  failed: number,
  getEnLabel: (name: string) => string | undefined,
  fixes = 0,
): string {
  if (!calls.length) {
    const ms = assistants.reduce((n, a) => n + (a.reasoningMs ?? 0), 0);
    return ms ? `Thought for ${sec(ms)}` : "Thought";
  }

  const bucketCount = new Map<string, number>();
  const bump = (key: string) => bucketCount.set(key, (bucketCount.get(key) ?? 0) + 1);
  const otherCounts = new Map<string, number>();

  for (const c of calls) {
    if (c.name === "edit_file" || c.name === "write_file" || c.name === "write_document") bump("edited");
    else if (c.name === "read_file" || c.name === "read_document") bump("read");
    else if (c.name === "list_files" || c.name === "glob") bump("explored");
    else if (c.name === "grep" || c.name === "web_search" || c.name === "web_fetch") bump("searched");
    else if (c.name === "run_command" || c.name === "run_python") bump("ran");
    else if (c.name === "load_skill") bump("skill");
    else if (c.name === "delegate_tasks" || c.name === "research") bump("delegated");
    else if (c.name === "create_artifact") bump("artifact");
    else if (c.name === "deploy_app") bump("deployed");
    else {
      const label = (getEnLabel(c.name) ?? c.name).toLowerCase();
      otherCounts.set(label, (otherCounts.get(label) ?? 0) + 1);
    }
  }

  const phraseOf = (key: string, n: number): string => {
    switch (key) {
      case "edited": return `edited ${n} ${n === 1 ? "file" : "files"}`;
      case "read": return `read ${n} ${n === 1 ? "file" : "files"}`;
      case "explored": return `explored ${n} ${n === 1 ? "path" : "paths"}`;
      case "searched": return `searched ${n} ${n === 1 ? "time" : "times"}`;
      case "ran": return `ran ${n} ${n === 1 ? "command" : "commands"}`;
      case "skill": return `loaded ${n} ${n === 1 ? "skill" : "skills"}`;
      case "delegated": return `delegated ${n} ${n === 1 ? "task" : "tasks"}`;
      case "artifact": return `created ${n} ${n === 1 ? "artifact" : "artifacts"}`;
      case "deployed": return `deployed ${n} ${n === 1 ? "app" : "apps"}`;
      default: return n === 1 ? key : `${key} ×${n}`;
    }
  };

  const parts: string[] = [];
  for (const [key, n] of bucketCount) parts.push(phraseOf(key, n));
  for (const [label, n] of otherCounts) parts.push(phraseOf(label, n));

  const shown = parts.slice(0, 3);
  if (parts.length > 3) shown.push(`+${parts.length - 3} more`);
  const rawSummary = shown.join(", ");
  const headline = rawSummary ? rawSummary[0].toUpperCase() + rawSummary.slice(1) : `${calls.length} actions`;
  const failPart = failed ? `, ${failed} failed` : "";
  const fixPart = fixes ? `, ${fixes} fix ${fixes === 1 ? "round" : "rounds"}` : "";
  return `${headline}${failPart}${fixPart}`;
}

export interface TraceTokenStats {
  input: number;
  output: number;
  reasoning: number;
  total: number;
  estimated: boolean;
}

/**
 * 汇总某个过程块内 assistant 步骤的 token 消耗。
 * 已有 API 返回的 usage 时累加精确值；流式尚未收尾时实时估算输出 token（标记 estimated）。
 */
export function traceTokenStats(assistants: StoredMessage[]): TraceTokenStats {
  let input = 0;
  let output = 0;
  let reasoning = 0;
  let estimated = false;
  for (const a of assistants) {
    if (a.usage) {
      input += a.usage.inputTokens;
      output += a.usage.outputTokens;
      reasoning += a.usage.reasoningTokens ?? 0;
      if (a.usage.estimated) estimated = true;
    } else {
      const liveText = (a.reasoning ?? "") + (a.reasoningSummary ?? "") + a.content + (a.drafts ?? []).map((d) => d.arguments).join("");
      if (liveText) {
        output += estimateTokens(liveText);
        estimated = true;
      }
    }
  }
  return { input, output, reasoning, total: input + output, estimated };
}

/** 紧凑 token 文本：0 返回空字符串；其余格式化为 "420 tokens" / "1.4k tokens" / "1.25M tokens"。 */
export function fmtCompactTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n < 1_000) return `${Math.round(n)} tokens`;
  if (n < 1_000_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}k tokens`;
  return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M tokens`;
}

export type TurnSegment =
  | { kind: "trace"; id: string; steps: StoredMessage[]; live: boolean }
  | { kind: "text"; id: string; message: StoredMessage; text: string; isFinal: boolean; live: boolean };

/**
 * 按 Claude 客户端风格将一轮对话切分为交错的时间线段：
 * - 连续的思考、工具调用、工具结果、【规划】与系统反馈自动合并到同一个折叠 trace 块；
 * - 一旦模型输出面向用户的正文（非空且非【规划】），立刻外露为独立 text 段，后续思考/工具另起新 trace 块；
 * - 若同一条 assistant 同时带思考、正文和工具调用，拆成虚拟思考片（usage 归入此片）+ 正文段 + 虚拟工具片（usage 清空防重复计费）。
 */
export function buildTurnSegments(steps: StoredMessage[], turnLive: boolean): TurnSegment[] {
  const segments: TurnSegment[] = [];
  let pending: StoredMessage[] = [];
  let seq = 0;

  const flushTrace = () => {
    if (!pending.length) return;
    segments.push({ kind: "trace", id: pending[0].id || `trace:${seq++}`, steps: pending, live: false });
    pending = [];
  };

  for (const s of steps) {
    if (s.role !== "assistant") {
      pending.push(s);
      continue;
    }
    const text = s.content.trim();
    const hasNarration = Boolean(text) && !isPlan(s.content);
    if (!hasNarration) {
      pending.push(s);
      continue;
    }

    const hasThink = Boolean(s.reasoning?.trim() || s.reasoningSummary?.trim() || s.reasoningFormat === "raw");
    const hasTools = Boolean(s.toolCalls?.length || s.drafts?.length);

    if (hasThink) {
      pending.push({
        ...s,
        id: `${s.id}:think`,
        content: "",
        toolCalls: undefined,
        drafts: undefined,
      });
    }
    flushTrace();

    segments.push({
      kind: "text",
      id: s.id,
      message: s,
      text,
      isFinal: false,
      live: false,
    });

    if (hasTools) {
      pending.push({
        ...s,
        id: `${s.id}:tools`,
        content: "",
        reasoning: undefined,
        reasoningSummary: undefined,
        reasoningFormat: undefined,
        reasoningSummarySource: undefined,
        reasoningMs: undefined,
        // 若思考片已计入该条 assistant 的 usage，工具片不再重复累加。
        usage: hasThink ? undefined : s.usage,
      });
    }
  }
  flushTrace();

  if (turnLive) {
    if (!segments.length) {
      segments.push({ kind: "trace", id: "live:init", steps: [], live: true });
    } else {
      const last = segments[segments.length - 1];
      if (last.kind === "trace") {
        last.live = true;
      } else if (last.message.durationMs === undefined && !last.message.toolCalls?.length && !last.message.drafts?.length) {
        last.live = true;
      } else {
        segments.push({ kind: "trace", id: "live:next", steps: [], live: true });
      }
    }
  }

  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i];
    if (seg.kind === "text") {
      if (!seg.message.toolCalls?.length && !seg.message.drafts?.length) seg.isFinal = true;
      break;
    }
    // 尾部存在工具或活跃过程时，前面的正文不是最终回答。
    if (seg.steps.some((m) => m.role === "assistant" && (m.toolCalls?.length || m.drafts?.length))) break;
  }

  return segments;
}

/** 是否处于“等模型”的空档：还没有任何输出，或最后一步的工具都已执行完、新的模型输出还没到 */
export function waitingModel(assistants: StoredMessage[], calls: ToolCall[], results: Map<string, StoredMessage>, running: Record<string, number>) {
  const a = assistants[assistants.length - 1];
  if (!a) return true;
  if (a.durationMs === undefined) return false;
  if (!a.toolCalls?.length) return false;
  return a.toolCalls.every((c) => results.has(c.id)) && !calls.some((c) => running[c.id] && !results.has(c.id));
}

export interface PlanTodoItem {
  content: string;
  status: "pending" | "in_progress" | "completed";
}

export interface StepsProgressState {
  done: number;
  total: number;
  percent: number;
  complete: boolean;
  spinning: boolean;
  label: string;
}

function normalizeTodoItems(raw: unknown): PlanTodoItem[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .map((item) => ({
      content: str(item.content).trim(),
      status: (item.status === "completed" || item.status === "in_progress" ? item.status : "pending") as PlanTodoItem["status"],
    }))
    .filter((item) => item.content);
}

/**
 * 提取本轮最新一次 todo_write 的步骤清单。
 * 优先读取 toolCalls（若为空数组则回退 drafts，避免流式草稿被空数组遮蔽）；
 * 当服务端已完成并返回规范化回执时，优先使用 tool result 里的 todos。
 */
export function extractPlanTodos(
  assistants: StoredMessage[],
  results: Map<string, StoredMessage>,
): PlanTodoItem[] {
  let latest: PlanTodoItem[] = [];
  for (const a of assistants) {
    const entries = a.toolCalls?.length ? a.toolCalls : (a.drafts ?? []);
    for (const entry of entries) {
      if (entry.name !== "todo_write") continue;
      const callId = "id" in entry && typeof entry.id === "string" ? entry.id : undefined;
      const toolRes = callId ? results.get(callId) : undefined;
      const fromResult = toolRes ? normalizeTodoItems(parse(toolRes.content).todos) : [];
      const items = fromResult.length ? fromResult : normalizeTodoItems(parsePartial(entry.arguments).todos);
      if (items.length) latest = items;
    }
  }
  return latest;
}

/**
 * 计算步骤进度胶囊的圆环填充比例、动态旋转态与完成态文案。
 * 仅在运行中且未全部完成时开启旋转弧，避免历史或提前终止轮次永久旋转。
 */
export function stepsProgress(done: number, total: number, live: boolean): StepsProgressState {
  const safeTotal = Math.max(0, Math.floor(total));
  const safeDone = Math.max(0, Math.min(safeTotal, Math.floor(done)));
  const complete = safeTotal > 0 && safeDone === safeTotal;
  const percent = safeTotal === 0 ? 0 : complete ? 100 : Math.round((safeDone / safeTotal) * 100);
  const spinning = Boolean(live) && safeTotal > 0 && !complete;
  const label = `${safeDone}/${safeTotal} ${safeTotal === 1 ? "step" : "steps"}`;
  return { done: safeDone, total: safeTotal, percent, complete, spinning, label };
}
