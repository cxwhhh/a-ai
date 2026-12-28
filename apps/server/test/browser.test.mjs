import assert from "node:assert/strict";
import { test } from "node:test";
import { load } from "../../../tests/fixtures/agent-runtime.mjs";

const { register, startLogin } = load("packages/application/users/src/auth.ts");
const { POST } = load("apps/server/src/routes/api/browser/route.ts");
const { closeBrowsers } = load("apps/server/src/browser.ts");
const id = "0123456789abcdef".repeat(2);
const size = { id, width: 800, height: 600 };
const open = { ...size, action: "open", url: "", query: "你好" };
const frame = { ...size, action: "frame", inputs: [] };
const url = "http://localhost/api/browser";

function login(name) {
  const user = register(name, "fixture-1234");
  return new Headers(startLogin(new Request(url), user.id)).get("set-cookie").split(";")[0];
}

function send(data, cookie = "", site = "same-origin") {
  const body = JSON.stringify(data);
  return POST(new Request(url, {
    method: "POST", body,
    headers: { cookie, "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body)), "Sec-Fetch-Site": site },
  }));
}

test("右栏浏览器拒绝匿名、跨站、私网地址和不受支持的指令", async () => {
  const cookie = login("browser_checks");
  assert.equal((await send(open)).status, 401);
  assert.equal((await send(open, cookie, "cross-site")).status, 403);
  for (const url of ["file:///etc/hosts", "http://localhost/", "http://[::1]/", "https://a:b@example.org/", "https://example.org:8090/"]) {
    assert.equal((await send({ ...open, url }, cookie)).status, 400);
  }
  for (const input of [{ kind: "eval" }, { kind: "click", x: -1, y: 1 }, { kind: "key", key: "Control+O" }]) {
    assert.equal((await send({ ...frame, inputs: [input] }, cookie)).status, 400);
  }
  assert.equal((await send(frame, cookie)).status, 410);
});

// 普通 CI 无需安装浏览器。显式启用时运行真实的无头 Chromium，外网响应由夹具提供。
if (process.env.A_TEST_BROWSER === "1") test("右栏真实渲染、引擎回退、点击跳转、后退与所有权", async t => {
  const owner = login("browser_owner");
  const other = login("browser_other");
  const before = process.env.A_HTTP_PROXY;
  process.env.A_HTTP_PROXY = "http://127.0.0.1:1";
  t.after(async () => {
    await closeBrowsers();
    if (before === undefined) delete process.env.A_HTTP_PROXY;
    else process.env.A_HTTP_PROXY = before;
  });
  const visited = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(init.redirect, "manual");
    assert.ok(!init.headers.get("cookie")?.includes(owner));
    visited.push(url.href);
    if (url.host === "www.google.com") return new Response("down", { status: 503 });
    if (url.pathname === "/go") return Response.redirect("https://example.org/article");
    const html = url.host === "www.baidu.com"
      ? '<a target="_blank" href="/go" style="display:block;height:200px">测试结果</a>'
      : '<div style="height:1200px">文章</div>';
    return new Response(html, { headers: { "Content-Type": "text/html;charset=utf-8", "X-Frame-Options": "DENY" } });
  });
  const request = async data => {
    const response = await send(data, owner);
    const result = await response.json();
    assert.equal(response.status, 200, result.error);
    assert.ok(result.image.startsWith("/9j/"));
    return result;
  };
  const first = await request(open);
  assert.equal(first.host, "www.baidu.com");
  assert.equal((await send(frame, other)).status, 404);
  assert.equal((await send({ action: "close", id }, other)).status, 404);
  let next = await request({ ...frame, inputs: [{ kind: "click", x: 0.1, y: 0.1 }] });
  for (let i = 0; i < 12 && next.host !== "example.org"; i++) next = await request(frame);
  assert.equal(next.host, "example.org", JSON.stringify(visited));
  assert.ok(next.canGoBack);
  const back = await request({ ...frame, inputs: [{ kind: "back" }] });
  assert.equal(back.host, "www.baidu.com");
  assert.equal((await send({ action: "close", id }, owner)).status, 204);
  assert.equal((await send(frame, owner)).status, 410);
});
