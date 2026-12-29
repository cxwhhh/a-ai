import type { LLMProvider, Usage } from "./types";
import type { ReasoningFormat, ReasoningSummarySource } from "../../protocol/src/lib/reasoning";

/** 短思考免压门槛：低于该长度时直接透传，避免浪费延迟且天然防止误判为 raw 的短摘要被二次压缩。 */
export const MIN_COMPRESS_CHARS = 360;
/** 未知模型（L3）运行时缓冲判定窗口。 */
export const DETECT_WINDOW_CHARS = 400;
/** 思考期间本地单行动态提示刷新间隔（纯正则零模型调用，仅覆盖刷新不累积）。 */
export const LIVE_HINT_INTERVAL_MS = 2_400;
/** 一次性全局摘要的输入采样上限（偏尾部：前 20% + 中 20% + 后 60%）。 */
export const SAMPLE_MAX_CHARS = 10_000;
/** 定稿摘要硬上限：最多 3 条极简要点，总字数严格不超过 120 字（常规 30–60 字）。 */
export const SUMMARY_MAX_BULLETS = 3;
export const SUMMARY_MAX_CHARS = 120;
/** 单次摘要小模型请求超时与整轮收尾前宽限等待上限（绝不长期阻塞主流程）。 */
export const SUMMARY_CALL_TIMEOUT_MS = 15_000;
export const FINALIZE_WAIT_MS = 3_500;
export const MAX_SUMMARY_TOKENS_FAST = 256;
export const MAX_SUMMARY_TOKENS_REASONING = 1_024;
export const MAX_SUMMARY_TOKENS = MAX_SUMMARY_TOKENS_FAST;
const MAX_CACHE_ENTRIES = 256;
const LIVE_HINT_WINDOW_CHARS = 1_200;
const LIVE_HINT_MAX_CHARS = 72;

const formatCache = new Map<string, ReasoningFormat>();

/** 读取会话内已缓存的 L3 模型思考形态判定结果。 */
export function getCachedReasoningFormat(cacheKey?: string): ReasoningFormat | undefined {
  if (!cacheKey) return undefined;
  return formatCache.get(cacheKey);
}

/** 写入有界 L3 判定缓存（淘汰最早插入项，防止长驻进程内存增长）。 */
export function setCachedReasoningFormat(cacheKey: string | undefined, format: ReasoningFormat): void {
  if (!cacheKey) return;
  if (formatCache.has(cacheKey)) formatCache.delete(cacheKey);
  else if (formatCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = formatCache.keys().next().value;
    if (oldest !== undefined) formatCache.delete(oldest);
  }
  formatCache.set(cacheKey, format);
}

/** 清空 L3 判定缓存（供测试隔离使用）。 */
export function clearReasoningFormatCache(): void {
  formatCache.clear();
}

const RAW_COT_SIGNAL_RE = /\b(wait|hmm+|actually|let me|let's check|double[- ]check|hold on|oh,|oops|maybe i should|i need to|re-?read|on second thought)\b|等等|不对|让我再|再想想|重新看|先看下|先看看|试一下|好像不对|是不是|刚才|噢|哎/gi;
const SUMMARY_HEADING_RE = /(?:^|\n)\s*(?:[-*]\s+)?\*\*[^*\n]{2,36}\*\*/g;
const FILLER_SENTENCE_RE = /^(?:嗯+|哦+|好[的，,]?|行[，,]?|等等|不对|算了|再想想|让我看看|让我再|wait\b|hmm+\b|okay\b|alright\b|let me\b|oh\b)/i;
const SIGNAL_SENTENCE_RE = /(?:决定|方案|思路|需要|首先|接下来|先|检查|读取|修改|实现|修复|验证|运行|确认|原因|问题|结论|计划|改为|因为|所以|注意|避免|兼容|边界|路径|接口|配置|模块|测试|构建|类型|依赖|错误|超时|回退|[./\\][\w.-]+\.[a-z0-9]{1,8}|`[^`]+`)/i;

/**
 * L3 运行时特征打分器：仅用于 L0/L1/L2 均无法确定的兼容别名模型。
 * 原始 CoT 往往包含高密度第一人称回溯/试错词且缺少规整小标题；
 * 服务端思考摘要则偏短、常带 Markdown 加粗标题且几乎没有口语犹豫词。
 */
export function classifyReasoningText(text: string): ReasoningFormat {
  const trimmed = text.trim();
  if (!trimmed) return "summary";
  const rawMatches = trimmed.match(RAW_COT_SIGNAL_RE)?.length ?? 0;
  const headingMatches = trimmed.match(SUMMARY_HEADING_RE)?.length ?? 0;
  const questions = (trimmed.match(/[？?]/g) ?? []).length;
  const normalizedLen = Math.max(200, trimmed.length);
  const rawDensity = rawMatches / (normalizedLen / 400);

  let rawScore = 0;
  let summaryScore = 0;

  if (rawMatches >= 2 || rawDensity >= 1.8) rawScore += 2;
  else if (rawMatches >= 1) rawScore += 1;
  if (questions >= 2) rawScore += 1;
  if (trimmed.length >= 600 && headingMatches === 0) rawScore += 2;
  if (headingMatches >= 2) summaryScore += 3;
  else if (headingMatches === 1 && rawMatches <= 1) summaryScore += 2;
  if (trimmed.length <= 500 && rawMatches === 0) summaryScore += 1;

  return rawScore >= summaryScore ? "raw" : "summary";
}

/**
 * 偏尾部头/中/尾采样：
 * 原文超过 maxChars 时，按 前 20%（目标与约束）+ 中 20%（关键方案）+ 后 60%（最终拍板结论）截取，
 * 避免长 CoT（如数万字规划）只看首尾丢核心权衡，或全量硬塞爆小模型上下文。
 */
export function sampleReasoningForSummary(raw: string, maxChars = SAMPLE_MAX_CHARS): string {
  const cleaned = raw.trim();
  if (cleaned.length <= maxChars) return cleaned;
  const sep = "\n...\n";
  const usable = Math.max(60, maxChars - sep.length * 2);
  const headLen = Math.floor(usable * 0.2);
  const midLen = Math.floor(usable * 0.2);
  const tailLen = usable - headLen - midLen;
  const midStart = Math.max(headLen, Math.floor((cleaned.length - midLen) / 2));
  const head = cleaned.slice(0, headLen);
  const mid = cleaned.slice(midStart, midStart + midLen);
  const tail = cleaned.slice(-tailLen);
  return `${head}${sep}${mid}${sep}${tail}`;
}

function formatThoughtCount(chars: number): string {
  if (chars >= 10_000) return `${(chars / 10_000).toFixed(1)} 万字`;
  return `${chars.toLocaleString("en-US")} 字`;
}

/**
 * 思考期间的零成本本地单行动态提示（覆盖式刷新，绝不堆积正文，也不调任何小模型）：
 * 从最新 1200 字中挑 1 条高信号短句；长思考（>= 800 字）附带已推演字数让用户感知仍在推进。
 */
export function extractLiveReasoningHint(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const tail = trimmed.length > LIVE_HINT_WINDOW_CHARS ? trimmed.slice(-LIVE_HINT_WINDOW_CHARS) : trimmed;
  const lines = tail
    .replace(/\r\n?/g, "\n")
    .split(/\n+|(?<=[。！？；!?;\n])/)
    .map((line) => line.replace(/^[-*•\d.)、#\s]+/, "").replace(/\s+/g, " ").trim())
    .filter((line) => line.length >= 8);
  let picked = "";
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (FILLER_SENTENCE_RE.test(line) && i > 0) continue;
    if (SIGNAL_SENTENCE_RE.test(line)) {
      picked = line;
      break;
    }
    if (!picked) picked = line;
  }
  if (!picked) picked = tail.replace(/\s+/g, " ").trim();
  const prefix = trimmed.length >= 800 ? `已推演 ${formatThoughtCount(trimmed.length)} · ` : "";
  const budget = Math.max(16, LIVE_HINT_MAX_CHARS - prefix.length);
  const body = picked.length > budget ? picked.slice(0, budget - 1) + "…" : picked;
  return `${prefix}${body}`;
}

/**
 * 本地抽取式降级摘要器：无可用摘要模型、网络报错或超时时启用。
 * 按段/句切分，过滤口语化犹豫与重复句，优先保留含决策、动作、路径或符号的高信号句，控制在 maxChars（默认 120）与最多 2 条内。
 */
export function extractLocalReasoningSummary(raw: string, maxChars = 120): string {
  const cleaned = raw.replace(/\r\n?/g, "\n").replace(/[ \t]+/g, " ").trim();
  if (!cleaned) return "";
  const candidates = cleaned
    .split(/\n+|(?<=[。！？；!?;\n])/)
    .map((line) => line.replace(/^[-*•\d.)、\s]+/, "").trim())
    .filter((line) => line.length >= 10);

  const scored: { text: string; index: number; score: number }[] = [];
  const seen = new Set<string>();
  candidates.forEach((line, index) => {
    const key = line.toLowerCase().replace(/[\s，。；：、,.!?;:]+/g, "");
    if (!key || seen.has(key)) return;
    seen.add(key);
    let score = 0;
    if (SIGNAL_SENTENCE_RE.test(line)) score += 3;
    if (FILLER_SENTENCE_RE.test(line)) score -= 2;
    if (/[？?]$/.test(line)) score -= 1;
    if (index === 0) score += 1;
    if (index >= candidates.length - 2) score += 2;
    if (line.length >= 18 && line.length <= 96) score += 1;
    scored.push({ text: line.length > 90 ? line.slice(0, 88) + "…" : line, index, score });
  });

  if (!scored.length) return cleaned.length > maxChars ? cleaned.slice(0, maxChars - 1) + "…" : cleaned;

  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  const picked: typeof scored = [];
  let used = 0;
  for (const item of scored) {
    if (picked.length >= 2) break;
    const cost = item.text.length + (picked.length ? 3 : 2);
    if (used + cost > maxChars) continue;
    picked.push(item);
    used += cost;
  }
  if (!picked.length) {
    const first = scored[0].text;
    return first.length > maxChars ? first.slice(0, maxChars - 1) + "…" : first;
  }
  picked.sort((a, b) => a.index - b.index);
  return picked.map((item) => `- ${item.text}`).join("\n");
}

const SUMMARIZER_SYSTEM_PROMPT = [
  "你是思考过程全局摘要器。主模型已经完成本步思考，请基于其完整（或采样后的）原始思维链，一次性提炼极简的最终思考要点。",
  "硬性规则：",
  "1. 严格跟随原文语言（中文原文输出中文，英文原文输出英文）。",
  "2. 常规思考直接输出 1 句精炼结论（30–60 字）；超长思考（多阶段规划）最多输出 2–3 条标准 Markdown 无序列表（每条 `- **短标题**：一句话`）。",
  "3. 全部内容总字数严格不超过 120 字。",
  "4. 只保留最终拍板的决策与下一步行动，跳过中间反复推翻的试错、口语犹豫与代码正文；禁止输出开场白或总结尾注。",
  "5. 若原文完全没有实质性判断，仅输出 NONE。",
].join("\n");

function buildSummarizerMessages(raw: string) {
  const sampled = sampleReasoningForSummary(raw, SAMPLE_MAX_CHARS);
  return [
    { role: "system" as const, content: SUMMARIZER_SYSTEM_PROMPT },
    { role: "user" as const, content: `<reasoning>\n${sampled}\n</reasoning>` },
  ];
}

function closeUnpairedBold(text: string): string {
  const count = (text.match(/\*\*/g) ?? []).length;
  return count % 2 === 1 ? `${text}**` : text;
}

/** 规范化小模型输出的全局摘要：去围栏、忽略 NONE、单行保持精炼直给、多条强转标准 `- ` 无序列表，并硬封顶条数与总字数。 */
export function cleanSummary(text: string, maxBullets = SUMMARY_MAX_BULLETS, maxChars = SUMMARY_MAX_CHARS): string {
  const trimmed = text.replace(/^```[\w-]*\s*|\s*```$/g, "").trim();
  if (!trimmed || /^none\.?$/i.test(trimmed)) return "";
  const rawLines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (rawLines.length === 1 && !/^(?:[-*•]\s+|\d+[.)、]\s*)/.test(rawLines[0])) {
    const single = rawLines[0];
    return single.length > maxChars ? closeUnpairedBold(single.slice(0, maxChars - 1)) + "…" : single;
  }
  const bullets: string[] = [];
  let used = 0;
  for (const line of rawLines) {
    if (bullets.length >= maxBullets) break;
    const body = line.replace(/^[-*•]\s+|^\d+[.)、]\s*/, "").trim();
    if (!body) continue;
    const formatted = `- ${body}`;
    const sep = bullets.length ? 1 : 0;
    if (used + sep + formatted.length > maxChars) {
      const remaining = maxChars - used - sep;
      if (remaining >= 10) bullets.push(closeUnpairedBold(formatted.slice(0, remaining - 1)) + "…");
      break;
    }
    bullets.push(formatted);
    used += sep + formatted.length;
  }
  return bullets.join("\n");
}

export interface ReasoningSummaryUpdate {
  delta: string;
  replace?: boolean;
  format: ReasoningFormat;
}

export interface ReasoningSummaryResult {
  format: ReasoningFormat;
  summary?: string;
  source: ReasoningSummarySource;
}

export interface ReasoningSummarizerOptions {
  /** false 时禁用压缩，直接透传全部思考增量。 */
  enabled: boolean;
  /** 可选的摘要小模型（已按用户设置构造，独立于父连接并发槽位）。 */
  provider?: LLMProvider;
  /** L0/L1/L2 静态判定结果；unknown 或省略时走缓存与 L3 运行时打分。 */
  formatHint?: ReasoningFormat | "unknown";
  /** L3 判定缓存键（建议 "connectionId:model"）。 */
  cacheKey?: string;
  /** 绑定主流程取消信号，用户点停止立即中止在途摘要请求。 */
  signal?: AbortSignal;
  /** 覆盖单次小模型摘要超时（默认 SUMMARY_CALL_TIMEOUT_MS，供测试与调优使用）。 */
  callTimeoutMs?: number;
  onSummary(update: ReasoningSummaryUpdate): void;
  onPassthrough(delta: string, format: ReasoningFormat): void;
  onRawStart?(): void;
  onUsage?(usage: Usage): void;
}

/**
 * 创建单步思考摘要状态机（主对话与所有独立子线程共用）：
 * - summary 流直通透传，零额外开销、绝不二次压缩；
 * - raw 流思考期间零小模型调用，仅按 LIVE_HINT_INTERVAL_MS 覆盖式刷新本地单行动态提示；
 * - 思考结束（finish）时最多发起 1 次全局摘要（偏尾部头中尾采样 + 标准 Markdown 列表硬上限）；
 * - 主流程无需 await finish()，完成后通过 replace: true 就地替换；失败/超时静默降级本地抽取。
 */
export function createReasoningSummarizer(opts: ReasoningSummarizerOptions) {
  let resolvedFormat: ReasoningFormat | undefined = !opts.enabled
    ? (opts.formatHint === "raw" ? "raw" : "summary")
    : (opts.formatHint === "raw" || opts.formatHint === "summary"
      ? opts.formatHint
      : getCachedReasoningFormat(opts.cacheKey));
  let detectBuffer = "";
  let fullRaw = "";
  let summary = "";
  let rawStarted = false;
  let lastHintAt = 0;
  let finished: Promise<ReasoningSummaryResult> | null = null;
  let settled = false;
  const stepAbort = new AbortController();

  function emitRawStart() {
    if (rawStarted) return;
    rawStarted = true;
    opts.onRawStart?.();
  }

  function emitSummaryReplace(text: string) {
    summary = text;
    opts.onSummary({ delta: text, replace: true, format: "raw" });
  }

  function maybeEmitLiveHint() {
    if (finished || settled || fullRaw.length < MIN_COMPRESS_CHARS) return;
    const now = Date.now();
    if (lastHintAt > 0 && now - lastHintAt < LIVE_HINT_INTERVAL_MS) return;
    const hint = extractLiveReasoningHint(fullRaw);
    if (!hint) return;
    lastHintAt = now;
    emitSummaryReplace(hint);
  }

  async function callSummaryModel(raw: string, timeoutMs: number): Promise<boolean> {
    if (!opts.provider || opts.signal?.aborted || stepAbort.signal.aborted || settled || !raw.trim()) return false;
    const timeoutController = new AbortController();
    const signal = opts.signal
      ? AbortSignal.any([opts.signal, stepAbort.signal, timeoutController.signal])
      : AbortSignal.any([stepAbort.signal, timeoutController.signal]);
    const messages = buildSummarizerMessages(raw);
    // 若摘要小模型本身开启了思考（如强制推理模型选 low），为其内部思考留足输出预算，避免正文被截断为空。
    const pOpts = opts.provider.requestOptions?.({ messages, temperature: 0.2, signal });
    const summaryMaxTokens = pOpts?.thinking === "enabled" || pOpts?.thinking === "adaptive" || Boolean(pOpts?.reasoningEffort)
      ? MAX_SUMMARY_TOKENS_REASONING
      : MAX_SUMMARY_TOKENS_FAST;
    let text = "";
    let usage: Usage | undefined;
    let timedOut = false;
    let timeoutReject: (() => void) | undefined;
    const timeoutPromise = new Promise<"timeout">((resolve) => {
      timeoutReject = () => resolve("timeout");
    });
    const timer = setTimeout(() => {
      timedOut = true;
      timeoutController.abort(new DOMException("摘要超时", "TimeoutError"));
      timeoutReject?.();
    }, timeoutMs);
    timer.unref?.();
    const consume = async (): Promise<"done"> => {
      for await (const item of opts.provider!.stream({
        messages,
        temperature: 0.2,
        maxOutputTokens: summaryMaxTokens,
        signal,
      })) {
        if (timedOut || settled || stepAbort.signal.aborted) break;
        // 严格忽略摘要小模型自身的 reasoning 块，避免 low 档思考草稿混入展示摘要。
        if (item.type === "text") text += item.delta;
        else if (item.type === "done" && item.usage) usage = item.usage;
      }
      return "done";
    };
    try {
      const outcome = await Promise.race([consume(), timeoutPromise]);
      if (outcome === "timeout" || timedOut) return false;
      if (usage) opts.onUsage?.(usage);
      if (settled) return false;
      const cleaned = cleanSummary(text);
      if (!cleaned) return false;
      settled = true;
      emitSummaryReplace(cleaned);
      return true;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  function pushRaw(delta: string) {
    fullRaw += delta;
    // 首个非空 raw 思考分片到达即通知前端进入占位态；
    // 达到免压门槛后才开始输出本地单行动态提示，避免短思考提前写入摘要字段。
    if (delta.trim()) emitRawStart();
    maybeEmitLiveHint();
  }

  function push(delta: string, chunkFormat?: ReasoningFormat) {
    if (!delta || finished) return;
    if (!opts.enabled) {
      const fmt = chunkFormat ?? resolvedFormat ?? "summary";
      resolvedFormat = fmt;
      opts.onPassthrough(delta, fmt);
      return;
    }
    // L1 实时字段判定优先级最高，可覆盖先前的 unknown 状态。
    if (chunkFormat && !resolvedFormat) {
      resolvedFormat = chunkFormat;
      if (detectBuffer) {
        const buffered = detectBuffer;
        detectBuffer = "";
        if (resolvedFormat === "summary") opts.onPassthrough(buffered, "summary");
        else pushRaw(buffered);
      }
    }
    if (resolvedFormat === "summary") {
      opts.onPassthrough(delta, "summary");
      return;
    }
    if (resolvedFormat === "raw") {
      pushRaw(delta);
      return;
    }
    // L3：unknown 模型先缓冲，达窗口后一次性判定并缓存。
    detectBuffer += delta;
    if (detectBuffer.length >= DETECT_WINDOW_CHARS) {
      const detected = classifyReasoningText(detectBuffer);
      resolvedFormat = detected;
      setCachedReasoningFormat(opts.cacheKey, detected);
      const buffered = detectBuffer;
      detectBuffer = "";
      if (detected === "summary") opts.onPassthrough(buffered, "summary");
      else pushRaw(buffered);
    }
  }

  function abort() {
    settled = true;
    stepAbort.abort(new DOMException("思考摘要已取消", "AbortError"));
  }

  function finish(options?: { timeoutMs?: number }): Promise<ReasoningSummaryResult> {
    if (finished) return finished;
    if (!opts.enabled) {
      settled = true;
      finished = Promise.resolve({ format: resolvedFormat ?? "summary", source: "passthrough" as const });
      return finished;
    }
    // 未满检测窗口、summary 模式或低于免压门槛：同步立刻透传，保证短思考事件早于首个正文分片。
    if (!resolvedFormat) {
      settled = true;
      const buffered = detectBuffer;
      detectBuffer = "";
      if (buffered) opts.onPassthrough(buffered, "summary");
      finished = Promise.resolve({ format: "summary" as const, source: "passthrough" as const });
      return finished;
    }
    if (resolvedFormat === "summary") {
      settled = true;
      finished = Promise.resolve({ format: "summary" as const, source: "passthrough" as const });
      return finished;
    }
    if (fullRaw.length < MIN_COMPRESS_CHARS) {
      settled = true;
      if (fullRaw) opts.onPassthrough(fullRaw, "raw");
      finished = Promise.resolve({ format: "raw" as const, source: "passthrough" as const });
      return finished;
    }

    emitRawStart();
    const timeoutMs = options?.timeoutMs ?? opts.callTimeoutMs ?? SUMMARY_CALL_TIMEOUT_MS;
    finished = (async () => {
      const ok = opts.provider && !opts.signal?.aborted && !stepAbort.signal.aborted
        ? await callSummaryModel(fullRaw, timeoutMs)
        : false;
      if (ok) {
        return { format: "raw" as const, summary, source: "model" as const };
      }
      if (settled) {
        return { format: "raw" as const, summary: summary || undefined, source: "heuristic" as const };
      }
      // 定稿降级前统一封口并取消在途请求，防止超时后晚到的异步响应反向污染已定稿摘要。
      settled = true;
      stepAbort.abort(new DOMException("思考摘要已降级收尾", "AbortError"));
      const fallback = extractLocalReasoningSummary(fullRaw);
      if (fallback) emitSummaryReplace(fallback);
      return { format: "raw" as const, summary: fallback || undefined, source: "heuristic" as const };
    })();
    return finished;
  }

  return {
    push,
    finish,
    abort,
    get format() { return resolvedFormat; },
    get summary() { return summary; },
  };
}
