import type { StoredMessage, ToolStatus } from "../../../../protocol/src/lib/shared";
import { displayReasoning } from "../../../../protocol/src/lib/reasoning";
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
