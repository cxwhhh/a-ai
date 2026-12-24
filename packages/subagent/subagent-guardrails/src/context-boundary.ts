import type { ChatMessage, ToolSpec } from "../../../llm/src/types";
import type { Session } from "../../../protocol/src/lib/shared";
import { estimateRequest } from "../../../context-engine/src/context";
import { estimateTokens } from "../../../protocol/src/lib/tokens";
import { SUBAGENT_REFERENCE_TAG } from "../../../protocol/src/lib/message-tags";
import type { CapabilityScope } from "./capability-scope";
import { unwrapJsonOutput, type Evidence } from "../../subagent-contract/src/result-contract";
import { SubagentRequestError, type TaskContract } from "../../subagent-contract/src/task-contract";

export const EXCERPT_CHARS = 1_500;

/** 只从当前会话的有效记录取明确引用。文件引用只传规范路径，内容仍经只读工具和权限分发。 */
export function selectContext(task: TaskContract, session: Pick<Session, "messages" | "artifacts"> | undefined, scope: CapabilityScope) {
  const sections: string[] = [];
  const evidence: Evidence[] = [];
  const excerpts = new Map<string, string>();
  function select(kind: "message" | "artifact", source: string, text: string) {
    const id = `C${evidence.length + 1}`;
    evidence.push({ id, kind, source });
    const excerpt = text.slice(0, EXCERPT_CHARS);
    // 只限制首次请求的预览长度。原文留在当前任务内，回读仍须命中已授权的引用编号。
    excerpts.set(id, text);
    const more = text.length > excerpt.length ? `（节选，可用 read_evidence 从 offset=${excerpt.length} 继续）` : "";
    sections.push(`[${id}] ${kind} ${source}${more}\n${excerpt}`);
  }
  function filePath(file: string) {
    try { return scope.readPath(file).shown; }
    catch { throw new SubagentRequestError("引用的文件超出子任务允许范围", 403); }
  }
  for (const id of task.contextMessages ?? []) {
    const message = session?.messages.find((item) => item.id === id);
    if (!message) throw new SubagentRequestError("引用的消息不在当前会话的有效记录中", 404);
    select("message", id, message.content);
  }
  for (const id of task.contextArtifacts ?? []) {
    const artifact = session?.artifacts.find((item) => item.id === id);
    if (!artifact) throw new SubagentRequestError("引用的产物不在当前会话的有效记录中", 404);
    // 文件型产物通过文件工具读取，避免用产物引用绕过任务路径范围。
    if (artifact.file) sections.push(`文件产物路径：${filePath(artifact.file)}`);
    else select("artifact", id, artifact.content);
  }
  for (const file of task.contextFiles ?? []) sections.push(`文件路径：${filePath(file)}`);
  return { evidence, excerpts, text: sections.join("\n\n") };
}

export const READ_EVIDENCE_SPEC: ToolSpec = {
  name: "read_evidence",
  description: "按证据编号回读本子任务已保存的原文。可按字面关键字定位或从 nextOffset 接着读。",
  parameters: { type: "object", properties: {
    evidenceId: { type: "string" }, offset: { type: "integer" }, query: { type: "string" },
  }, required: ["evidenceId"] },
};

type EvidenceFocus = { terms: string[]; quotes: ReadonlyMap<string, string[]> };
const evidenceLabel = /^\[(?:原文 )?([CDE]\d+(?:\.\d+)?)\]/;

/** 估算单条消息的粗略 token 占用，便于在超限时按密度裁剪。 */
function messageTokens(m: ChatMessage) {
  let n = 4 + estimateTokens(m.content ?? "") + estimateTokens(m.reasoning ?? "");
  for (const c of m.toolCalls ?? []) n += estimateTokens(c.name) + estimateTokens(c.arguments);
  return n;
}

/** 构造严格更短且合法的 JSON 参数占位，避免大文件写入参数把后续步骤撑爆。 */
function shrinkArgs(args: string): string {
  const note = `参数共 ${args.length} 字，已在子任务上下文中省略`;
  for (const size of [200, 80, 0]) {
    const candidate = size > 0
      ? JSON.stringify({ _omitted: note, preview: args.slice(0, size) })
      : JSON.stringify({ _omitted: note });
    if (candidate.length < args.length) return candidate;
  }
  return args;
}

/** 按头 70% + 尾 30% 裁短超长文本，保证结果严格短于原文。 */
function clipHeadTail(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const head = Math.floor(limit * 0.7);
  const tail = Math.max(0, limit - head);
  const notice = `\n…【子任务上下文裁剪：省略 ${text.length - limit} 字】…\n`;
  return head + tail + notice.length < text.length
    ? `${text.slice(0, head)}${notice}${tail > 0 ? text.slice(-tail) : ""}`
    : `${text.slice(0, Math.max(1, head))}…${tail > 1 ? text.slice(-(tail - 1)) : ""}`;
}

/** 只压缩请求副本。先按相关性裁工具证据，仍超限时继续收紧旧参数、长消息与旧协议块，确保收敛到 limit 内。 */
export function boundedContext(messages: ChatMessage[], tools: ToolSpec[] | undefined, limit: number, focus?: EvidenceFocus) {
  const safeLimit = Math.max(256, Math.floor(limit));
  const full = estimateRequest(messages, tools);
  if (full <= safeLimit) return { messages: [...messages], tokens: full, compactedEvidence: false };
  const copy = messages.map((m) => ({
    ...m,
    toolCalls: m.toolCalls?.map((call) => ({ ...call })),
  }));
  const entries = copy.flatMap((message, index) => {
    if (message.role !== "tool" || estimateTokens(message.content) < 70) return [];
    const id = evidenceLabel.exec(message.content)?.[1];
    const header = id ? `[${id}] 证据节选，按编号调用 read_evidence 回读。` : "工具回执节选。";
    const pinned = id ? [...new Set(focus?.quotes.get(id) ?? [])] : [];
    const base = [header, ...pinned].join("\n");
    if (estimateTokens(base) >= estimateTokens(message.content)) return [];
    const original = { ...message };
    copy[index] = { ...message, content: base };
    return [{ message: original, index, id, base, body: id ? original.content.split("\n").slice(1).join("\n") : original.content }];
  });
  let room = Math.max(0, safeLimit - estimateRequest(copy, tools));
  const terms = new Set((focus?.terms.join(" ").toLowerCase().match(/[a-z0-9_-]{3,}|\p{Script=Han}{2,6}/gu) ?? []).slice(0, 60));
  let weights = entries.length + Number(entries.length > 0);
  let compactedEvidence = false;
  for (const [i, entry] of entries.entries()) {
    const weight = i === entries.length - 1 ? 2 : 1;
    const share = Math.floor(room * weight / weights);
    weights -= weight;
    const baseCost = estimateTokens(entry.base);
    if (estimateTokens(entry.message.content) <= baseCost + share) {
      copy[entry.index] = entry.message;
    } else {
      const pieces = entry.body.split(/\n|(?<=[。！？；])\s*/u).flatMap((part) => part.match(/[\s\S]{1,480}/gu) ?? []);
      const ranked = pieces.map((part, index) => {
        const text = part.toLowerCase();
        return { part, index, score: [...terms].filter((term) => text.includes(term)).length * 3 + Number(index === 0 || index === pieces.length - 1) };
      });
      ranked.sort((a, b) => b.score - a.score || a.index - b.index);
      const kept: typeof ranked = [];
      let left = share;
      for (const part of ranked) {
        const cost = estimateTokens(part.part) + 1;
        if (cost <= left && !entry.base.includes(part.part)) { kept.push(part); left -= cost; }
      }
      kept.sort((a, b) => a.index - b.index);
      copy[entry.index].content = [entry.base, ...kept.map(({ part }) => part)].join("\n");
      compactedEvidence ||= !!entry.id;
    }
    room = Math.max(0, room - (estimateTokens(copy[entry.index].content) - baseCost));
  }

  let total = estimateRequest(copy, tools);
  if (total <= safeLimit) return { messages: copy, tokens: total, compactedEvidence };

  // 第 2 级兜底：清理大工具调用参数（如 implementation 写大文件的 128k arguments）、思考链与长助手正文。
  for (let i = 1; i < copy.length && total > safeLimit; i++) {
    const m = copy[i];
    if (m.role !== "assistant") continue;
    const before = messageTokens(m);
    m.reasoning = undefined;
    m.raw = undefined;
    if (m.toolCalls?.length) {
      m.toolCalls = m.toolCalls.map((call) => (call.arguments.length > 320 ? { ...call, arguments: shrinkArgs(call.arguments) } : call));
    }
    if (m.content.length > 600) m.content = clipHeadTail(m.content, 600);
    total += messageTokens(m) - before;
  }
  if (total <= safeLimit) return { messages: copy, tokens: total, compactedEvidence };

  // 第 3 级兜底：处理超长非引用型 user 消息（例如 compactChildHistory 传入的 [system, user] 压缩输入）；
  // 显式继承的 SUBAGENT_REFERENCE_TAG 资料绝不静默裁丢，若连初始引用材料本身都超预算则交由上层报 budget 阻塞。
  for (let i = copy.length - 1; i >= 1 && total > safeLimit; i--) {
    const m = copy[i];
    if (m.role !== "user" || m.content.length <= 400 || m.content.startsWith(SUBAGENT_REFERENCE_TAG)) continue;
    for (let round = 0; round < 4 && total > safeLimit && m.content.length > 400; round++) {
      const before = messageTokens(m);
      const excess = total - safeLimit;
      const msgTok = Math.max(1, estimateTokens(m.content));
      const charsPerToken = Math.max(1, m.content.length / msgTok);
      const trim = Math.max(1, Math.ceil(excess * charsPerToken * 1.15));
      const target = Math.max(400, m.content.length - trim);
      const next = clipHeadTail(m.content, target);
      if (next.length >= m.content.length) break;
      m.content = next;
      total += messageTokens(m) - before;
    }
  }
  if (total <= safeLimit) return { messages: copy, tokens: total, compactedEvidence };

  // 第 4 级终极兜底：保留初始前缀（system、初始任务与 SUBAGENT_REFERENCE_TAG），仅对后续执行步骤按完整协议块整块淘汰。
  let execStart = 1;
  while (execStart < copy.length && copy[execStart].role === "user") execStart++;
  const blocks: { msgs: ChatMessage[]; tokens: number }[] = [];
  for (let i = execStart; i < copy.length; ) {
    const start = i;
    const m = copy[i++];
    if (m.role === "assistant" && m.toolCalls?.length) {
      while (i < copy.length && copy[i].role === "tool") i++;
    }
    const slice = copy.slice(start, i);
    blocks.push({ msgs: slice, tokens: slice.reduce((sum, item) => sum + messageTokens(item), 0) });
  }
  if (blocks.length > 1) {
    let dropIdx = 0;
    while (total > safeLimit && dropIdx < blocks.length - 1) {
      total -= blocks[dropIdx].tokens;
      dropIdx++;
    }
    const kept = [...copy.slice(0, execStart), ...blocks.slice(dropIdx).flatMap((b) => b.msgs)];
    return { messages: kept, tokens: estimateRequest(kept, tools), compactedEvidence };
  }
  return { messages: copy, tokens: total, compactedEvidence };
}

export function readEvidence(args: Record<string, unknown>, excerpts: ReadonlyMap<string, string>) {
  const id = args.evidenceId;
  const source = typeof id === "string" ? excerpts.get(id) : undefined;
  if (!source) throw new Error("证据编号不在当前子任务的可用范围内");
  const query = typeof args.query === "string" ? args.query.trim().slice(0, 200) : "";
  const offset = typeof args.offset === "number" && Number.isSafeInteger(args.offset) ? Math.max(0, args.offset) : 0;
  // 按 Unicode 码点数组计算偏移与切片，防止截断 4 字节 Emoji/生僻字时劈裂 UTF-16 代理对。
  const chars = Array.from(source);
  if (offset >= chars.length) throw new Error("证据已读到末尾");
  let start = offset;
  if (query) {
    const tailText = chars.slice(offset).join("");
    const matchUtf16 = tailText.toLowerCase().indexOf(query.toLowerCase());
    if (matchUtf16 < 0) throw new Error("证据没有找到这个关键词，可以按偏移回读");
    const matchPoint = offset + Array.from(tailText.slice(0, matchUtf16)).length;
    start = Math.max(offset, matchPoint - 240);
  }
  const end = Math.min(chars.length, start + 1_600);
  return `[原文 ${id}]\n${chars.slice(start, end).join("")}${end < chars.length ? `\n（nextOffset=${end}）` : ""}`;
}

export const CHILD_COMPACTION_PROMPT = `你是子任务上下文整理器。请把较早的执行步骤压缩成紧凑的工作态 JSON，供后续步骤继续完成同一分工。
只输出一个 JSON 对象：{"summary":"当前进展简述","confirmedEvidence":[{"id":"证据编号","quote":"对应原文准确片段"}],"completedSteps":["已完成动作"],"writtenFiles":["已写入路径"],"pending":["剩余待办或待修复项"]}。
规则：
- confirmedEvidence 里的 id 必须来自输入中真实出现过的证据编号，quote 必须是对应原文的准确片段；无法核对的不要写。
- 不要编造未通过的测试为通过；失败或未验证项写入 pending。
- 没有内容的列表用 []。`;

/**
 * 规划子 Agent 轮内压缩边界：保留前缀（system、task、引用资料、检查点说明）和最近 2 组完整工具调用，
 * 将中间较早的完整调用组提取出来生成工作态，绝不拆散 assistant.toolCalls 与对应的 tool 回执。
 */
export function planChildCompaction(messages: readonly ChatMessage[], prefixCount: number) {
  const groups: { start: number; end: number }[] = [];
  let cursor = prefixCount;
  while (cursor < messages.length) {
    const start = cursor;
    const msg = messages[cursor];
    if (msg.role === "assistant" && msg.toolCalls?.length) {
      cursor++;
      while (cursor < messages.length && messages[cursor].role === "tool") cursor++;
      groups.push({ start, end: cursor });
    } else {
      cursor++;
      groups.push({ start, end: cursor });
    }
  }
  // 至少保留最近 2 组交互，且前面至少有 2 组可折叠内容，避免频繁做无意义的微小压缩。
  if (groups.length < 4) return null;
  const keepFromGroup = groups.length - 2;
  const keepFrom = groups[keepFromGroup].start;
  const rawPart = messages.slice(prefixCount, keepFrom);
  // 控制面（用户运行中补充）与数据面分离：运行中收到的【用户直接补充】单独提取保留，防止被有损摘要遗漏。
  const preservedGuidance = rawPart.filter((msg) => msg.role === "user" && msg.content.startsWith("【用户直接补充】"));
  const part = rawPart.filter((msg) => !(msg.role === "user" && msg.content.startsWith("【用户直接补充】")));
  if (part.length < 3) return null;
  return {
    prefix: messages.slice(0, prefixCount),
    part,
    preservedGuidance,
    tail: messages.slice(keepFrom),
  };
}

const normalizeExcerpt = (text: string) => text.normalize("NFKC").replace(/\s+/g, " ").trim();

function excerptContains(text: string | undefined, quote: string) {
  if (!text) return false;
  const needle = normalizeExcerpt(quote);
  if (!needle) return false;
  if (normalizeExcerpt(text).includes(needle)) return true;
  try {
    const parsed = JSON.parse(text);
    return typeof parsed?.content === "string" && normalizeExcerpt(parsed.content).includes(needle);
  } catch { return false; }
}

/** 回检子任务阶段工作态：只保留能在已保存证据原文中核对到的引文，过滤幻觉引用。 */
export function validateChildCompaction(raw: string, excerpts: ReadonlyMap<string, string>) {
  const cleaned = unwrapJsonOutput(raw);
  const parsed: unknown = JSON.parse(cleaned);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("子任务摘要必须是 JSON 对象");
  const obj = parsed as Record<string, unknown>;
  const summary = typeof obj.summary === "string" && obj.summary.trim() ? obj.summary.trim().slice(0, 1_200) : "";
  if (!summary) throw new Error("子任务摘要缺少 summary");
  const list = (value: unknown, max: number, itemMax: number) =>
    Array.isArray(value)
      ? value.filter((item): item is string => typeof item === "string" && !!item.trim()).slice(0, max).map((item) => item.trim().slice(0, itemMax))
      : [];
  const confirmedEvidence = Array.isArray(obj.confirmedEvidence)
    ? obj.confirmedEvidence.flatMap((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
      const { id, quote } = entry as Record<string, unknown>;
      if (typeof id !== "string" || typeof quote !== "string") return [];
      const cleanQuote = quote.trim().slice(0, 400);
      if (!cleanQuote || !excerptContains(excerpts.get(id), cleanQuote)) return [];
      return [{ id, quote: cleanQuote }];
    }).slice(0, 16)
    : [];
  return JSON.stringify({
    summary,
    confirmedEvidence,
    completedSteps: list(obj.completedSteps, 12, 240),
    writtenFiles: list(obj.writtenFiles, 12, 240),
    pending: list(obj.pending, 12, 240),
  });
}
