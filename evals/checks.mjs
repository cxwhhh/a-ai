import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";

/** 按完整数字比较，千分位只允许三位一组。以字符串比较，避免大整数丢失精度。 */
export function hasAnswerNumber(answer, expected) {
  const normalize = (s) => {
    const value = String(s).normalize("NFKC");
    if (!/^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(value)) return;
    return value.replaceAll(",", "").replace(/^\+/, "").replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
  };
  const target = normalize(expected);
  if (target === undefined) return false;
  const numbers = answer.normalize("NFKC").match(/[+-]?\d+(?:[,.]\d+)*(?:[eE][+-]?\d+)?/g) ?? [];
  return numbers.some((value) => normalize(value) === target);
}

/** 仅查询本题会话，按插入顺序逐条解压，不把消息、工具参数或数据库内容写进报告。 */
export function checkTraceSelection(filename, sessionId) {
  if (!filename) return "使用已有实例时请用 --trace-db 指定测评实例本地 a.db";
  let db;
  try {
    db = new DatabaseSync(filename, { readOnly: true });
    const groups = new Map();
    for (const row of db.prepare("SELECT meta, payload FROM conversation_trace_entries WHERE session_id=? ORDER BY rowid").iterate(sessionId)) {
      const meta = JSON.parse(row.meta);
      const marked = Object.hasOwn(meta.options ?? {}, "toolSelection");
      if (meta.kind === "request") {
        const payload = JSON.parse(gunzipSync(row.payload, { maxOutputLength: 64 * 1024 * 1024 }).toString("utf8"));
        if (!Array.isArray(payload.messages) || !Array.isArray(payload.tools)) return "模型请求快照不完整";
        if (/"toolSelection"\s*:/.test(JSON.stringify(payload).replaceAll('\\"', '"'))) return "模型请求出现 toolSelection";
      }
      if (meta.kind !== "request" || meta.phase !== "chat") {
        if (marked) return "非主请求含工具选用统计";
        continue;
      }
      if (!meta.runId || !meta.inputId) return "主请求缺少轮次标识";
      const key = JSON.stringify([meta.runId, meta.inputId]);
      if (groups.get(key)) return "末步之前写入了工具选用统计";
      if (marked && !["suggested", "hit", "wasted", "fallbackLoaded"].every((k) => Array.isArray(meta.options.toolSelection?.[k]))) {
        return "工具选用统计格式不完整";
      }
      groups.set(key, marked);
    }
    if (!groups.size || [...groups.values()].includes(false)) return "缺少主请求或末步统计";
    return null;
  } catch {
    return "无法读取或解析本题轨迹";
  } finally {
    db?.close();
  }
}

/** 只比较题目指定的裁决字段，解释中的被否决选项不能代替或覆盖最终答案。 */
export function hasAnswerJson(answer, expected) {
  try {
    const value = JSON.parse(answer.replace(/^```(?:json)?\s*|\s*```$/g, ""));
    return Object.entries(expected).every(([key, target]) => JSON.stringify(value[key]) === JSON.stringify(target));
  } catch {
    return false;
  }
}

/** 分别检查分支数量和完成状态，识别换键重复派发，即使额外分支也已完成。 */
export function checkSubagentTasks(tasks, checks, add, metrics) {
  if (checks.edge) {
    const [from, to] = checks.edge;
    const completed = (id, role) => tasks.some((t) => t.id === id && t.role === role && t.status === "completed");
    add(Boolean(metrics?.edges.some((e) => completed(e.source, from) && completed(e.target, to) &&
      e.accepted != null && e.claimed != null && e.accepted < e.claimed)), `依赖边 ${from} → ${to}，上游验收后下游首次领取`);
  }
  if (checks.providerPeak) {
    const batch = tasks[0]?.workflow?.workflowId;
    const ok = metrics && metrics.peak === checks.providerPeak && metrics.maxLimit === checks.providerPeak &&
      metrics.queued > 0 && !metrics.violations && metrics.samples === metrics.child.requests &&
      batch && tasks.every((t) => t.workflow?.workflowId === batch && t.role === "analysis" && metrics.branches.includes(t.id)) &&
      new Set(tasks.map((t) => t.id)).size === tasks.length && metrics.edges.length === 0;
    add(Boolean(ok), `独立分析分支均有领取记录，连接并发峰值 ${checks.providerPeak} 且发生排队（实测 ${metrics?.peak ?? "未知"}，排队 ${metrics?.queued ?? "未知"}）`);
  }
  if (checks.minCount !== undefined) {
    add(tasks.length >= checks.minCount, `子任务数 ≥ ${checks.minCount}（实际 ${tasks.length}）`);
  }
  if (checks.maxCount !== undefined) {
    add(tasks.length <= checks.maxCount, `子任务数 ≤ ${checks.maxCount}（实际 ${tasks.length}）`);
  }
  if (checks.allCompleted) {
    add(tasks.length > 0 && tasks.every((t) => t.status === "completed"), "所有子任务均已完成");
  }
  if (checks.statuses) {
    for (const expected of checks.statuses) {
      add(tasks.some((t) => t.status === expected), `存在状态为 ${expected} 的子任务（实际 ${tasks.map((t) => t.status).join("、") || "无"}）`);
    }
  }
}

/** 按请求计一次用量。维护调用单列，缺失回执单列，避免把失败重试算作免费。 */
export function workflowMetrics(filename, sessionId) {
  if (!filename || !sessionId) return;
  let db;
  try {
    db = new DatabaseSync(filename, { readOnly: true });
    const usage = () => ({ requests: 0, tokens: 0, missing: 0, estimated: 0 });
    const result = { parent: usage(), child: usage(), maintenance: usage(), total: usage(),
      peak: 0, maxLimit: 0, queued: 0, maxQueueMs: 0, maxFirstTokenMs: null, samples: 0, violations: 0, branches: [], edges: [] };
    const branches = new Set();
    for (const row of db.prepare("SELECT meta FROM conversation_trace_entries WHERE session_id=?").iterate(sessionId)) {
      const m = JSON.parse(row.meta);
      if (m.kind !== "request") continue;
      const maintenance = m.phase === "compact" || m.subagentKind === "review-check";
      const group = maintenance ? result.maintenance : m.taskId ? result.child : result.parent;
      const { usage: u, capacity: s } = m.metrics ?? {};
      for (const bucket of [group, result.total]) {
        bucket.requests++;
        if (![u?.inputTokens, u?.outputTokens].every((n) => Number.isSafeInteger(n) && n >= 0)) bucket.missing++;
        else {
          bucket.tokens += u.inputTokens + u.outputTokens;
          if (u.estimated) bucket.estimated++;
        }
      }
      // 维护可能路由到另一条连接，不能用复核任务补足普通推理的扇出峰值。
      if (group !== result.child || !s) continue;
      result.samples++;
      if (!Number.isSafeInteger(s.active) || !Number.isSafeInteger(s.limit) || s.active < 1 || s.active > s.limit) result.violations++;
      result.peak = Math.max(result.peak, s.active);
      result.maxLimit = Math.max(result.maxLimit, s.limit);
      if (s.queued === true) result.queued++;
      result.maxQueueMs = Math.max(result.maxQueueMs, s.queueMs);
      if (Number.isFinite(s.firstTokenMs)) result.maxFirstTokenMs = Math.max(result.maxFirstTokenMs ?? 0, s.firstTokenMs);
      branches.add(m.taskId);
    }
    if (!result.total.requests) return;
    result.branches = [...branches];
    // seq 只在同一工作流中递增。跨批次用同表插入顺序，不能直接比较两个工作流的 seq。
    result.edges = db.prepare(`SELECT a.id AS source,b.id AS target,
      (SELECT MAX(rowid) FROM workflow_events WHERE task_id=a.id AND kind='accepted') AS accepted,
      (SELECT MIN(rowid) FROM workflow_events WHERE task_id=b.id AND kind='claim') AS claimed
      FROM subagent_tasks b JOIN json_each(b.contract,'$.dependencyIds') d
      JOIN subagent_tasks a ON a.id=d.value AND a.session_id=b.session_id
      WHERE b.session_id=?`).all(sessionId);
    return result;
  } catch {
    return;
  } finally { db?.close(); }
}
