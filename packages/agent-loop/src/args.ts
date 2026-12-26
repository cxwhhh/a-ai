/**
 * 把模型给的工具参数（JSON 字符串）解析成对象，尽量“宽容”。
 *
 * 为什么需要：模型不一定每次都给出标准 JSON。实际遇到过的情况：
 *   ""、"null"、"  "                → 没有参数，当成 {}
 *   "{}{}"、'{"a":1}{"a":1}'        → 同一个调用的参数被发了两遍（部分 OpenAI 兼容服务 / 本地模型在流式输出时会重复）
 *   "```json\n{...}\n```"           → 套了一层 markdown 代码块
 *   '{"a":1}\n' + 多余的文字         → 对象后面跟了别的内容
 *   '{"a":1,}'                      → 末尾多一个逗号
 * 以前一律报“参数不是合法 JSON”，模型又看不到自己到底发了什么，只能一遍遍重试同样的错误。
 * 现在：能修就修（取第一个完整的 JSON 对象）；实在修不了，报错里带上收到的原文，让模型知道错在哪。
 */
export function parseToolArgs(raw: string | undefined): {
  ok: true;
  args: Record<string, unknown>
} | {
  ok: false;
  error: string
} {
  const s = String(raw ?? "").trim();
  if (!s || s === "null" || s === "{}") return {
    ok: true,
    args: {}
  };

  const direct = tryObject(s);
  if (direct) return {
    ok: true,
    args: direct
  };

  // 去掉 ```json … ``` 外壳
  const unfenced = s.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  // 取第一个括号配平的 {...}：解决“参数重复两遍”和“后面跟了多余文字”
  const first = firstObject(unfenced);
  const source = first ?? unfenced;
  const { out, offsets } = repairObject(source);
  try {
    const value = JSON.parse(out);
    if (value === null) return { ok: true, args: {} };
    if (typeof value === "object" && !Array.isArray(value)) return { ok: true, args: value };
    return { ok: false, error: "参数必须是一个 JSON 对象，不能传数组或单个值。无参数时传 {}。" };
  } catch (error) {
    const message = error instanceof SyntaxError ? error.message : "JSON 解析失败";
    const location = syntaxOffset(message, out);
    const original = String(raw ?? "");
    const start = original.indexOf(s) + s.indexOf(unfenced) + unfenced.indexOf(source);
    const at = start + (offsets[location] ?? source.length);
    const window = original.slice(Math.max(0, at - 80), at) + "⟦此处⟧" + original.slice(at, at + 80);
    const reason = message.split(/ at position |, (?:\.\.\.)?"/)[0].slice(0, 120);
    return { ok: false, error: `参数不是合法 JSON。原文偏移 ${at}（从 0 开始），${reason}。附近内容：${window}\n参数必须是一个 JSON 对象，无参数时传 {}。` };
  }
}

/** V8 部分版本只给错误附近的片段，前置省略号表示保留了出错位置前十个字符。 */
function syntaxOffset(message: string, text: string): number {
  const position = /at position (\d+)/.exec(message);
  if (position) return Number(position[1]);
  const token = /^Unexpected token '(.)', (\.\.\.)?"([\s\S]*)"(?:\.\.\.)? is not valid JSON$/.exec(message);
  if (token) {
    const from = text.indexOf(token[3]);
    if (from >= 0) return from + (token[2] ? 10 : Math.max(0, token[3].indexOf(token[1])));
  }
  return text.length;
}

function tryObject(s: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(s);
    if (v === null) return {};
    return typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/** 保留已转义内容。只转义字符串中的裸换行和制表符、去掉结构尾逗号，并记录修复前的偏移。 */
function repairObject(s: string) {
  let out = "";
  const offsets: number[] = [];
  let inStr = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (!inStr && c === ",") {
      let j = i + 1;
      while (j < s.length && /\s/.test(s[j])) j++;
      if (s[j] === "}" || s[j] === "]") continue;
    }
    offsets.push(i);
    if (inStr && c === "\\" && i + 1 < s.length) {
      offsets.push(i + 1);
      out += c + s[++i];
    } else if (inStr && (c === "\n" || c === "\r" || c === "\t")) {
      offsets.push(i);
      out += c === "\n" ? "\\n" : c === "\r" ? "\\r" : "\\t";
    } else {
      if (c === '"') inStr = !inStr;
      out += c;
    }
  }
  return { out, offsets };
}

/** 从头扫描，返回第一个括号配平的 {...}（会跳过字符串里的括号和转义） */
function firstObject(s: string): string | null {
  const start = s.indexOf("{");
  if (start === -1) return null;
  let depth = 0;
  let inStr = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (c === "\\") i++;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return s.slice(start, i + 1);
  }
  return null;
}

/**
 * 存进历史之前先把能修的参数修成标准 JSON：
 * 避免模型下次照着 "{}{}" 这样的错误格式生成。修不了的保持原样，执行时按原文定位报错。
 * 严格网关的历史回放兜底由 OpenAI 适配器单独处理，不能用出站占位值执行工具。
 */
export function normalizeArgs(raw: string | undefined): string {
  const r = parseToolArgs(raw);
  if (!r.ok) return String(raw ?? "");
  const s = String(raw ?? "").trim();
  return tryObject(s) && s !== "null" ? s : JSON.stringify(r.args);
}
