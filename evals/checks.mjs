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
export function checkSubagentTasks(tasks, checks, add) {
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
