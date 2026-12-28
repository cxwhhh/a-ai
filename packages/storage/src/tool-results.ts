import { toolStatus, type StoredMessage } from "../../protocol/src/lib/shared";
import { estimateTokens } from "../../protocol/src/lib/tokens";
import { fitReadPage, READ_PAGE_CHARS, READ_PAGE_TOKENS, readPageBudget } from "../../protocol/src/lib/tool-result-budget";
import { db } from "./db";
import { resolveReadableSession } from "./history";

const INLINE_TOKENS = 16_000;
/** 常规报告直接进入父上下文，多分支的大型 JSON 仍使用结构化预览。 */
const INLINE_TOKENS_DELEGATION = 4_000;
/** 文件/检索类工具采用更高内联阈值，避免单次 read_file 结果立刻退化为指针 ID 引发多轮分页回读。 */
const INLINE_TOKENS_BY_TOOL: Record<string, number> = {
  read_file: READ_PAGE_TOKENS,
  read_document: READ_PAGE_TOKENS,
  grep: 32_000,
  glob: 32_000,
  list_files: 32_000,
  web_search: 32_000,
  web_fetch: 32_000,
};
const DELEGATION_PREVIEW_TOKENS = 780;
export const TOOL_RESULT_PAGE_CHARS = READ_PAGE_CHARS;
export const delegationResultTools = new Set(["research", "delegate_tasks", "recover_subagent_tasks", "manage_agents"]);
const fieldsByTool: Record<string, readonly string[]> = {
  calculator: ["expression", "result", "value", "unit"],
  query_data: ["columns", "rowCount", "truncated"],
  run_python: ["exitCode", "timedOut"],
  run_command: ["exitCode", "timedOut", "truncated", "log_id", "log_dropped_chars", "log_unavailable", "error_kind", "error_excerpt", "terminal_id", "status", "ranIn", "cwd", "next_cursor"],
  web_fetch: ["title", "url", "status", "truncated"],
  web_search: ["query", "engine", "count"],
  http_request: ["status", "url", "contentType", "truncated"],
  read_file: ["path", "startLine", "endLine", "totalLines", "nextOffset", "nextColumn"],
  read_document: ["path", "pages", "totalChars", "offset", "nextOffset", "truncated"],
  grep: ["pattern", "path", "matches", "truncated"],
  glob: ["pattern", "path", "count", "truncated"],
  archive: ["action", "path", "count"],
};

type ResultFields = NonNullable<StoredMessage["toolResult"]>["fields"];

/** 解析委派工具结果中的围栏 JSON：若内文包含代码块围栏，优先尝试截到最后一个闭合围栏。 */
function parseDelegationFence(content: string): Record<string, unknown> | null {
  const open = /```json[ \t]*\r?\n/i.exec(content);
  if (!open) return null;
  const start = open.index + open[0].length;
  const lastClose = Math.max(content.lastIndexOf("\r\n```"), content.lastIndexOf("\n```"));
  if (lastClose > start) {
    try {
      const parsed = JSON.parse(content.slice(start, lastClose)) as Record<string, unknown>;
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      // 回退到首个闭合围栏
    }
  }
  const lazy = /```json[ \t]*\r?\n([\s\S]*?)\r?\n```/i.exec(content);
  if (!lazy) return null;
  try {
    const parsed = JSON.parse(lazy[1]) as Record<string, unknown>;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/** 从委派工具的围栏 JSON 中提取高层摘要字段，避免多分支大 JSON 灌爆主上下文。 */
function extractDelegationFields(name: string, content: string, fields: ResultFields) {
  const data = parseDelegationFence(content);
  if (!data) return;
  if (name === "delegate_tasks" || name === "recover_subagent_tasks" || name === "manage_agents") {
    if (typeof data.cursor === "number") fields.cursor = data.cursor;
    if (typeof data.outcome === "string") fields.outcome = data.outcome;
    if (typeof data.objective === "string") fields.objective = data.objective.slice(0, 160);
    if (typeof data.batchStatus === "string") fields.batchStatus = data.batchStatus;
    if (Array.isArray(data.results)) {
      fields.branchCount = data.results.length;
      fields.branches = data.results.slice(0, 12).map((item) => {
        const r = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
        const facts = Array.isArray(r.facts) ? r.facts.length : 0;
        const missing = Array.isArray(r.missingFactKeys) ? r.missingFactKeys.length : 0;
        return `${String(r.name ?? r.taskId ?? "分支").slice(0, 32)}(${String(r.status ?? "unknown")},facts=${facts},missing=${missing})`;
      });
    }
  } else if (name === "research") {
    if (typeof data.taskId === "string") fields.taskId = data.taskId.slice(0, 80);
    if (typeof data.status === "string") fields.status = data.status;
    if (Array.isArray(data.facts)) fields.factCount = data.facts.length;
    if (Array.isArray(data.evidence)) fields.evidenceCount = data.evidence.length;
    if (Array.isArray(data.unresolved)) fields.unresolvedCount = data.unresolved.length;
  }
}

/** 长结果只做一次结构化提取，并和正文通过同一条消息提交。 */
export function describeToolResult(name: string, content: string, contextWindow?: number): StoredMessage["toolResult"] {
  const inlineLimit = delegationResultTools.has(name)
    ? INLINE_TOKENS_DELEGATION
    : (Object.hasOwn(INLINE_TOKENS_BY_TOOL, name) ? INLINE_TOKENS_BY_TOOL[name] : INLINE_TOKENS);
  if (estimateTokens(content) <= Math.min(inlineLimit, readPageBudget(contextWindow))) return;
  const fields: ResultFields = { chars: content.length };
  if (delegationResultTools.has(name)) {
    extractDelegationFields(name, content, fields);
    return { name, fields, preview: delegationPreview(content) };
  }
  const keys = Object.hasOwn(fieldsByTool, name) ? fieldsByTool[name] : [];
  if (keys.length && content.startsWith("{")) {
    try {
      const data = JSON.parse(content) as Record<string, unknown>;
      for (const key of keys) {
        const value = data[key];
        if (typeof value === "string") fields[key] = value.slice(0, 256);
        else if (typeof value === "number" || typeof value === "boolean" || value === null) fields[key] = value;
        else if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
          fields[key] = value.slice(0, 20).map((item) => item.slice(0, 80));
        }
      }
    } catch {
      // 非 JSON 的正文照常保留，调用方可分页回读。
    }
  }
  // 没有提取到领域字段时附带一段单行预览，避免模型只看到裸 ID 盲翻。
  if (Object.keys(fields).length === 1) {
    const preview = content.replace(/\s+/g, " ").trim().slice(0, 120);
    if (preview) fields.preview = preview;
  }
  return { name, fields };
}

type DelegationRow = { taskKey?: string; taskId?: string; name?: string; status?: string; canRecover?: boolean; summary?: string;
  writtenPaths?: string[]; missingFactKeys?: string[]; facts?: { key: string; value: string }[];
  verification?: { command: string; exitCode: number | null; timedOut: boolean }[];
  acceptance?: { met: boolean }[]; blockers?: { detail: string }[]; unresolved?: string[]; dialogue?: { unanswered: number } };

/** 主模型需要状态、事实值和缺项来继续。原文、验收细节和证据元数据留给分页回读。 */
function delegationPreview(content: string) {
  const batch = parseDelegationFence(content) as (DelegationRow & { batchStatus?: string; results?: DelegationRow[] }) | null;
  if (!batch) return content.slice(0, 400);
  try {
    const rows = batch.results ?? [batch];
    const text = (value: string | undefined, max: number) => (value ?? "").replace(/\s+/g, " ").slice(0, max);
    const statuses = rows.map((row) => `${row.taskKey ? text(row.taskKey, 64) + " " : ""}${text(row.name, 24) || "子任务"} ${row.status ?? "unknown"} ${row.taskId ?? ""}${row.canRecover ? " 可恢复" : ""}`);
    const details = rows.map((row) => {
      const facts = row.facts?.map((fact) => `${text(fact.key, 100)}=${text(fact.value, 90)}`) ?? [];
      const files = row.writtenPaths?.slice(0, 6).map((file) => `文件 ${text(file, 140)}`) ?? [];
      // 同一测试先失败再通过时，保留各次退出码，减少主模型为还原过程而分页回读。
      const verification = row.verification?.at(-1);
      const attempts = (row.verification?.length ?? 0) > 1
        ? " · 历次退出码 " + row.verification!.map(v => v.timedOut ? "超时" : v.exitCode ?? "未知").join("→") : "";
      const checked = verification ? `验证 ${text(verification.command, 100)} · ${verification.timedOut ? "超时" : `退出码 ${verification.exitCode ?? "未知"}`}${attempts}` : "";
      const gaps = row.missingFactKeys?.length ? [`缺 ${row.missingFactKeys.map((key) => text(key, 70)).join("、")}`] : [];
      const blocker = text(row.blockers?.[0]?.detail ?? row.unresolved?.[0], 115);
      const summary = facts.length ? "" : text(row.summary, 140);
      const pending = row.dialogue?.unanswered ? `${row.dialogue.unanswered} 条补充待回复` : "";
      return [...files, checked, ...facts, ...gaps, blocker, summary, pending].filter(Boolean);
    });
    const lines = [`分工 ${batch.batchStatus ?? (rows.length === 1 ? rows[0].status : "") ?? ""}，共 ${rows.length} 项。`];
    const append = (line: string) => {
      if (estimateTokens([...lines, line].join("\n")) > DELEGATION_PREVIEW_TOKENS) return false;
      lines.push(line);
      return true;
    };
    // 先让各分支都获得状态和回读标识，剩余预算按轮补入事实、文件与缺口。
    let omitted = false;
    const visible = new Set<number>();
    statuses.forEach((line, index) => {
      const kept = append(line);
      if (kept) visible.add(index);
      omitted ||= !kept;
    });
    for (let index = 0; index < Math.max(0, ...details.map((items) => items.length)); index++) {
      details.forEach((items, row) => {
        if (items[index] && (!visible.has(row) || !append(`${text(rows[row].name, 24) || rows[row].taskId} · ${items[index]}`))) omitted = true;
      });
    }
    if (omitted) lines.push("其余分支或详情请分页回读。");
    return lines.join("\n");
  } catch { return content.slice(0, 400); }
}

/**
 * 以消息 ID 回读当前会话（或同项目已开启共享的历史会话）的有效工具结果。摘要覆盖的原消息仍能读取。
 * 传入 query 时在原文中按关键词定位命中片段（不区分大小写），避免在大结果里盲翻偏移。
 */
export function readToolResult(
  userId: string,
  sessionId: string,
  resultId: string,
  offset: number,
  limit: number,
  query?: string,
  targetSessionId?: string,
  contextWindow?: number,
) {
  const readableSessionId = resolveReadableSession(userId, sessionId, targetSessionId);
  if (!readableSessionId) return null;
  const row = db().prepare(`SELECT m.data FROM messages m JOIN sessions s ON s.id = m.session_id
    WHERE m.id = ? AND s.id = ? AND s.user_id = ? AND m.role = 'tool' AND m.superseded_by IS NULL`)
    .get(resultId, readableSessionId, userId);
  if (!row) return null;
  const message = JSON.parse(String(row.data)) as StoredMessage;
  const chars = Array.from(message.content);
  const pageBudget = readPageBudget(contextWindow);
  const meta = {
    resultId, status: toolStatus(message), tool: message.toolResult?.name,
    fields: message.toolResult?.fields ?? {}, totalChars: chars.length,
  };
  const trimmedQuery = query?.trim();
  if (trimmedQuery) {
    const needle = trimmedQuery.toLowerCase();
    const snippetLimit = Math.min(limit, 2_048, Math.floor(pageBudget / 4));
    // 保留实际换行符长度（\r\n 为 2 字符，\n 为 1 字符），并按 Unicode 码点切片，
    // 确保返回的 offset 与无 query 分页完全一致，且截断 Emoji/4 字节字符时绝不劈裂代理对。
    const parts = message.content.split(/(\r?\n)/);
    const hits: { line: number; offset: number; text: string }[] = [];
    let pos = 0;
    let totalMatches = 0;
    let budget = limit;
    let nextOffset: number | null = null;
    for (let i = 0, lineNo = 1; i < parts.length; i += 2, lineNo++) {
      const line = parts[i];
      const eol = parts[i + 1] ?? "";
      const lineChars = Array.from(line);
      const lineLen = lineChars.length;
      const match = pos + lineLen > offset ? line.toLowerCase().indexOf(needle) : -1;
      if (match >= 0) {
        totalMatches++;
        // 工具原文常是单行 JSON，固定取行首会漏掉命中的字段。按码点定位并保留前后文。
        const point = lineLen > snippetLimit ? Array.from(line.slice(0, match)).length : 0;
        const start = Math.max(0, Math.min(lineLen - snippetLimit, point - Math.floor(snippetLimit / 3)));
        const snippetChars = lineChars.slice(start, start + snippetLimit);
        // 至少保证每页推进 1 条命中；若本页已有命中且剩余预算装不下整行，改由下一页从该行完整开始，
        // 避免把命中行拦腰截断（丢失行尾关键词）或让后续短行越序插队。
        // 每个命中还带有行号、偏移和 JSON 字段，密集匹配时限制候选数，仍统计全部命中。
        if (nextOffset === null && hits.length < Math.ceil(pageBudget / 8) && (hits.length === 0 || snippetChars.length <= budget)) {
          hits.push({ line: lineNo, offset: pos + start, text: snippetChars.join("") });
          budget = Math.max(0, budget - snippetChars.length - 1);
        } else if (nextOffset === null) {
          nextOffset = pos;
        }
      }
      pos += lineLen + eol.length;
    }
    // matches 和便于直接阅读的 content 都计入预算，按首条未返回的命中续读。
    const page = fitReadPage(hits.length, pageBudget, count => {
      const matches = hits.slice(0, count);
      return {
        ...meta, query: trimmedQuery, matches, totalMatches,
        content: matches.map((hit) => `L${hit.line}@${hit.offset}: ${hit.text}`).join("\n"),
        nextOffset: hits[count]?.offset ?? nextOffset,
      };
    });
    if (!page) throw new Error("匹配行超过当前窗口预算，请减小 limit 或按 offset 读取原文");
    return page;
  }
  const size = Math.max(0, Math.min(limit, chars.length - offset));
  const page = fitReadPage(size, pageBudget, count => {
    const end = offset + count;
    return { ...meta, content: chars.slice(offset, end).join(""), nextOffset: end < chars.length ? end : null };
  });
  if (!page) throw new Error("当前模型窗口过小，无法容纳工具回执");
  return page;
}
