import type { StoredMessage, ToolStatus } from "../../../protocol/src/lib/shared";
import type { TaskProgress, TerminalTaskStatus } from "./progress-blockers";
import { normalizeFactKey } from "./task-contract";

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
  acceptance: AcceptanceResult[];
  unresolved: string[];
  /** 仅程序判定的单纯漏报。无此标记的历史 partial 一律保持阻塞。 */
  omittedFactKeys?: string[];
  progress: TaskProgress;
  facts: VerifiedFact[];
  writtenPaths?: string[];
  verification?: TaskVerification[];
  /** 用户在运行期间直接发给这个分支的内容，随结算结果交给父轮。 */
  dialogue?: { messages: string[]; reply?: string; unanswered: number };
}

interface ResultBody { summary?: unknown; checks?: unknown; unresolved?: unknown; facts?: unknown; review?: unknown; reply?: unknown }

/** 从模型回复中提取 JSON 对象正文，兼容 <think> 思考块、前置说明和 ```json 围栏。 */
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

function readResultBody(text: string): ResultBody | undefined {
  try {
    const value: unknown = JSON.parse(unwrapJsonOutput(text));
    if (value && typeof value === "object" && !Array.isArray(value)) return value as ResultBody;
  } catch { /* 不完整的 JSON 继续走已有的部分结果和缺口判定。 */ }
}

export function readSubagentReply(text: string) {
  const reply = readResultBody(text)?.reply;
  return typeof reply === "string" ? reply.trim().slice(0, 4_000) : "";
}

/** 只有正文回执能支持旧证据。重复查询的简短提示和失败回执不含可引用原文。 */
export function savedToolExcerpts(messages: readonly StoredMessage[] = []) {
  const excerpts = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== "tool" || message.isError) continue;
    const proof = /^\[(E\d+\.\d+)\]\n([\s\S]*)/.exec(message.content);
    if (proof) excerpts.set(proof[1], proof[2].split("\n（文档下一段", 1)[0]);
  }
  return excerpts;
}

/** 仅识别整项否定词。“暂无证据”“待下游补充”仍然表示有待核对的内容。 */
function emptyFinding(value: string) {
  return /^(?:无|暂无|none|n\/a)[。.!！]?$/i.test(value.normalize("NFKC").trim());
}

/** 复核只读取分工自己标记的口径歧义和实际存在的证据节选。 */
export function readReviewConcern(text: string, excerpts: ReadonlyMap<string, string>, verified = false) {
  const review = readResultBody(text)?.review;
  if (!review || typeof review !== "object" || !("reason" in review) || typeof review.reason !== "string" || !review.reason.trim()) return;
  if (verified && emptyFinding(review.reason)) return;
  const ids: unknown[] = "evidenceIds" in review && Array.isArray(review.evidenceIds) ? review.evidenceIds : [];
  const cited = [...new Set(ids)].flatMap((id) => {
    const excerpt = typeof id === "string" ? excerpts.get(id) : undefined;
    return excerpt ? [{ id, excerpt: excerpt.slice(0, 1_200) }] : [];
  }).slice(0, 4);
  return { reason: review.reason.trim().slice(0, 500), cited };
}

export function readReviewDecision(text: string) {
  let value: { action?: unknown; reason?: unknown };
  try { value = JSON.parse(unwrapJsonOutput(text)); } catch { return; }
  if (!value || typeof value.reason !== "string" || !value.reason.trim()) return;
  const { action } = value;
  if (action === "accept" || action === "revise" || action === "stop") return { action, reason: value.reason.trim().slice(0, 500) };
}

/** 验收项只有在引用确实存在的证据时才接受模型的完成声明。证据是否充分仍由父轮或用户判断。 */
export function assessResult(text: string, criteria: string[], evidence: Evidence[], factKeys: string[] = [],
  excerpts: ReadonlyMap<string, string> = new Map(), carried?: Pick<TaskResult, "facts" | "acceptance">) {
  const body = criteria.length || factKeys.length ? readResultBody(text) : undefined;
  const known = new Set(evidence.map(({ id }) => id));
  const checks = Array.isArray(body?.checks) ? body.checks : [];
  const acceptance = criteria.map((criterion, index): AcceptanceResult => {
    const entries = checks.filter((check) => check && typeof check === "object" && check.index === index + 1);
    const check = entries.length === 1 ? entries[0] : entries.length === 0 ? carried?.acceptance[index] : undefined;
    const evidenceIds = Array.isArray(check?.evidenceIds)
      ? [...new Set<string>(check.evidenceIds.filter((id: unknown): id is string => typeof id === "string" && known.has(id)))]
      : [];
    return { criterion, met: check?.met === true && evidenceIds.length > 0, evidenceIds };
  });
  const facts: VerifiedFact[] = [];
  // 复杂分工仅转交受控事实。自由文本可能同时携带越界主张，尤其是模型未遵守输出格式时。
  const unresolved: string[] = [];
  const omitted: string[] = [];
  const claims = Array.isArray(body?.facts) ? body.facts : [];
  function claimKey(claim: unknown) {
    return claim && typeof claim === "object" && "key" in claim && typeof claim.key === "string" ? normalizeFactKey(claim.key) : "";
  }
  if (factKeys.length && claims.some((claim) => !factKeys.includes(claimKey(claim)))) {
    unresolved.push("子 Agent 返回了分工范围以外的事实，已过滤");
  }
  const factKeySet = new Set(factKeys);
  for (const key of factKeys) {
    const results = claims.filter((claim) => claimKey(claim) === key);
    // 只填补本轮省略的已核验事实。模型给出新值或新引文时，仍按本轮的证据规则验收。
    if (!results.length) {
      const saved = carried?.facts.find((fact) => fact.key === key);
      if (saved) results.push(saved);
    }
    const values = new Set(results.map((claim) => typeof claim.value === "string" ? claim.value.trim() : ""));
    if (values.size > 1) {
      unresolved.push(`${key} 有互相冲突的值，需核对原始证据`);
      continue;
    }
    const value = values.values().next().value;
    // 同一子任务读取的受控工具证据（其 factKey 属于本任务负责的 factKeys）
    // 可同时支撑同一原文中的多条本任务事实，避免单文件多指标被迫重复读取而误判为 partial；
    // 仍须逐条通过引文原文包含性与数值口径校验，跨任务隔离继续由外层 factKeys 归属边界保证。
    const allowed = new Set(
      evidence
        .filter((item) => item.kind !== "tool" || (typeof item.factKey === "string" && factKeySet.has(item.factKey)))
        .map(({ id }) => id),
    );
    const proof = results.flatMap<{ quote: string; ids: string[] }>((claim) => {
      const quote = typeof claim.quote === "string" ? claim.quote.trim() : "";
      if (!quote || quote.length > 600 || !value || !matchesMeasurement(value, quote, key)) return [];
      const candidates: unknown[] = Array.isArray(claim.evidenceIds) ? claim.evidenceIds : [];
      const ids = candidates.filter((id): id is string =>
        typeof id === "string" && allowed.has(id) && evidenceContains(excerpts.get(id), quote));
      return ids.length ? [{ quote, ids }] : [];
    })[0];
    if (!value || value.length > 1_000 || !proof) {
      if (!results.length) omitted.push(key);
      unresolved.push(`${key} 缺少可回读的证据或有效结论`);
      continue;
    }
    facts.push({ key, value, quote: proof.quote, evidenceIds: [...new Set(proof.ids)] });
  }
  const summary = factKeys.length ? facts.map(({ key, value }) => `${key} · ${value}`).join("\n")
    : (typeof body?.summary === "string" ? body.summary : text).trim().slice(0, 8_000);
  if (factKeys.length) {
    const verified = new Set(facts.flatMap(({ evidenceIds }) => evidenceIds));
    for (const check of acceptance) {
      check.evidenceIds = check.evidenceIds.filter((id) => verified.has(id));
      check.met &&= check.evidenceIds.length > 0;
    }
  }
  // 验收项的证据交集在上面才确定，不能只按模型自报的 met 或事实条数放行。
  const verified = facts.length === factKeys.length && acceptance.every((item) => item.met) && !unresolved.length;
  if (Array.isArray(body?.unresolved)) {
    const pending = body.unresolved.filter((item): item is string =>
      typeof item === "string" && !!item.trim() && !(verified && emptyFinding(item)));
    if (factKeys.length && pending.length) unresolved.push("子 Agent 报告仍有未完成事项，请回读证据和验收项");
    if (!factKeys.length) unresolved.push(...pending.slice(0, 8).map((item) => item.slice(0, 500)));
  }
  // 仅允许没有给出该键的情况。无效引文、冲突、额外键和模型报告的疑点均不授予例外。
  const omissionOnly = omitted.length > 0 && omitted.length === unresolved.length && facts.length > 0 &&
    acceptance.length > 0 && acceptance.every((check) => check.met) && !body?.review &&
    Array.isArray(body?.unresolved) && !body.unresolved.length;
  return { summary, acceptance, unresolved, facts, ...(omissionOnly && { omittedFactKeys: omitted }) };
}

/** 调度与持久化共用同一判断。允许交接部分已验事实不会把来源状态提升为 completed。 */
export function canSupplyFacts(status: string, role: string, result: TaskResult | undefined, keys: string[]) {
  if (!result || result.status !== status || role === "implementation" || result.writtenPaths?.length ||
    result.dialogue?.unanswered || !result.acceptance.length || result.acceptance.some((item) => !item.met) ||
    !keys.length || !keys.every((key) => result.facts.some((fact) => fact.key === key && fact.quote &&
      fact.evidenceIds.some((id) => result.evidence.some((item) => item.id === id))))) return false;
  if (status === "completed") return !result.unresolved.length;
  return status === "partial" && !!result.omittedFactKeys?.length &&
    result.omittedFactKeys.length === result.unresolved.length &&
    result.progress.blockers.length === 1 && result.progress.blockers[0].code === "acceptance";
}

const normalizeQuote = (text: string) => text.normalize("NFKC").replace(/\s+/g, " ").trim();

function evidenceContains(text: string | undefined, quote: string) {
  if (!text) return false;
  const normalized = normalizeQuote(quote);
  if (normalizeQuote(text).includes(normalized)) return true;
  try {
    const parsed = JSON.parse(text);
    return typeof parsed?.content === "string" && normalizeQuote(parsed.content).includes(normalized);
  } catch { return false; }
}

const numberBody = "(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?";
const parseNum = (raw: string) => Number(raw.replace(/,/g, ""));
const asciiUnitPattern = "(?:mm|cm|km|kg|m|g)(?![a-z])";
const symbolUnitPattern = "(?:°\\s*[CF]?|摄氏度|华氏度|度|%)";
const unitPattern = `(${symbolUnitPattern}|${asciiUnitPattern})`;
const readingPattern = new RegExp(`^([-+]?${numberBody})\\s*${unitPattern}?$`, "i");
// 带符号数值左侧禁止紧邻 ASCII 字母、数字或小数点，避免把日期（2026-05-12）或区间（10-20°C）中的连字符误认成负号；
// 右侧禁止紧邻数字/小数点，英文单位右侧要求非字母边界，避免 200ms 命中 200m、50GB 命中 50g。
const quoteReadingPattern = new RegExp(
  `(?:(?<![a-z0-9.])([-+]${numberBody})|(?<![\\d.])(${numberBody}))(?![\\d.])(?:\\s*${unitPattern})?`,
  "gi",
);

function unitCode(unit: string | undefined) {
  if (!unit) return undefined;
  const value = unit.replace(/\s+/g, "").toLowerCase();
  if (value === "°c" || value === "摄氏度") return "c";
  if (value === "°f" || value === "华氏度") return "f";
  return value === "度" ? "°" : value;
}

/** 完整数值和单位要在引文同一处匹配，避免把“下午 2 点记录 29°C”误用为 2°C，也防止前缀碰撞与连字符负数欺骗。 */
function matchesMeasurement(value: string, quote: string, factKey: string) {
  const declared = /:temp:(c|f)$/.exec(factKey)?.[1];
  const numeric = readingPattern.exec(normalizeQuote(value));
  if (!numeric) return !declared;
  const unit = unitCode(numeric[2]);
  if (declared && unit && declared !== unit) return false;
  const expected = declared ?? unit;
  const readings = normalizeQuote(quote).matchAll(quoteReadingPattern);
  return Array.from(readings).some((item) => parseNum(item[1] ?? item[2]) === parseNum(numeric[1]) && (!expected || unitCode(item[3]) === expected));
}

export function resultToolStatus(status: TerminalTaskStatus): ToolStatus {
  if (status === "completed") return "ok";
  if (status === "cancelled") return "cancelled";
  if (status === "timed-out") return "timeout";
  if (status === "partial" || status === "interrupted") return "unknown";
  if (status === "blocked") return "skipped";
  return "error";
}

/** 保留聊天里的可读正文，同一份结构供任务 API 和父 Agent 检查。 */
export function formatTaskResult(id: string, result: TaskResult) {
  const { summary, ...facts } = result;
  const fence = "```";
  return `${summary || "子 Agent 暂无结论。"}\n\n---\n子任务结果\n\n${fence}json\n${JSON.stringify({ taskId: id, ...facts })}\n${fence}`;
}
