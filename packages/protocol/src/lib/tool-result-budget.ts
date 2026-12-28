import { estimateTokens } from "./tokens";

/** 文件、文档和历史回读共用单页上限。每个估算 token 最多对应 4 个 UTF-16 单元。 */
export const READ_PAGE_TOKENS = 48_000;
export const READ_PAGE_CHARS = 160_000;
/** 主线程历史和子任务证据的默认回读长度，按 Unicode 码点计数。 */
export const DEFAULT_RECALL_CHARS = 64_000;

/** 小窗口为系统提示、其它消息和输出留出空间。整轮合计仍由上下文引擎控制。 */
export function readPageBudget(contextWindow?: number) {
  return contextWindow && contextWindow > 0
    ? Math.min(READ_PAGE_TOKENS, Math.max(256, Math.floor(contextWindow * 0.4)))
    : READ_PAGE_TOKENS;
}

/**
 * 按实际文本或 JSON 估算，包含行号、转义和游标。通常整页一次通过，超限才二分缩短。
 * render 必须随长度重算游标，不能直接截断序列化结果。连一个单位也装不下时由调用方处理。
 */
export function fitReadPage<T>(size: number, budget: number, render: (size: number) => T): T | undefined {
  const fits = (page: T) => estimateTokens(typeof page === "string" ? page : JSON.stringify(page)) <= budget;
  const full = render(size);
  if (fits(full)) return full;
  let low = 1;
  let high = size - 1;
  let best: T | undefined;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const page = render(mid);
    if (fits(page)) {
      best = page;
      low = mid + 1;
    } else high = mid - 1;
  }
  return best;
}

/** 文档和超长单行按 UTF-16 偏移续读，页边界不可拆开 emoji 等代理对。 */
export function safePageEnd(text: string, end: number) {
  return end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]) && /[\uDC00-\uDFFF]/.test(text[end]) ? end - 1 : end;
}
