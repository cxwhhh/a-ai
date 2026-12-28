export type BrowserInputAction =
  | { kind: "empty" }
  | { kind: "url"; url: string; title: string }
  | { kind: "search"; query: string }
  | { kind: "invalid-url"; error: string };

const COMMON_WEB_TLDS = new Set([
  "com", "org", "net", "edu", "gov", "io", "dev", "ai", "app", "cn", "jp", "uk", "de",
  "fr", "kr", "tw", "hk", "sg", "co", "me", "xyz", "info", "biz", "site", "tech", "cloud",
  "wiki", "tv", "gg", "cc", "so",
]);

function normalizeHttpUrl(candidate: string): BrowserInputAction {
  const parsed = URL.canParse(candidate) ? new URL(candidate) : null;
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    return { kind: "invalid-url", error: "请输入有效的 http:// 或 https:// 网址" };
  }
  return { kind: "url", url: parsed.href, title: parsed.host || parsed.href };
}

/**
 * 新建页同时接受关键词、网址和文件名。裸域名只匹配常见后缀，保留 README.md、app.ts 的文件候选。
 */
export function parseBrowserInput(
  raw: string,
  options?: { allowBareDomain?: boolean },
): BrowserInputAction {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return { kind: "empty" };

  if (/^https?:\/\//i.test(trimmed) || trimmed.startsWith("//")) {
    const candidate = trimmed.startsWith("//") ? `https:${trimmed}` : trimmed;
    return normalizeHttpUrl(candidate);
  }

  // 仅拦截明确的危险/不支持协议，避免把 "docker: command not found" 这类普通搜索词误判为协议。
  if (/^(?:javascript|data|vbscript|file):/i.test(trimmed) || /^[a-z][a-z\d+.-]*:\/\//i.test(trimmed)) {
    return { kind: "invalid-url", error: "仅支持打开 http:// 或 https:// 网址" };
  }

  if (!/\s/.test(trimmed)) {
    if (/^(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/.*)?$/i.test(trimmed)) {
      return normalizeHttpUrl(`http://${trimmed}`);
    }
    if (/^www\.[a-z\d-]+(?:\.[a-z\d-]+)+(?:\/.*)?$/i.test(trimmed)) {
      return normalizeHttpUrl(`https://${trimmed}`);
    }
    if (options?.allowBareDomain) {
      const m = /^([a-z\d-]+(?:\.[a-z\d-]+)+)(?::\d+)?(?:\/.*)?$/i.exec(trimmed);
      if (m) {
        const labels = m[1].toLowerCase().split(".");
        const tld = labels[labels.length - 1];
        if (COMMON_WEB_TLDS.has(tld)) {
          return normalizeHttpUrl(`https://${trimmed}`);
        }
      }
    }
  }

  return { kind: "search", query: trimmed };
}

/** 生成浏览器搜索页签标题（超长截断）。 */
export function searchTabTitle(query: string): string {
  const trimmed = String(query ?? "").trim();
  if (!trimmed) return "浏览器";
  return trimmed.length > 24 ? `${trimmed.slice(0, 24)}…` : trimmed;
}
