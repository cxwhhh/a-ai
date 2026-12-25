import { randomUUID } from "node:crypto";
import { db, tx } from "../../storage/src/db";
import type { ToolContext } from "../../tool-runtime/src/types";

const HEAD = 2000;
const TAIL = 6000;
const MAX_BYTES = 2 * 1024 * 1024;
const ACCOUNT_BYTES = 32 * 1024 * 1024;
const TTL = 7 * 86_400_000;
type Owner = Pick<ToolContext, "userId" | "sessionId">;

/** 到达顺序合并两路输出。模型摘要、实时推送和可回读正文各自限量，超额仍保存末尾诊断。 */
export class TerminalOutput {
  private prefix = "";
  private suffix = "";
  private bytes = 0;
  total = 0;
  push(text: string) {
    this.total += text.length;
    this.suffix = (this.suffix + text).slice(-TAIL);
    if (this.bytes >= MAX_BYTES) return;
    const bytes = Buffer.byteLength(text);
    const remaining = MAX_BYTES - this.bytes;
    this.prefix += bytes <= remaining ? text : Buffer.from(text).subarray(0, remaining).toString().replace(/\uFFFD$/, "");
    this.bytes += Math.min(bytes, remaining);
  }
  get dropped() { return Math.max(0, this.total - HEAD - TAIL); }
  /** 中间报错可能已经不在头尾摘要中。只把首条短证据随失败结果带回，其余按日志检索。 */
  evidence() {
    if (!this.dropped) return undefined;
    const match = /Traceback \(most recent call last\)|(?:ModuleNotFound|Type|Syntax|Reference|Assertion)Error:|error TS\d+|npm (?:ERR!|error)|ERR_PNPM|\bFAILED\b|permission denied|command not found|no space left on device/i.exec(this.prefix);
    if (!match) return undefined;
    return this.prefix.slice(Math.max(0, match.index - 80), match.index + 200).trim();
  }
  get missing() { return this.total - this.prefix.length; }
  text() {
    return this.dropped ? `${this.prefix.slice(0, HEAD)}\n…省略 ${this.dropped} 字…\n${this.suffix}` : this.prefix;
  }
  /** 活动终端只提供快照，结束后再写一次 SQLite，避免每行输出占一次事务。 */
  page(options: Page) { return page(this.prefix, this.missing, options); }
  save(owner: Owner, terminal?: { id: string; status: string }) {
    if ((!this.dropped && !terminal) || !owner.userId) return {};
    const id = terminal?.id ?? randomUUID();
    const now = Date.now();
    try {
      return tx(() => {
        const d = db();
        d.prepare("DELETE FROM terminal_logs WHERE created_at <= ?").run(now - TTL);
        const inserted = d.prepare(`INSERT INTO terminal_logs(id,session_id,created_at,bytes,dropped,final_status,body)
          SELECT ?,id,?,?,?,?,? FROM sessions WHERE id=? AND user_id=?`)
          .run(id, now, Math.max(1024, this.bytes), this.missing, terminal?.status ?? null, this.prefix, owner.sessionId, owner.userId!);
        if (!inserted.changes) return { log_unavailable: true };
        d.prepare(`DELETE FROM terminal_logs WHERE id IN (
          SELECT id FROM (SELECT l.id, SUM(l.bytes) OVER (ORDER BY l.created_at DESC, l.rowid DESC) AS used
            FROM terminal_logs l JOIN sessions s ON s.id=l.session_id WHERE s.user_id=?)
          WHERE used > ?)`).run(owner.userId!, ACCOUNT_BYTES);
        return { log_id: id, log_dropped_chars: this.missing };
      });
    } catch {
      // 日志写满不能让模型误以为命令未执行，特别是有副作用的命令。
      return { log_unavailable: true };
    }
  }
}

export type Page = { cursor?: number; limit?: number; search?: string };
/** 游标按原文字符偏移推进，搜索从游标起找下一个字面值，避免执行模型提供的正则。 */
function page(body: string, missing: number, { cursor = 0, limit = 3000, search }: Page) {
  if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 8000)
    throw new Error("cursor 须为非负整数，limit 范围为 1～8000 字符");
  if (search && search.length > 256) throw new Error("搜索词最多 256 字符");
  const match = search ? body.indexOf(search, cursor) : cursor;
  const start = match < 0 ? body.length : Math.min(body.length, match);
  const end = Math.min(body.length, start + limit);
  return { output: body.slice(start, end), cursor: start, next_cursor: end, has_more: end < body.length,
    ...(search && { found: match >= 0 }), log_dropped_chars: missing };
}

/** 只返回当前账号与对话尚能读取的索引。日志存在不代表进程仍在运行。 */
export function recentLogs(owner: Owner) {
  return db().prepare(`SELECT l.id AS log_id,l.created_at,l.final_status,l.dropped AS log_dropped_chars
    FROM terminal_logs l JOIN sessions s ON s.id=l.session_id
    WHERE s.id=? AND s.user_id=? AND l.created_at>? ORDER BY l.created_at DESC,l.rowid DESC LIMIT 20`)
    .all(owner.sessionId, owner.userId ?? "", Date.now() - TTL);
}

export function readLog(owner: Owner, id: string, options: Page) {
  const row = db().prepare(`SELECT l.body,l.dropped,l.final_status FROM terminal_logs l JOIN sessions s ON s.id=l.session_id
    WHERE l.id=? AND s.id=? AND s.user_id=? AND l.created_at>?`)
    .get(id, owner.sessionId, owner.userId ?? "", Date.now() - TTL);
  if (!row) throw new Error("日志不可用或已过期，只能读取当前对话的终端日志");
  return { ...page(String(row.body), Number(row.dropped), options), final_status: row.final_status };
}

/** 只给出排查顺序，不能凭错误类型自动安装、删文件、扩大权限或重放有副作用的命令。 */
export function recoveryHint(kind?: string) {
  switch (kind) {
    case "dependency_missing": case "command_not_found": return "先用 inspect_project 核对项目和锁文件，再用 get_environment 检查程序，确认依赖来源后再处理。";
    case "path_not_found": return "核对 ranIn 和 list_files 的结果，修正 cwd 后再验证。";
    case "readonly_filesystem": case "permission_denied": return "检查授权和目录写权限，临时产物使用可写临时目录，不要自行提权。";
    case "port_in_use": return "先用 list_terminals 排查本轮重复服务，不要停止未知进程。";
    case "network_disabled": case "network_error": return "核对 get_environment 的网络策略和目标地址，未恢复前不要反复请求。";
    case "disk_full": case "out_of_memory": return "检查资源配额，缩小任务或降低并发，不要自动删除工作区数据。";
    case "timeout": return "先核实已产生的文件和进程状态，确认可安全重试后再调整超时。";
    case "test_failed": case "build_failed": return "优先定位第一条失败证据，有 log_id 时用 read_terminal 搜索，修复后复跑同一验证。";
  }
}

/** 退出码始终由真实进程提供。诊断只用于指导下一步，不能当作成功证据。 */
export function diagnose(command: string, code: number | null, timeout: boolean, text: string, network: boolean) {
  if (timeout) return "timeout";
  if (code === 0) return undefined;
  if (/sandbox-exec:.*sandbox_apply/i.test(text)) return "sandbox_error";
  if (/read-only file system|EROFS/i.test(text)) return "readonly_filesystem";
  if (/no space left|ENOSPC|disk quota exceeded/i.test(text)) return "disk_full";
  if (/out of memory|heap limit|MemoryError/i.test(text)) return "out_of_memory";
  if (/EADDRINUSE|address already in use/i.test(text)) return "port_in_use";
  if (/Cannot find (?:module|package)|ModuleNotFoundError|ERR_MODULE_NOT_FOUND/i.test(text)) return "dependency_missing";
  if (/permission denied|EACCES|operation not permitted/i.test(text)) return "permission_denied";
  if (/command not found/i.test(text)) return "command_not_found";
  if (/no such file|not a directory|ENOENT|AAI_CWD_INVALID/i.test(text)) return "path_not_found";
  if (/ENOTFOUND|EAI_AGAIN|ENETUNREACH|could not resolve|network is unreachable|name resolution/i.test(text))
    return network ? "network_error" : "network_disabled";
  if (/\b(?:pytest|test|ctest|unittest)\b/.test(command)) return "test_failed";
  if (/\b(?:build|tsc|typecheck|make|cmake|compile)\b/.test(command)) return "build_failed";
  return "exit";
}
