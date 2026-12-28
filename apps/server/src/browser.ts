import { existsSync } from "node:fs";
import { chromium, type Browser, type Page, type CDPSession } from "playwright-core";
import { browserKeys, searchPageUrl, type BrowserInput, type BrowserRequest } from "../../../packages/protocol/src/browser";
import { fetchPublic, httpUrl, isPrivateHost } from "../../../packages/sandbox/src/public-fetch";

/** 每个正在显示的右栏独占临时浏览器。切换页签主动关闭，断网时由超时兜底。 */
type Session = {
  owner: string;
  controller: AbortController;
  timer: ReturnType<typeof setTimeout>;
  browser?: Browser;
  page?: Page;
  cdp?: CDPSession;
  busy: boolean;
  pending: number;
};
const sessions = new Map<string, Session>();
const idleMs = 60_000;

async function close(id: string, session: Session) {
  if (sessions.get(id) !== session) return;
  sessions.delete(id);
  clearTimeout(session.timer);
  session.controller.abort();
  await session.browser?.close().catch(() => {});
}

export async function closeBrowsers() {
  await Promise.all(Array.from(sessions, ([id, session]) => close(id, session)));
}

/** 浏览器只能打开标准端口的公网网页。每个子资源和重定向同样要走 fetchPublic 的 DNS / 代理策略。 */
function target(raw: string) {
  const url = httpUrl(raw);
  if (url.port || isPrivateHost(url.hostname)) throw new Error("仅允许公网网页");
  return url;
}

/** Chromium 的 Fetch 事件逐跳触发，能覆盖搜索引擎的跳转链接。只传递浏览器自己的请求头。 */
async function loadResource(cdp: CDPSession, session: Session, event: {
  requestId: string; request: { url: string; method: string; headers: Record<string, string> }; resourceType: string;
}) {
  const { requestId, request: req } = event;
  const deny = () => cdp.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }).catch(() => {});
  if (session.pending >= 32 || !["GET", "HEAD"].includes(req.method) || event.resourceType === "Media") return deny();
  session.pending++;
  try {
    const url = target(req.url);
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (/^(accept|accept-language|user-agent|cookie|referer|origin|sec-fetch-\w+|sec-ch-ua[\w-]*)$/i.test(key)) headers.set(key, value);
    }
    const signal = AbortSignal.any([session.controller.signal, AbortSignal.timeout(12_000)]);
    const response = await fetchPublic(url, { method: req.method, headers, redirect: "manual", signal });
    // fetch 已经解压正文，按解压后的字节限制内存。保留站点安全策略，禁止透传连接层头部。
    const output = new Headers(response.headers);
    for (const key of ["content-encoding", "content-length", "transfer-encoding", "connection", "alt-svc"]) output.delete(key);
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (response.body) {
      const reader = response.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > 6 * 1024 * 1024) throw new Error("网页资源过大");
          chunks.push(value);
        }
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    }
    if (output.has("location")) target(new URL(output.get("location")!, url).href);
    const responseHeaders = Array.from(output, ([name, value]) => ({ name, value }));
    await cdp.send("Fetch.fulfillRequest", {
      requestId, responseCode: response.status, responseHeaders, body: Buffer.concat(chunks).toString("base64"),
    });
  } catch {
    await deny();
  } finally {
    session.pending--;
  }
}

type Open = Extract<BrowserRequest, { action: "open" }>;
function viewport(request: Open | Extract<BrowserRequest, { action: "frame" }>) {
  return { width: Math.max(280, Math.min(1920, request.width)), height: Math.max(160, Math.min(1400, request.height)) };
}

async function start(session: Session, request: Open) {
  const executablePath = process.env.A_BROWSER_EXECUTABLE || ["/usr/bin/chromium", "/usr/bin/google-chrome", chromium.executablePath()].find(p => existsSync(p));
  // 不复用登录资料。未被 Fetch 接管的连接一律指向不可用的代理，不能直接访问服务器内网。
  const browser = await chromium.launch({
    ...(executablePath ? { executablePath } : { channel: "chrome" }),
    headless: true, chromiumSandbox: true, timeout: 15_000,
    // 仅保留浏览器启动所需的系统变量，服务端凭据不进入浏览器子进程。
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(HOME|USER|PATH|TMPDIR|TEMP|TMP|SYSTEMROOT|LOCALAPPDATA|USERPROFILE|LANG|DISPLAY|XDG_RUNTIME_DIR)$/i.test(key))),
    proxy: { server: "http://127.0.0.1:1" },
    args: ["--proxy-bypass-list=<-loopback>", "--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
  });
  if (session.controller.signal.aborted) {
    await browser.close();
    throw new Error("已关闭");
  }
  session.browser = browser;
  const context = await browser.newContext({
    viewport: viewport(request), locale: "zh-CN", colorScheme: "dark",
    serviceWorkers: "block", acceptDownloads: false, permissions: [],
  });

  const page = await context.newPage();
  session.page = page;
  const cdp = await context.newCDPSession(page);
  session.cdp = cdp;
  await cdp.send("Page.enable");
  cdp.on("Fetch.requestPaused", event => void loadResource(cdp, session, event));
  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "http*" }] });
  page.setDefaultTimeout(10_000);
  // 搜索结果可能带 target="_blank"。把新页面的目标放回当前页，后退仍可回到搜索引擎。
  context.on("page", popup => void popup.close().catch(() => {}));
  cdp.on("Page.windowOpen", ({ url, userGesture }) => {
    if (userGesture && /^https?:\/\//i.test(url)) void page.goto(url, { waitUntil: "commit" }).catch(() => {});
  });
  const navigate = async (url: string) => {
    const response = await page.goto(target(url).href, { waitUntil: "domcontentloaded" });
    if (!response?.ok() || new URL(page.url()).pathname.startsWith("/sorry/")) throw new Error("无法加载网页");
  };
  if (request.query) {
    try {
      await navigate(searchPageUrl(request.query));
      // 入口文档可能先成功返回，随后才跳转到验证页。没有结果时再试百度。
      await page.locator("#search h3, #rso h3").first().waitFor({ state: "visible", timeout: 3500 });
    } catch {
      session.controller.signal.throwIfAborted();
      await navigate(searchPageUrl(request.query, "baidu"));
    }
  } else {
    await navigate(request.url || "https://www.google.com/");
  }
  // 初始空页、失败引擎和验证跳转都不应成为后退目标。
  await cdp.send("Page.resetNavigationHistory");
  return page;
}

function validInput(input: BrowserInput) {
  if (!input) return false;
  switch (input.kind) {
    case "text": return typeof input.text === "string" && input.text.length <= 1000;
    case "key": return browserKeys.includes(input.key);
    case "back": return true;
    case "scroll":
    case "click":
      return Number.isFinite(input.x) && input.x >= 0 && input.x <= 1 &&
        Number.isFinite(input.y) && input.y >= 0 && input.y <= 1 &&
        (input.kind !== "scroll" || Number.isFinite(input.delta) && Math.abs(input.delta) <= 3000);
    default: return false;
  }
}

async function interact(page: Page, input: BrowserInput) {
  const { width, height } = page.viewportSize()!;
  switch (input.kind) {
    case "back": await page.goBack({ waitUntil: "commit" }); break;
    case "key": await page.keyboard.press(input.key); break;
    case "text": await page.keyboard.insertText(input.text); break;
    case "click": await page.mouse.click(input.x * width, input.y * height); break;
    case "scroll":
      await page.mouse.move(input.x * width, input.y * height);
      await page.mouse.wheel(0, input.delta);
      break;
  }
}

function error(message: string, status: number) {
  return Response.json({ error: message }, { status, headers: { "Cache-Control": "no-store" } });
}

/** id 只用于区分同一用户的多个窗口。每次读取、操作、释放都重新核对认证用户。 */
export async function browserFrame(owner: string, request: BrowserRequest, signal: AbortSignal) {
  if (typeof request?.id !== "string" || !/^[a-f0-9]{32}$/.test(request.id)) return error("浏览标识无效", 400);
  const { id } = request;
  let session = sessions.get(id);
  if (session && session.owner !== owner) return error("浏览会话不存在", 404);
  if (request.action === "close") {
    if (session) await close(id, session);
    return new Response(null, { status: 204 });
  }
  if (!Number.isInteger(request.width) || !Number.isInteger(request.height)) return error("视口无效", 400);
  if (request.action === "open") {
    if (session) return error("重复打开", 409);
    if (typeof request.url !== "string" || request.url.length > 8192 ||
      (request.query !== undefined && (typeof request.query !== "string" || request.query.length > 500))) {
      return error("网址或搜索词无效", 400);
    }
    if (request.url) {
      try { target(request.url); } catch { return error("仅支持标准端口的公网 HTTP 或 HTTPS 网页", 400); }
    }
    if (sessions.size >= 6 || [...sessions.values()].filter(s => s.owner === owner).length >= 2) {
      return error("浏览窗口已满，请关闭其他浏览窗口后重试", 429);
    }
    const timer = setTimeout(() => void close(id, current), idleMs).unref();
    const current: Session = { owner, timer, controller: new AbortController(), busy: false, pending: 0 };
    session = current;
    sessions.set(id, current);
  } else if (request.action !== "frame" || !Array.isArray(request.inputs) ||
    request.inputs.length > 24 || !request.inputs.every(validInput)) {
    return error("无效的浏览操作", 400);
  }
  if (!session) return error("浏览会话已过期，请重新加载", 410);
  if (session.busy) return error("请等待上一帧完成", 409);
  session.busy = true;
  session.timer.refresh();
  const abort = () => void close(id, session);
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    const page = request.action === "open" ? await start(session, request) : session.page!;
    if (request.action === "frame") {
      const size = viewport(request);
      if (size.width !== page.viewportSize()?.width || size.height !== page.viewportSize()?.height) await page.setViewportSize(size);
      for (const input of request.inputs) await interact(page, input);
    }
    const image = await page.screenshot({ type: "jpeg", quality: 85, timeout: 5000 });
    const address = new URL(page.url());
    const host = /^https?:$/.test(address.protocol) ? address.host : "";
    const { currentIndex } = await session.cdp!.send("Page.getNavigationHistory");
    const canGoBack = currentIndex > 0;
    return Response.json({ image: image.toString("base64"), host, canGoBack }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    await close(id, session);
    return error(session.browser ? "网页加载失败，请检查网络后重试" : "无法启动隔离浏览器，请检查服务端 Chromium 安装和沙箱配置", 502);
  } finally {
    session.busy = false;
    signal.removeEventListener("abort", abort);
  }
}
