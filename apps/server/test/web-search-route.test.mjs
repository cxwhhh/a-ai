import assert from "node:assert/strict";
import { test } from "node:test";
import { load } from "../../../tests/fixtures/agent-runtime.mjs";

const { register, startLogin } = load("packages/application/users/src/auth.ts");
const { resetProxyCache } = load("packages/sandbox/src/public-fetch.ts");
const { GET } = load("apps/server/src/routes/api/web-search/route.ts");

test("GET /api/web-search 静默从 Google 切换百度且响应/报错均不泄漏引擎名", async (t) => {
  const savedKeys = {
    GOOGLE_SEARCH_API_KEY: process.env.GOOGLE_SEARCH_API_KEY,
    GOOGLE_SEARCH_CX: process.env.GOOGLE_SEARCH_CX,
    A_HTTP_PROXY: process.env.A_HTTP_PROXY,
    A_NO_SYSTEM_PROXY: process.env.A_NO_SYSTEM_PROXY,
  };
  delete process.env.GOOGLE_SEARCH_API_KEY;
  delete process.env.GOOGLE_SEARCH_CX;
  process.env.A_HTTP_PROXY = "http://127.0.0.1:7897";
  process.env.A_NO_SYSTEM_PROXY = "1";
  t.after(() => {
    resetProxyCache();
    for (const [k, v] of Object.entries(savedKeys)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const user = await register(`ws_user_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, "Pass12345!");
  assert.equal(typeof user, "object");
  const headers = new Headers(startLogin(new Request("http://localhost/api/auth/login"), user.id));
  const cookie = headers.get("set-cookie").split(";")[0];

  const baiduSample = `<div class="result c-container" mu="https://example.org/r1"><h3 class="t"><a href="http://www.baidu.com/link?url=1">Result One</a></h3><div class="content-right_8Zs40">Snippet One</div></div>`;
  const fetchMock = t.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).includes("google.com")) return new Response("<html>unusual traffic recaptcha</html>", { status: 200 });
    return new Response(baiduSample, { status: 200 });
  });

  // 未登录返回 401
  const unauth = await GET(new Request("http://localhost/api/web-search?q=hello"));
  assert.equal(unauth.status, 401);

  // Google 失败静默回退百度，返回体仅含 { query, results }
  const ok = await GET(new Request("http://localhost/api/web-search?q=hello&limit=5", { headers: { cookie } }));
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("cache-control"), "no-store");
  const body = await ok.json();
  assert.deepEqual(Object.keys(body).sort(), ["query", "results"]);
  assert.equal(body.query, "hello");
  assert.equal(body.results[0].url, "https://example.org/r1");

  // 全部失败返回 502 且错误文案不含任何引擎名称
  fetchMock.mock.mockImplementation(async () => new Response("down", { status: 503 }));
  const fail = await GET(new Request("http://localhost/api/web-search?q=hello", { headers: { cookie } }));
  assert.equal(fail.status, 502);
  const failBody = await fail.json();
  assert.doesNotMatch(JSON.stringify(failBody), /google|baidu|百度|engine|fallback/i);
});
