import { fetchPublic } from "../../sandbox/src/public-fetch";
import { decode } from "./web-fetch";
import type { Tool } from "../../tool-runtime/src/types";

/**
 * 网页搜索：给关键词，返回一组 {title, url, snippet}。
 *
 * 默认搜索策略（无需 API Key 即可工作）：
 *   1. 若配置了 GOOGLE_SEARCH_API_KEY + GOOGLE_SEARCH_CX → Google Custom Search JSON API → 失败回退百度
 *   2. 若配置了 TAVILY_API_KEY → Tavily → 失败回退 Google → 百度
 *   3. 若配置了 BRAVE_SEARCH_API_KEY → Brave → 失败回退 Google → 百度
 *   4. 默认无 Key → 优先 Google 网页搜索；遇到超时、网络错误、反爬人机验证或空结果时自动切换百度
 *
 * 所有出站请求统一走 fetchPublic，自动复用宿主机代理（HTTPS_PROXY / HTTP_PROXY / A_HTTP_PROXY / macOS 系统代理）并兼容 Clash/Mihomo Fake-IP。
 */
export interface Hit {
  title: string;
  url: string;
  snippet: string;
}

export interface InternetSearchOptions {
  maxResults?: number;
  signal?: AbortSignal;
  googleTimeoutMs?: number;
  baiduTimeoutMs?: number;
}

export interface InternetSearchResult {
  query: string;
  results: Hit[];
}

type EngineName = "google-api" | "tavily" | "brave" | "google" | "baidu";

function sanitizeSearchHits(raw: Hit[], max: number): Hit[] {
  const out: Hit[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const title = String(item.title ?? "").trim();
    const url = String(item.url ?? "").trim();
    if (!title || !url || seen.has(url)) continue;
    if (!URL.canParse(url)) continue;
    const protocol = new URL(url).protocol;
    if (protocol !== "http:" && protocol !== "https:") continue;
    seen.add(url);
    out.push({ title, url, snippet: String(item.snippet ?? "").trim() });
    if (out.length >= max) break;
  }
  return out;
}

/**
 * 供前端浏览器工作台使用的静默互联网搜索：
 * 固定优先 Google（配置 GOOGLE_SEARCH_API_KEY + GOOGLE_SEARCH_CX 时走官方 JSON API，否则走网页 HTML）；
 * Google 超时、网络异常、触发人机验证或返回空结果时，在后端静默切换百度。
 * 返回值与失败文案均不暴露当前引擎或切换过程，避免前端感知底层切换逻辑。
 */
export async function searchInternetGoogleFirst(
  query: string,
  options?: InternetSearchOptions,
): Promise<InternetSearchResult> {
  const q = String(query ?? "").trim();
  if (!q) throw new Error("请输入搜索关键词");
  if (q.length > 500) throw new Error("搜索关键词过长");
  const n = Math.min(Math.max(1, Math.floor(Number(options?.maxResults) || 10)), 10);
  const googleTimeoutMs = options?.googleTimeoutMs ?? 6_000;
  const baiduTimeoutMs = options?.baiduTimeoutMs ?? 10_000;

  const googleProvider: (q: string, n: number, signal: AbortSignal) => Promise<Hit[]> =
    process.env.GOOGLE_SEARCH_API_KEY && process.env.GOOGLE_SEARCH_CX ? googleApi : googleHtml;
  const chain: { run: (q: string, n: number, signal: AbortSignal) => Promise<Hit[]>; timeoutMs: number }[] = [
    { run: googleProvider, timeoutMs: googleTimeoutMs },
    { run: baidu, timeoutMs: baiduTimeoutMs },
  ];

  for (const provider of chain) {
    if (options?.signal?.aborted) throw options.signal.reason ?? new Error("搜索已取消");
    const timeout = AbortSignal.timeout(provider.timeoutMs);
    const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    try {
      const results = sanitizeSearchHits(await provider.run(q, n, signal), n);
      if (results.length > 0) {
        return { query: q, results };
      }
    } catch (err) {
      if (options?.signal?.aborted) throw err;
      // 静默回退到下一个引擎，不向调用方透出底层切换细节。
    }
  }

  throw new Error("暂时无法获取搜索结果，请检查网络连接后重试");
}

function searchSettings() {
  return process.env.A_DESKTOP === "1" ? "桌面应用的「打开设置文件 a-ai.env」" : "服务端的搜索环境变量（源码启动读取 .env.local）";
}

function searchConfigHint() {
  return `可检查代理/网络配置，或在${searchSettings()}配置 GOOGLE_SEARCH_API_KEY + GOOGLE_SEARCH_CX 或 TAVILY_API_KEY。`;
}

export const webSearch: Tool<{
  query: string;
  max_results?: number
}> = {
  parallelSafe: true,
  meta: { effect: "readonly", rejectUnknownArgs: true },
  spec: {
    name: "web_search",
    description:
      "用搜索引擎搜索网页（默认 Google，失败后自动切换百度），返回 {query, engine, fallbackFrom?, results: [{title, url, snippet}]}。" +
      "即使沙箱命令断网，本工具也在服务端直接运行并自动使用系统代理。" +
      "适合：需要最新信息（新闻、价格、版本、文档、报错的解决办法），或不知道确切网址。snippet 只是摘要，需要细节时再用 web_fetch 打开最相关的 1~3 个网址。" +
      "不要用于：已经有网址时（直接 web_fetch）；工作区里的文件（用 grep / glob）；你本来就确定知道的常识。",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "搜索关键词。例：pandas read_excel engine openpyxl 报错、2026 日本 AI agent 求人"
        },
        max_results: {
          type: "integer",
          description: "返回几条，默认 6，最多 10"
        },
      },
      required: ["query"],
    },
  },
  async run({ query, max_results }, ctx) {
    const q = String(query ?? "").trim();
    if (!q) throw new Error("query 不能为空。写几个具体的关键词，例：pandas read_excel 中文乱码");
    const n = Math.min(Math.max(1, Math.floor(Number(max_results) || 6)), 10);

    const chain: [EngineName, (q: string, n: number, signal: AbortSignal) => Promise<Hit[]>][] = [];
    if (process.env.GOOGLE_SEARCH_API_KEY && process.env.GOOGLE_SEARCH_CX) {
      chain.push(["google-api", googleApi], ["baidu", baidu]);
    } else if (process.env.TAVILY_API_KEY) {
      chain.push(["tavily", tavily], ["google", googleHtml], ["baidu", baidu]);
    } else if (process.env.BRAVE_SEARCH_API_KEY) {
      chain.push(["brave", brave], ["google", googleHtml], ["baidu", baidu]);
    } else {
      chain.push(["google", googleHtml], ["baidu", baidu]);
    }

    const errors: string[] = [];
    let fallbackFrom: string | undefined;

    for (const [engine, search] of chain) {
      const timeout = AbortSignal.timeout(12_000);
      const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
      try {
        const results = await search(q, n, signal);
        if (!results.length) {
          throw new Error(`${engine} 未返回有效结果`);
        }
        return {
          content: JSON.stringify({
            query: q,
            engine,
            ...(fallbackFrom ? { fallbackFrom } : {}),
            results: results.slice(0, n),
          }),
        };
      } catch (e) {
        if (ctx.signal?.aborted) throw e;
        const err = e as Error & { cause?: { code?: string; message?: string } };
        const detail = err.name === "TimeoutError"
          ? `${engine} 搜索超时（12 秒）`
          : err.message === "fetch failed"
            ? `连不上 ${engine}（${err.cause?.code ?? "网络错误"}）`
            : err.message;
        errors.push(detail);
        if (!fallbackFrom) fallbackFrom = engine;
      }
    }

    throw new Error(`全部搜索引擎均失败：${errors.join("；")}。${searchConfigHint()}`);
  },
};

async function googleApi(q: string, n: number, signal: AbortSignal): Promise<Hit[]> {
  const url = new URL("https://www.googleapis.com/customsearch/v1");
  url.searchParams.set("key", process.env.GOOGLE_SEARCH_API_KEY!);
  url.searchParams.set("cx", process.env.GOOGLE_SEARCH_CX!);
  url.searchParams.set("q", q);
  url.searchParams.set("num", String(Math.min(n, 10)));
  const res = await fetchPublic(url, { signal, headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(searchHttpError("Google Custom Search", "GOOGLE_SEARCH_API_KEY", res.status));
  const data = (await res.json()) as { items?: { title?: string; link?: string; snippet?: string }[] };
  return (data.items ?? []).map((r) => ({
    title: strip(r.title ?? ""),
    url: r.link ?? "",
    snippet: clip(strip(r.snippet ?? "")),
  })).filter((r) => r.title && r.url);
}

async function tavily(q: string, n: number, signal: AbortSignal): Promise<Hit[]> {
  const res = await fetchPublic(new URL("https://api.tavily.com/search"), {
    method: "POST",
    signal,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${process.env.TAVILY_API_KEY}`,
    },
    body: JSON.stringify({ query: q, max_results: n }),
  });
  if (!res.ok) throw new Error(searchHttpError("Tavily", "TAVILY_API_KEY", res.status));
  const data = (await res.json()) as { results?: { title?: string; url?: string; content?: string }[] };
  return (data.results ?? []).map((r) => ({
    title: r.title ?? "",
    url: r.url ?? "",
    snippet: clip(r.content ?? ""),
  }));
}

async function brave(q: string, n: number, signal: AbortSignal): Promise<Hit[]> {
  const url = new URL(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(q)}&count=${n}`);
  const res = await fetchPublic(url, {
    signal,
    headers: {
      Accept: "application/json",
      "X-Subscription-Token": process.env.BRAVE_SEARCH_API_KEY!,
    },
  });
  if (!res.ok) throw new Error(searchHttpError("Brave", "BRAVE_SEARCH_API_KEY", res.status));
  const data = (await res.json()) as { web?: { results?: { title?: string; url?: string; description?: string }[] } };
  return (data.web?.results ?? []).map((r) => ({
    title: strip(r.title ?? ""),
    url: r.url ?? "",
    snippet: clip(strip(r.description ?? "")),
  }));
}

const BROWSER_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

async function googleHtml(q: string, n: number, signal: AbortSignal): Promise<Hit[]> {
  const url = new URL("https://www.google.com/search");
  url.searchParams.set("q", q);
  url.searchParams.set("num", String(Math.min(n + 2, 10)));
  url.searchParams.set("hl", "zh-CN");
  url.searchParams.set("gbv", "1");
  const res = await fetchPublic(url, {
    signal,
    headers: {
      "User-Agent": BROWSER_UA,
      Accept: "text/html,application/xhtml+xml",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    },
  });
  if (!res.ok) throw new Error(`Google 搜索失败（HTTP ${res.status}）`);
  const html = await res.text();
  if (/unusual traffic|recaptcha|sorry\/index|enablejs/i.test(html) && !html.includes("/url?q=")) {
    throw new Error("Google 触发反爬或要求人机验证");
  }
  const hits = parseGoogleHtml(html, n);
  if (!hits.length) throw new Error("Google 未解析到有效搜索结果");
  return hits;
}

/** 解析 Google 轻量 HTML 结果（同时兼容 /url?q= 跳转与直链 h3 块）。 */
export function parseGoogleHtml(html: string, max: number): Hit[] {
  const hits: Hit[] = [];
  const seen = new Set<string>();

  const pushHit = (rawUrl: string, rawTitle: string, rawSnippet: string) => {
    const url = unwrapGoogleUrl(decode(rawUrl));
    const title = strip(rawTitle);
    if (!url || !title || seen.has(url)) return;
    if (/^https?:\/\/(?:www\.|accounts\.|support\.)?google\./i.test(url)) return;
    seen.add(url);
    hits.push({ title, url, snippet: clip(strip(rawSnippet)) });
  };

  // 模式 1：gbv=1 / 精简版：<a href="/url?q=..."><h3...>标题</h3></a>
  const linkRe = /<a[^>]+href="([^"]*\/url\?q=[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  for (const m of html.matchAll(linkRe)) {
    const inner = m[2];
    const h3 = /<h3[^>]*>([\s\S]*?)<\/h3>/i.exec(inner);
    const titleRaw = h3 ? h3[1] : inner;
    const after = html.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 1200);
    const snipMatch = /<div[^>]+class="[^"]*(?:BNeawe|VwiC3b|s3v9rd)[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(after);
    pushHit(m[1], titleRaw, snipMatch?.[1] ?? "");
    if (hits.length >= max) return hits;
  }

  // 模式 2：常规 HTML 结果块：<a href="https://..."><h3>标题</h3></a>
  const cardRe = /<a[^>]+href="(https?:\/\/[^"]+)"[^>]*>\s*<h3[^>]*>([\s\S]*?)<\/h3>/gi;
  for (const m of html.matchAll(cardRe)) {
    const after = html.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 1200);
    const snipMatch = /<div[^>]+class="[^"]*(?:VwiC3b|BNeawe|s3v9rd)[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(after);
    pushHit(m[1], m[2], snipMatch?.[1] ?? "");
    if (hits.length >= max) break;
  }

  return hits;
}

function unwrapGoogleUrl(href: string): string {
  if (/^\/url\?/.test(href) || /^https?:\/\/(?:www\.)?google\.[^/]+\/url\?/i.test(href)) {
    try {
      const full = new URL(href.startsWith("/") ? `https://www.google.com${href}` : href);
      const q = full.searchParams.get("q") || full.searchParams.get("url");
      if (q && /^https?:\/\//i.test(q)) return q;
    } catch {
      return "";
    }
    return "";
  }
  return /^https?:\/\//i.test(href) ? href : "";
}

async function baidu(q: string, n: number, signal: AbortSignal): Promise<Hit[]> {
  const url = new URL("https://www.baidu.com/s");
  url.searchParams.set("wd", q);
  url.searchParams.set("rn", String(Math.min(n + 2, 10)));
  const res = await fetchPublic(url, {
    signal,
    headers: {
      "User-Agent": BROWSER_UA,
      Accept: "text/html,application/xhtml+xml",
      "Accept-Language": "zh-CN,zh;q=0.9",
    },
  });
  if (!res.ok) throw new Error(`百度搜索失败（HTTP ${res.status}）`);
  const html = await res.text();
  if (/wappass\.baidu\.com|百度安全验证/i.test(html) && !html.includes("c-container")) {
    throw new Error("百度触发安全验证");
  }
  const hits = parseBaiduHtml(html, n);
  if (!hits.length) throw new Error("百度未解析到有效搜索结果");
  return hits;
}

/** 解析百度网页搜索 HTML 结果（优先取卡片 mu 真实链接，回退 result 跳转链接）。 */
export function parseBaiduHtml(html: string, max: number): Hit[] {
  const hits: Hit[] = [];
  const seen = new Set<string>();
  const openRe = /<div\b([^>]*\bclass="[^"]*\bresult\b[^"]*"[^>]*)>/gi;
  const starts = [...html.matchAll(openRe)];

  for (let i = 0; i < starts.length; i++) {
    const startIdx = (starts[i].index ?? 0) + starts[i][0].length;
    const endIdx = i + 1 < starts.length ? (starts[i + 1].index ?? html.length) : html.length;
    const openAttrs = starts[i][1];
    const block = html.slice(startIdx, endIdx);
    const muMatch = /\bmu="(https?:\/\/[^"]+)"/i.exec(openAttrs) ?? /\bmu="(https?:\/\/[^"]+)"/i.exec(block);
    const h3Match = /<h3[^>]*>[\s\S]*?<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!h3Match) continue;
    const rawUrl = decode(muMatch?.[1] || h3Match[1]);
    const url = rawUrl.startsWith("//") ? `https:${rawUrl}` : rawUrl;
    const title = strip(h3Match[2]);
    if (!title || !/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    const snipMatch =
      /class="[^"]*(?:content-right_[\w-]+|c-abstract|c-span-last)[^"]*"[^>]*>([\s\S]*?)<\/(?:div|span)>/i.exec(block);
    hits.push({ title, url, snippet: clip(strip(snipMatch?.[1] ?? "")) });
    if (hits.length >= max) break;
  }

  return hits;
}

function searchHttpError(provider: string, key: string, status: number) {
  const hint = status === 401 || status === 403 ? `请在${searchSettings()}核对 ${key} 和账户权限。`
    : status === 429 ? "请检查搜索服务的调用频率或配额。" : "";
  return `${provider} 搜索失败（HTTP ${status}）。${hint}`;
}

/** 去掉 HTML 标签（标题里的 <b> / <em> 高亮）并还原实体 */
const strip = (s: string) => decode(s.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
const clip = (s: string) => (s.length > 400 ? s.slice(0, 400) + "…" : s);
