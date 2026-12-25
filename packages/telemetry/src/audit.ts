import { db } from "../../storage/src/db";

/**
 * 审计日志：审批、命令执行和终端操作分别记账，存在 SQLite 的 audit_log 表。
 * 和对话记录分开存：删了对话，审计记录还在，事后能查“agent 在这台机器上到底执行过什么”。
 *
 * decision：
 *   allowed  审批放行或记录调用，执行成败另看状态、退出码和原因
 *   denied   审批未通过，包括拒绝、过期或取消
 *   blocked  被规则拦下（危险命令、访问授权范围外的路径、读密钥）
 */
export type AuditDecision = "allowed" | "denied" | "blocked";

export interface AuditEntry {
  id: number;
  userId: string;
  sessionId: string;
  tool: string;
  command: string;
  cwd: string;
  sandbox: string;
  decision: AuditDecision;
  reason: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  outputChars: number;
  createdAt: number;
}

/** 审计摘要只遮盖常见凭据格式。历史行读出时也处理，不改写原数据库和对话原文。 */
export function maskAudit(value: string) {
  return value
    .replace(/(https?:\/\/)[^/\s@]+@/gi, "$1***@")
    .replace(/(\b(?:authorization|proxy-authorization|cookie|set-cookie)\s*:\s*)[^\r\n]*/gi, "$1***")
    .replace(/(\b(?:bearer|basic)\s+)[^\s'"]+/gi, "$1***")
    .replace(/((?:\b[\w-]{0,80}(?:password|passwd|token|secret|api[_-]?key))["']?(?:\s*[=:]\s*|\s+))(?:"[^"]*"|'[^']*'|[^\s&;]+)/gi, "$1***");
}

export function audit(e: Omit<AuditEntry, "id" | "createdAt" | "reason" | "exitCode" | "timedOut" | "durationMs" | "outputChars"> & Partial<AuditEntry>) {
  try {
    db()
      .prepare(
        `INSERT INTO audit_log (user_id, session_id, tool, command, cwd, sandbox, decision, reason, exit_code, timed_out, duration_ms, output_chars, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        e.userId,
        e.sessionId,
        e.tool,
        maskAudit(e.command.slice(0, 4000)),
        maskAudit(e.cwd),
        e.sandbox,
        e.decision,
        maskAudit((e.reason ?? "").slice(0, 1000)),
        e.exitCode ?? null,
        e.timedOut ? 1 : 0,
        e.durationMs ?? 0,
        e.outputChars ?? 0,
        Date.now(),
      );
  } catch (err) {
    // 审计写失败不能影响命令本身，但要在服务端日志里看得到
    console.warn("[audit] 写入失败：", err instanceof Error ? err.message : err);
  }
}

/** 某个用户最近的记录，新的在前 */
export function listAudit(userId: string, limit = 200): AuditEntry[] {
  const rows = db()
    .prepare("SELECT * FROM audit_log WHERE user_id = ? ORDER BY id DESC LIMIT ?")
    .all(userId, Math.min(Math.max(limit, 1), 1000)) as Record<string, unknown>[];
  return rows.map((r) => ({
    id: Number(r.id),
    userId: String(r.user_id),
    sessionId: String(r.session_id ?? ""),
    tool: String(r.tool),
    command: maskAudit(String(r.command)),
    cwd: maskAudit(String(r.cwd ?? "")),
    sandbox: String(r.sandbox ?? ""),
    decision: r.decision as AuditDecision,
    reason: maskAudit(String(r.reason ?? "")),
    exitCode: r.exit_code === null ? null : Number(r.exit_code),
    timedOut: !!r.timed_out,
    durationMs: Number(r.duration_ms ?? 0),
    outputChars: Number(r.output_chars ?? 0),
    createdAt: Number(r.created_at),
  }));
}
