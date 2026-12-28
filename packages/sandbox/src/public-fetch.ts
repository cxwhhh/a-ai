import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { lookup } from "node:dns/promises";
import { isIP, type LookupFunction } from "node:net";
import { Agent, ProxyAgent } from "undici";

export class PrivateAddressError extends Error {}

/** URL 会把 IPv4-mapped IPv6 规范化为两个十六进制组，统一转回 IPv4 再判断。 */
export function isPrivateHost(host: string): boolean {
  const value = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const type = isIP(value);
  if (type === 4) {
    const [a, b, c] = value.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || b === 0 && (c === 0 || c === 2))) ||
      (a === 198 && (b === 18 || b === 19 || b === 51 && c === 100)) || (a === 203 && b === 0 && c === 113);
  }
  if (type === 6) {
    const canonical = new URL(`http://[${value}]/`).hostname.slice(1, -1);
    const mapped = /^::ffff:([\da-f]+):([\da-f]+)$/.exec(canonical);
    if (mapped) {
      const high = parseInt(mapped[1], 16);
      const low = parseInt(mapped[2], 16);
      return isPrivateHost([high >> 8, high & 255, low >> 8, low & 255].join("."));
    }
    // 只接受全球单播地址，排除文档、隧道和特殊用途网段。
    return !/^[23]/.test(canonical) || /^(?:2001:(?:0|db8):|2001::|2002:|3fff:)/.test(canonical);
  }
  return value === "localhost" || value.endsWith(".localhost") || value.endsWith(".local") || value.endsWith(".internal");
}

/**
 * 识别 RFC 2544 基准测试网段 198.18.0.0/15（含 IPv4-mapped IPv6）。
 * Clash / Mihomo / Surge / Sing-box 等 TUN Fake-IP 模式会将公网域名解析到该网段。
 * 注意：字面量直连 http://198.18.0.1 仍会被 isPrivateHost 拦截；仅非私有域名经 DNS 解析命中时放行。
 */
export function isFakeIpAddress(ip: string): boolean {
  const value = ip.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const type = isIP(value);
  if (type === 4) {
    const [a, b] = value.split(".").map(Number);
    return a === 198 && (b === 18 || b === 19);
  }
  if (type === 6) {
    const canonical = new URL(`http://[${value}]/`).hostname.slice(1, -1);
    const mapped = /^::ffff:([\da-f]+):([\da-f]+)$/.exec(canonical);
    if (mapped) {
      const high = parseInt(mapped[1], 16);
      const low = parseInt(mapped[2], 16);
      return isFakeIpAddress([high >> 8, high & 255, low >> 8, low & 255].join("."));
    }
  }
  return false;
}

const allowFakeIp = () => process.env.A_ALLOW_FAKE_IP !== "0";

async function publicAddresses(host: string) {
  if (isPrivateHost(host)) throw new PrivateAddressError("不允许访问本机或内网地址");
  const addresses = await lookup(host, { all: true }).catch(() => {
    throw new Error(`域名解析失败：${host}`);
  });
  const permitFakeIp = allowFakeIp();
  if (!addresses.length || addresses.some(({ address }) => !isIP(address) || (isPrivateHost(address) && !(permitFakeIp && isFakeIpAddress(address))))) {
    throw new PrivateAddressError("不允许访问本机或内网地址（域名解析到了受限地址）");
  }
  return addresses;
}

const lookupPublic: LookupFunction = (host, options, done) => {
  // 传给套接字的是刚检查过的地址，避免两次解析之间改变 DNS 记录。
  void publicAddresses(host).then((addresses) => {
    const matching = options.family ? addresses.filter(({ family }) => family === options.family) : addresses;
    if (!matching.length) return done(new Error("没有符合地址族的公网地址"), "", 0);
    if (options.all) return done(null, matching);
    done(null, matching[0].address, matching[0].family);
  }, (error: Error) => done(error, "", 0));
};
const publicAgent = new Agent({ connect: { lookup: lookupPublic } });

/* ---------------- 代理探测与 NO_PROXY 匹配 ---------------- */

interface SystemProxyConfig {
  http?: string;
  https?: string;
  exceptions: string[];
}

const SYSTEM_PROXY_TTL_MS = 15_000;
let systemProxyCache: { at: number; value: SystemProxyConfig | null } | null = null;
const proxyAgents = new Map<string, ProxyAgent>();

export function resetProxyCache() {
  systemProxyCache = null;
  for (const agent of proxyAgents.values()) void agent.close().catch(() => {});
  proxyAgents.clear();
}

function supportedProxyUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.toString().replace(/\/$/, "");
  } catch {
    return null;
  }
}

function ipv4ToInt(ip: string): number | null {
  if (isIP(ip) !== 4) return null;
  const parts = ip.split(".").map(Number);
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function matchesBypassPattern(hostname: string, rawPattern: string): boolean {
  const pattern = rawPattern.trim().toLowerCase();
  if (!pattern) return false;
  if (pattern === "*") return true;
  if (pattern === "<local>") return !hostname.includes(".");
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (pattern.includes("/")) {
    const [base, bitsStr] = pattern.split("/");
    const bits = Number(bitsStr);
    const hostInt = ipv4ToInt(host);
    const baseInt = ipv4ToInt(base);
    if (hostInt !== null && baseInt !== null && Number.isInteger(bits) && bits >= 0 && bits <= 32) {
      const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
      return (hostInt & mask) === (baseInt & mask);
    }
    return false;
  }
  const cleanPattern = pattern.replace(/:\d+$/, "").replace(/^\*\./, ".");
  if (cleanPattern.startsWith(".")) return host === cleanPattern.slice(1) || host.endsWith(cleanPattern);
  return host === cleanPattern || host.endsWith("." + cleanPattern);
}

function shouldBypassProxy(url: URL, patterns: string[]): boolean {
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return patterns.some((p) => matchesBypassPattern(host, p));
}

function parseScutilProxy(output: string): SystemProxyConfig | null {
  const get = (key: string) => new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, "m").exec(output)?.[1]?.trim();
  const httpOn = get("HTTPEnable") === "1";
  const httpsOn = get("HTTPSEnable") === "1";
  const httpHost = get("HTTPProxy");
  const httpPort = get("HTTPPort");
  const httpsHost = get("HTTPSProxy");
  const httpsPort = get("HTTPSPort");
  const http = httpOn && httpHost && httpPort ? supportedProxyUrl(`http://${httpHost}:${httpPort}`) ?? undefined : undefined;
  const https = httpsOn && httpsHost && httpsPort ? supportedProxyUrl(`http://${httpsHost}:${httpsPort}`) ?? undefined : undefined;
  if (!http && !https) return null;
  const exceptions: string[] = [];
  const block = /ExceptionsList\s*:\s*<array>\s*\{([\s\S]*?)\}/m.exec(output)?.[1];
  if (block) {
    for (const line of block.split("\n")) {
      const m = /^\s*\d+\s*:\s*(.+)$/.exec(line);
      if (m?.[1]) exceptions.push(m[1].trim());
    }
  }
  return { http, https, exceptions };
}

function parseEtcEnvironmentProxy(text: string): SystemProxyConfig | null {
  const vars: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?(HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|http_proxy|https_proxy|all_proxy|no_proxy)\s*=\s*(.+)$/.exec(line);
    if (!m) continue;
    const val = m[2].trim().replace(/^(['"])(.*)\1$/, "$2").trim();
    if (val) vars[m[1]] = val;
  }
  const http = supportedProxyUrl(vars.HTTP_PROXY ?? vars.http_proxy ?? vars.ALL_PROXY ?? vars.all_proxy) ?? undefined;
  const https = supportedProxyUrl(vars.HTTPS_PROXY ?? vars.https_proxy ?? vars.ALL_PROXY ?? vars.all_proxy) ?? undefined;
  if (!http && !https) return null;
  const exceptions = (vars.NO_PROXY ?? vars.no_proxy ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return { http, https, exceptions };
}

function readGsettingsProxy(): SystemProxyConfig | null {
  try {
    const mode = execFileSync("gsettings", ["get", "org.gnome.system.proxy", "mode"], {
      encoding: "utf8", timeout: 1000, stdio: ["ignore", "pipe", "ignore"],
    }).trim().replace(/^'|'$/g, "");
    if (mode !== "manual") return null;
    const getStr = (schema: string, key: string) => execFileSync("gsettings", ["get", schema, key], {
      encoding: "utf8", timeout: 1000, stdio: ["ignore", "pipe", "ignore"],
    }).trim().replace(/^'|'$/g, "");
    const hHost = getStr("org.gnome.system.proxy.http", "host");
    const hPort = Number(getStr("org.gnome.system.proxy.http", "port"));
    const sHost = getStr("org.gnome.system.proxy.https", "host");
    const sPort = Number(getStr("org.gnome.system.proxy.https", "port"));
    const http = hHost && Number.isInteger(hPort) && hPort > 0 ? supportedProxyUrl(`http://${hHost}:${hPort}`) ?? undefined : undefined;
    const https = sHost && Number.isInteger(sPort) && sPort > 0 ? supportedProxyUrl(`http://${sHost}:${sPort}`) ?? undefined : undefined;
    if (!http && !https) return null;
    const rawIgnore = getStr("org.gnome.system.proxy", "ignore-hosts");
    const exceptions = [...rawIgnore.matchAll(/'([^']+)'/g)].map((m) => m[1].trim()).filter(Boolean);
    return { http, https, exceptions };
  } catch {
    return null;
  }
}

function readSystemProxy(): SystemProxyConfig | null {
  if (process.env.A_NO_SYSTEM_PROXY === "1" || process.env.A_AUTO_DETECT_PROXY === "0") return null;
  if (systemProxyCache && Date.now() - systemProxyCache.at < SYSTEM_PROXY_TTL_MS) return systemProxyCache.value;
  let value: SystemProxyConfig | null = null;
  if (process.platform === "darwin") {
    try {
      const out = execFileSync("scutil", ["--proxy"], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] });
      value = parseScutilProxy(out);
    } catch {
      value = null;
    }
  } else if (process.platform === "linux") {
    try {
      if (existsSync(/*turbopackIgnore: true*/ "/etc/environment")) {
        value = parseEtcEnvironmentProxy(readFileSync(/*turbopackIgnore: true*/ "/etc/environment", "utf8"));
      }
    } catch {
      value = null;
    }
    if (!value) value = readGsettingsProxy();
  }
  systemProxyCache = { at: Date.now(), value };
  return value;
}

const DISABLE_PROXY_WORDS = new Set(["off", "none", "direct"]);

/**
 * 解析目标 URL 对应的 HTTP(S) 代理地址：
 *   1. A_HTTP_PROXY 设为 off / none / direct 时显式强制直连（跳过全部环境变量和系统代理）；
 *      空串（""）视为未配置（兼容 Docker Compose `${A_HTTP_PROXY:-}` 缺省空值），继续向下回退；
 *   2. 协议专用环境变量（HTTPS_PROXY / HTTP_PROXY）与 ALL_PROXY；
 *   3. 自动探测系统代理（macOS scutil --proxy，Linux /etc/environment 或 GNOME gsettings；可通过 A_NO_SYSTEM_PROXY=1 或 A_AUTO_DETECT_PROXY=0 关闭）。
 */
export function resolveProxyUrl(url: URL): string | null {
  const explicitRaw = process.env.A_HTTP_PROXY?.trim() ?? "";
  if (explicitRaw) {
    if (DISABLE_PROXY_WORDS.has(explicitRaw.toLowerCase())) return null;
    const explicitProxy = supportedProxyUrl(explicitRaw);
    if (!explicitProxy) return null;
    const noProxy = (process.env.NO_PROXY ?? process.env.no_proxy ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    if (shouldBypassProxy(url, noProxy)) return null;
    return explicitProxy;
  }
  const noProxy = (process.env.NO_PROXY ?? process.env.no_proxy ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const envRaw = (url.protocol === "https:"
    ? (process.env.HTTPS_PROXY?.trim() || process.env.https_proxy?.trim() || process.env.ALL_PROXY?.trim() || process.env.all_proxy?.trim())
    : (process.env.HTTP_PROXY?.trim() || process.env.http_proxy?.trim() || process.env.ALL_PROXY?.trim() || process.env.all_proxy?.trim())) || "";
  if (envRaw) {
    if (DISABLE_PROXY_WORDS.has(envRaw.toLowerCase())) return null;
    const envProxy = supportedProxyUrl(envRaw);
    if (!envProxy) return null;
    if (shouldBypassProxy(url, noProxy)) return null;
    return envProxy;
  }
  const sys = readSystemProxy();
  if (!sys) return null;
  const sysProxy = url.protocol === "https:" ? (sys.https ?? sys.http ?? null) : (sys.http ?? sys.https ?? null);
  if (!sysProxy) return null;
  if (shouldBypassProxy(url, [...noProxy, ...sys.exceptions])) return null;
  return sysProxy;
}

/**
 * 将宿主机代理地址重写为 Docker 沙箱容器可达地址：
 * 宿主机回环（127.0.0.1 / localhost / ::1）改写为 host.docker.internal 并标记 needsHostGateway，
 * 以便 createContainer 注入 `--add-host host.docker.internal:host-gateway`。
 */
export function rewriteProxyForDocker(proxyUrl: string): { url: string; needsHostGateway: boolean } {
  const u = new URL(proxyUrl);
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "127.0.0.1" || host === "localhost" || host === "::1") {
    u.hostname = "host.docker.internal";
    return { url: u.toString().replace(/\/$/, ""), needsHostGateway: true };
  }
  return { url: u.toString().replace(/\/$/, ""), needsHostGateway: false };
}

/** 供沙箱开启联网时注入宿主机代理环境变量，使 curl / pip / npm / requests 可穿越代理。 */
export function resolveHostProxyEnv(): Record<string, string> {
  const httpProxy = resolveProxyUrl(new URL("http://example.com"));
  const httpsProxy = resolveProxyUrl(new URL("https://example.com"));
  const out: Record<string, string> = {};
  if (httpProxy) { out.HTTP_PROXY = httpProxy; out.http_proxy = httpProxy; }
  if (httpsProxy) { out.HTTPS_PROXY = httpsProxy; out.https_proxy = httpsProxy; }
  if (httpProxy || httpsProxy) {
    const sys = !DISABLE_PROXY_WORDS.has((process.env.A_HTTP_PROXY ?? "").trim().toLowerCase())
      ? readSystemProxy()?.exceptions ?? []
      : [];
    const envNoProxy = (process.env.NO_PROXY ?? process.env.no_proxy ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const merged = [...new Set(["localhost", "127.0.0.1", ...envNoProxy, ...sys])];
    if (merged.length) {
      out.NO_PROXY = merged.join(",");
      out.no_proxy = merged.join(",");
    }
  }
  return out;
}

/** 供 Docker 沙箱开启联网（bridge）时注入容器可达的代理环境变量。 */
export function resolveDockerProxyEnv(): { env: Record<string, string>; needsHostGateway: boolean } {
  const rawHttp = resolveProxyUrl(new URL("http://example.com"));
  const rawHttps = resolveProxyUrl(new URL("https://example.com"));
  const env: Record<string, string> = {};
  let needsHostGateway = false;
  if (rawHttp) {
    const mapped = rewriteProxyForDocker(rawHttp);
    env.HTTP_PROXY = mapped.url;
    env.http_proxy = mapped.url;
    needsHostGateway ||= mapped.needsHostGateway;
  }
  if (rawHttps) {
    const mapped = rewriteProxyForDocker(rawHttps);
    env.HTTPS_PROXY = mapped.url;
    env.https_proxy = mapped.url;
    needsHostGateway ||= mapped.needsHostGateway;
  }
  if (rawHttp || rawHttps) {
    const sys = !DISABLE_PROXY_WORDS.has((process.env.A_HTTP_PROXY ?? "").trim().toLowerCase())
      ? readSystemProxy()?.exceptions ?? []
      : [];
    const envNoProxy = (process.env.NO_PROXY ?? process.env.no_proxy ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const merged = [...new Set(["localhost", "127.0.0.1", "host.docker.internal", ...envNoProxy, ...sys])];
    env.NO_PROXY = merged.join(",");
    env.no_proxy = merged.join(",");
  }
  return { env, needsHostGateway };
}

function getProxyAgent(proxyUrl: string): ProxyAgent {
  let agent = proxyAgents.get(proxyUrl);
  if (!agent) {
    agent = new ProxyAgent(proxyUrl);
    if (proxyAgents.size > 8) {
      const oldest = proxyAgents.keys().next().value;
      if (oldest) {
        void proxyAgents.get(oldest)?.close().catch(() => {});
        proxyAgents.delete(oldest);
      }
    }
    proxyAgents.set(proxyUrl, agent);
  }
  return agent;
}

export function httpUrl(input: string | URL) {
  const url = new URL(input);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) {
    throw new Error("只支持不含用户名和密码的 HTTP 或 HTTPS 地址");
  }
  return url;
}

/**
 * 每跳调用时先验字面量目标，阻断本机与内网地址。
 * 若命中代理，则由 ProxyAgent 发起隧道连接（代理侧完成远端 DNS，Fake-IP 域名不再被误拦）；
 * 若直连，则使用 publicAgent 将实际建连限制在通过校验的公网地址（兼容域名解析到 198.18.0.0/15 Fake-IP）。
 */
export async function fetchPublic(url: URL, init: RequestInit, request?: Request) {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isPrivateHost(host)) throw new PrivateAddressError("不允许访问本机或内网地址");
  const proxyUrl = resolveProxyUrl(url);
  if (proxyUrl) {
    const options = { ...init, dispatcher: getProxyAgent(proxyUrl) };
    return fetch(request ?? url, options);
  }
  if (!isIP(host)) {
    await publicAddresses(host);
  }
  const options = { ...init, dispatcher: publicAgent };
  return fetch(request ?? url, options);
}

const TEXT_RESPONSE_BYTES = 2 * 1024 * 1024;

/** 按解压后的实际字节计数，chunked 和压缩响应也受同一上限约束。 */
export async function readBoundedText(res: Response, maxBytes = TEXT_RESPONSE_BYTES) {
  if (!res.body) return "";
  const headers = res.headers;
  if (!headers.has("content-encoding") && Number(headers.get("content-length")) > maxBytes) {
    await res.body.cancel();
    throw new Error(`响应正文超过 ${maxBytes} 字节`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel();
        throw new Error(`响应正文超过 ${maxBytes} 字节`);
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}
