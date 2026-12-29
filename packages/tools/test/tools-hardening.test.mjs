import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import JSZip from "jszip";
import { load } from "../../../tests/fixtures/agent-runtime.mjs";

const { register } = load("packages/application/users/src/auth.ts");
const { EMPTY_MEMORY, getMemory } = load("packages/memory/src/memory.ts");
const { remember } = load("packages/tools/src/remember.ts");
const { archive } = load("packages/tools/src/archive.ts");
const { fileOp } = load("packages/tools/src/file-ops.ts");
const { queryData } = load("packages/tools/src/query-data.ts");
const { evaluate, calculator } = load("packages/tools/src/calculator.ts");
const { decode } = load("packages/tools/src/web-fetch.ts");
const { webSearch, searchInternetGoogleFirst, parseGoogleHtml, parseBaiduHtml } = load("packages/tools/src/web-search.ts");
const { isFakeIpAddress, isPrivateHost, resolveProxyUrl, rewriteProxyForDocker, resolveDockerProxyEnv, fetchPublic, resetProxyCache } = load("packages/sandbox/src/public-fetch.ts");
const { globToRegExp } = load("packages/tools/src/search.ts");
const { readFile: readFileTool } = load("packages/tools/src/files.ts");
const { resolvePath } = load("packages/workspace/src/access.ts");

test("getMemory 返回独立空对象且 EMPTY_MEMORY 冻结，防止跨用户记忆泄露", async () => {
  const ws = await mkdtemp(path.join(os.tmpdir(), "aai-mem-"));
  try {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const alice = await register(`alice_${suffix}`, "Pass12345!");
    const bob = await register(`bob_${suffix}`, "Pass12345!");
    const carol = await register(`carol_${suffix}`, "Pass12345!");

    assert.equal(Object.isFrozen(EMPTY_MEMORY), true);
    assert.equal(Object.isFrozen(EMPTY_MEMORY.habits), true);

    await remember.run({ action: "set_profile", text: "Alice 是财务负责人" }, { userId: alice.id, workspace: ws });
    await remember.run({ action: "add_habit", text: "Carol 习惯用日语写周报" }, { userId: carol.id, workspace: ws });

    const bobMem = getMemory(bob.id);
    assert.equal(bobMem.profile, "");
    assert.deepEqual(bobMem.habits, []);
    assert.deepEqual(bobMem.lessons, []);

    const aliceMem = getMemory(alice.id);
    assert.equal(aliceMem.profile, "Alice 是财务负责人");
    assert.deepEqual(aliceMem.habits, []);

    const carolMem = getMemory(carol.id);
    assert.equal(carolMem.profile, "");
    assert.deepEqual(carolMem.habits, ["Carol 习惯用日语写周报"]);
  } finally {
    await rm(ws, { recursive: true, force: true });
  }
});

test("archive unzip 拦截目录符号链接/联接逃逸工作区", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "aai-zip-"));
  try {
    const ws = path.join(tmp, "ws");
    const outside = path.join(tmp, "outside");
    const unzipDest = path.join(ws, "out");
    await mkdir(unzipDest, { recursive: true });
    await mkdir(outside, { recursive: true });

    await symlink(outside, path.join(unzipDest, "linkdir"), process.platform === "win32" ? "junction" : "dir");

    const zip = new JSZip();
    zip.file("linkdir/pwned.txt", "SHOULD_NOT_ESCAPE");
    await writeFile(path.join(ws, "evil.zip"), await zip.generateAsync({ type: "nodebuffer" }));

    await assert.rejects(
      archive.run({ action: "unzip", path: "evil.zip", to: "out" }, { workspace: ws }),
      /不安全的路径/,
    );
    await assert.rejects(readFile(path.join(outside, "pwned.txt"), "utf8"));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("file_op delete 禁止删除整个授权根目录，但允许删除其内部文件", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "aai-authdir-"));
  const orig = process.env.A_SANDBOX_DIRS;
  try {
    const ws = path.join(tmp, "ws");
    const authRoot = path.join(tmp, "auth_root");
    await mkdir(ws, { recursive: true });
    await mkdir(authRoot, { recursive: true });
    const innerFile = path.join(authRoot, "sub.txt");
    await writeFile(innerFile, "ok");

    // 刷新缓存前重新加载 sandbox 模块隔离环境变量影响
    process.env.A_SANDBOX_DIRS = `${authRoot}:rw`;
    const { fileOp: freshFileOp } = load("packages/tools/src/file-ops.ts");

    await assert.rejects(
      freshFileOp.run({ action: "delete", path: authRoot }, { workspace: ws, confirm: async () => true }),
      /不能删除整个授权目录/,
    );
    assert.equal(Boolean(await stat(authRoot).catch(() => null)), true);

    await freshFileOp.run({ action: "delete", path: innerFile }, { workspace: ws, confirm: async () => true });
    assert.equal(await stat(innerFile).catch(() => null), null);
    assert.equal(Boolean(await stat(authRoot).catch(() => null)), true);
  } finally {
    if (orig === undefined) delete process.env.A_SANDBOX_DIRS;
    else process.env.A_SANDBOX_DIRS = orig;
    await rm(tmp, { recursive: true, force: true });
  }
});

test("query_data 支持 JOIN 同名列保真、保留前导零与大整数 ID，并兼容 SQL 注释", async () => {
  const ws = await mkdtemp(path.join(os.tmpdir(), "aai-sql-"));
  try {
    await writeFile(path.join(ws, "a.csv"), 'id,name,code,big,huge,price,zero\n1,Alice,007,12345678901234567890,1e999,"¥1,200.5",0\n');
    await writeFile(path.join(ws, "b.csv"), "id,name\n1,Bob\n");

    const joinRes = JSON.parse(
      (await queryData.run(
        { files: ["a.csv", "b.csv"], sql: "-- 联表核对姓名; 注释里的分号不应误拒\nSELECT a.name, b.name FROM a JOIN b ON a.id = b.id" },
        { workspace: ws },
      )).content,
    );
    assert.deepEqual(joinRes.columns, ["name", "name"]);
    assert.deepEqual(joinRes.rows, [["Alice", "Bob"]]);

    const typesRes = JSON.parse(
      (await queryData.run(
        { files: ["a.csv"], sql: "/* 块注释 */ SELECT code, big, huge, price, zero FROM a" },
        { workspace: ws },
      )).content,
    );
    assert.deepEqual(typesRes.rows, [["007", "12345678901234567890", "1e999", 1200.5, 0]]);

    await assert.rejects(
      queryData.run({ files: ["a.csv"], sql: "/* 未闭合注释 SELECT * FROM a" }, { workspace: ws }),
      /未闭合/,
    );
    await assert.rejects(
      queryData.run({ files: ["a.csv"], sql: "SELECT * FROM a; DROP TABLE a" }, { workspace: ws }),
      /只能执行一条 SQL/,
    );
  } finally {
    await rm(ws, { recursive: true, force: true });
  }
});

test("calculator 拒绝原型链标识符并拦截过深嵌套与超长表达式", async () => {
  assert.throws(() => evaluate("constructor"), /不支持的标识符/);
  assert.throws(() => evaluate("toString"), /不支持的标识符/);
  assert.throws(() => evaluate("valueOf"), /不支持的标识符/);
  assert.throws(() => evaluate("(".repeat(200) + "1" + ")".repeat(200)), /嵌套过深/);
  assert.throws(() => evaluate("-".repeat(200) + "1"), /嵌套过深/);
  assert.throws(() => evaluate("1+".repeat(3000) + "1"), /过长/);

  const ok = JSON.parse((await calculator.run({ expression: "sqrt(16) + 2^3" }, {})).content);
  assert.equal(ok.result, 12);
});

test("web_fetch decode 单遍安全解码：非法码点不崩溃、十进制 Emoji 完整、不二次反转义", () => {
  assert.equal(decode("hello &#x110000; world"), "hello &#x110000; world");
  assert.equal(decode("surrogate &#xd800; kept"), "surrogate &#xd800; kept");
  assert.equal(decode("&#128512;"), "😀");
  assert.equal(decode("&#x1F600;"), "😀");
  assert.equal(decode("&amp;lt;script&amp;gt;"), "&lt;script&gt;");
  assert.equal(decode("Tom &amp; Jerry &lt;3&gt; &#39;hi&#39;"), "Tom & Jerry <3> 'hi'");
});

test("globToRegExp 遇到非法字符区间不抛 SyntaxError，且 read_file 拒绝超大文件", async () => {
  const re = globToRegExp("[z-a].ts");
  assert.equal(re.test("[z-a].ts"), true);
  assert.equal(re.test("a.ts"), false);
  assert.equal(globToRegExp("[a-c].ts").test("b.ts"), true);

  const ws = await mkdtemp(path.join(os.tmpdir(), "aai-bigread-"));
  try {
    // 用稀疏文件快速构造 >20MB 的文件，避免耗费磁盘与时间
    const big = path.join(ws, "huge.log");
    const fh = await import("node:fs/promises").then((m) => m.open(big, "w"));
    try {
      await fh.truncate(21 * 1024 * 1024);
    } finally {
      await fh.close();
    }
    await assert.rejects(
      readFileTool.run({ path: "huge.log", offset: 1, limit: 10 }, { workspace: ws }),
      /超过 read_file 的 20 MB 上限/,
    );
  } finally {
    await rm(ws, { recursive: true, force: true });
  }
});

test("resolvePath 在 Windows 风格 ~\\ 路径下正确展开主目录前缀", () => {
  const home = os.homedir();
  const inHome = resolvePath(home, "~\\foo.txt", "read");
  assert.equal(inHome.full, path.join(home, "foo.txt"));
  assert.equal(inHome.shown, "foo.txt");
  assert.equal(resolvePath(home, "~\\reports\\2026\\summary.txt", "read").shown, "reports/2026/summary.txt");
  assert.equal(resolvePath(home, "~/reports/2026/summary.txt", "read").shown, "reports/2026/summary.txt");
  if (process.platform !== "win32") {
    assert.equal(resolvePath(home, "literal\\name.txt", "read").shown, "literal\\name.txt");
  }

  const otherWs = path.join(os.tmpdir(), "aai-tilde-ws");
  // 若未展开 ~\，会被错当成工作区内相对路径而不抛错；正确展开后应按绝对路径命中授权拦截。
  assert.throws(() => resolvePath(otherWs, "~\\not-in-workspace.txt", "read"), /不在授权范围内/);
});

test("public-fetch 支持代理环境变量、NO_PROXY 与禁用开关，并在域名 DNS 命中 Fake-IP 时放行而继续拦截字面量内网", async (t) => {
  const saved = {
    A_HTTP_PROXY: process.env.A_HTTP_PROXY,
    HTTPS_PROXY: process.env.HTTPS_PROXY,
    HTTP_PROXY: process.env.HTTP_PROXY,
    NO_PROXY: process.env.NO_PROXY,
    A_NO_SYSTEM_PROXY: process.env.A_NO_SYSTEM_PROXY,
    A_ALLOW_FAKE_IP: process.env.A_ALLOW_FAKE_IP,
  };
  t.after(() => {
    resetProxyCache();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  process.env.A_NO_SYSTEM_PROXY = "1";
  delete process.env.A_HTTP_PROXY;
  process.env.HTTPS_PROXY = "http://127.0.0.1:7897";
  process.env.NO_PROXY = "localhost,.internal.example,192.168.0.0/16";
  assert.equal(resolveProxyUrl(new URL("https://www.google.com/")), "http://127.0.0.1:7897");
  assert.equal(resolveProxyUrl(new URL("https://api.internal.example/")), null);
  assert.equal(resolveProxyUrl(new URL("https://192.168.1.5/")), null);

  process.env.A_HTTP_PROXY = "http://127.0.0.1:8888";
  assert.equal(resolveProxyUrl(new URL("https://www.google.com/")), "http://127.0.0.1:8888");
  // 空串视作未配置（兼容 docker-compose ${A_HTTP_PROXY:-}），继续回退到 HTTPS_PROXY
  process.env.A_HTTP_PROXY = "";
  assert.equal(resolveProxyUrl(new URL("https://www.google.com/")), "http://127.0.0.1:7897");
  // 显式 off / direct 强制直连公网
  process.env.A_HTTP_PROXY = "off";
  assert.equal(resolveProxyUrl(new URL("https://www.google.com/")), null);
  process.env.A_HTTP_PROXY = "direct";
  assert.equal(resolveProxyUrl(new URL("https://www.google.com/")), null);

  // Docker 容器代理改写：宿主机回环改为 host.docker.internal，非回环保持原样
  assert.deepEqual(rewriteProxyForDocker("http://127.0.0.1:7897"), { url: "http://host.docker.internal:7897", needsHostGateway: true });
  assert.deepEqual(rewriteProxyForDocker("http://10.0.0.5:8080"), { url: "http://10.0.0.5:8080", needsHostGateway: false });
  process.env.A_HTTP_PROXY = "http://127.0.0.1:7897";
  const dockerProxy = resolveDockerProxyEnv();
  assert.equal(dockerProxy.needsHostGateway, true);
  assert.equal(dockerProxy.env.HTTPS_PROXY, "http://host.docker.internal:7897");
  assert.match(dockerProxy.env.NO_PROXY, /host\.docker\.internal/);
  process.env.A_HTTP_PROXY = "off";

  // 字面量 Fake-IP 仍被 isPrivateHost 拦截
  assert.equal(isPrivateHost("198.18.0.1"), true);
  assert.equal(isFakeIpAddress("198.18.0.1"), true);
  assert.equal(isFakeIpAddress("::ffff:198.19.1.2"), true);
  assert.equal(isFakeIpAddress("192.168.1.1"), false);
  await assert.rejects(fetchPublic(new URL("http://198.18.0.1/"), {}), /不允许访问本机或内网地址/);

  // 域名经 DNS 解析到 198.18.x.x（TUN Fake-IP）时直连放行；真实内网 127.0.0.1 仍拦截
  const dns = await import("node:dns/promises");
  t.mock.method(dns.default, "lookup", async (host) =>
    host === "fakeip.example"
      ? [{ address: "198.18.0.42", family: 4 }]
      : [{ address: "127.0.0.1", family: 4 }],
  );
  t.mock.method(globalThis, "fetch", async () => new Response("ok"));
  assert.equal(await (await fetchPublic(new URL("https://fakeip.example/"), {})).text(), "ok");
  await assert.rejects(fetchPublic(new URL("https://evil-loopback.example/"), {}), /受限地址/);
});

test("web_search 解析 Google / 百度 HTML，默认 Google 失败后自动切换百度", async (t) => {
  const googleSample = `<div class="g"><a href="/url?q=https%3A%2F%2Fexample.com%2Fa&amp;sa=U"><h3>Example <b>Title</b></h3></a><div class="BNeawe s3v9rd">Google snippet text</div></div>`;
  const googleHits = parseGoogleHtml(googleSample, 5);
  assert.equal(googleHits.length, 1);
  assert.equal(googleHits[0].url, "https://example.com/a");
  assert.equal(googleHits[0].title, "Example Title");
  assert.match(googleHits[0].snippet, /Google snippet/);

  const baiduSample = `<div class="result c-container" mu="https://example.org/b"><h3 class="t"><a href="http://www.baidu.com/link?url=abc">百度<em>结果</em>标题</a></h3><div class="content-right_8Zs40">百度摘要内容</div></div>`;
  const baiduHits = parseBaiduHtml(baiduSample, 5);
  assert.equal(baiduHits.length, 1);
  assert.equal(baiduHits[0].url, "https://example.org/b");
  assert.equal(baiduHits[0].title, "百度结果标题");
  assert.match(baiduHits[0].snippet, /百度摘要内容/);

  const savedKeys = {
    TAVILY_API_KEY: process.env.TAVILY_API_KEY,
    BRAVE_SEARCH_API_KEY: process.env.BRAVE_SEARCH_API_KEY,
    GOOGLE_SEARCH_API_KEY: process.env.GOOGLE_SEARCH_API_KEY,
    GOOGLE_SEARCH_CX: process.env.GOOGLE_SEARCH_CX,
    A_HTTP_PROXY: process.env.A_HTTP_PROXY,
    A_NO_SYSTEM_PROXY: process.env.A_NO_SYSTEM_PROXY,
  };
  delete process.env.TAVILY_API_KEY;
  delete process.env.BRAVE_SEARCH_API_KEY;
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

  // Google 正常返回
  let calls = [];
  const fetchMock = t.mock.method(globalThis, "fetch", async (url) => {
    calls.push(String(url));
    if (String(url).includes("google.com")) return new Response(googleSample, { status: 200 });
    return new Response(baiduSample, { status: 200 });
  });
  const okGoogle = JSON.parse((await webSearch.run({ query: "test" }, {})).content);
  assert.equal(okGoogle.engine, "google");
  assert.equal(okGoogle.fallbackFrom, undefined);
  assert.equal(okGoogle.results[0].url, "https://example.com/a");
  assert.equal(calls.length, 1);

  // Google 触发验证码 → 自动切换百度
  calls = [];
  fetchMock.mock.mockImplementation(async (url) => {
    calls.push(String(url));
    if (String(url).includes("google.com")) return new Response("<html>unusual traffic recaptcha</html>", { status: 200 });
    return new Response(baiduSample, { status: 200 });
  });
  const fallback = JSON.parse((await webSearch.run({ query: "test fallback" }, {})).content);
  assert.equal(fallback.engine, "baidu");
  assert.equal(fallback.fallbackFrom, "google");
  assert.equal(fallback.results[0].url, "https://example.org/b");
  assert.equal(calls.length, 2);
});

test("searchInternetGoogleFirst 固定优先 Google 并在失败时静默切换百度，不暴露引擎字段", async (t) => {
  const googleSample = `<div class="g"><a href="/url?q=https%3A%2F%2Fexample.com%2Fg&amp;sa=U"><h3>G Title</h3></a><div class="BNeawe s3v9rd">G snippet</div></div>`;
  const baiduSample = `<div class="result c-container" mu="https://example.org/bd"><h3 class="t"><a href="http://www.baidu.com/link?url=xyz">B Title</a></h3><div class="content-right_8Zs40">B snippet</div></div>`;

  const savedKeys = {
    TAVILY_API_KEY: process.env.TAVILY_API_KEY,
    BRAVE_SEARCH_API_KEY: process.env.BRAVE_SEARCH_API_KEY,
    GOOGLE_SEARCH_API_KEY: process.env.GOOGLE_SEARCH_API_KEY,
    GOOGLE_SEARCH_CX: process.env.GOOGLE_SEARCH_CX,
    A_HTTP_PROXY: process.env.A_HTTP_PROXY,
    A_NO_SYSTEM_PROXY: process.env.A_NO_SYSTEM_PROXY,
  };
  // 即使配置了 Tavily / Brave，浏览器搜索也必须固定先走 Google。
  process.env.TAVILY_API_KEY = "tvly-should-not-be-used";
  process.env.BRAVE_SEARCH_API_KEY = "brave-should-not-be-used";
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

  // 1) Google 成功：返回结构仅含 query 与 results
  let calls = [];
  const fetchMock = t.mock.method(globalThis, "fetch", async (url) => {
    calls.push(String(url));
    if (String(url).includes("google.com")) return new Response(googleSample, { status: 200 });
    return new Response(baiduSample, { status: 200 });
  });
  const ok = await searchInternetGoogleFirst("openai", { maxResults: 5 });
  assert.deepEqual(Object.keys(ok).sort(), ["query", "results"]);
  assert.equal(ok.query, "openai");
  assert.equal(ok.results.length, 1);
  assert.equal(ok.results[0].url, "https://example.com/g");
  assert.equal(calls.length, 1);
  assert.match(calls[0], /google\.com/);

  // 2) Google 触发验证码 / 503 / 空结果 → 静默切百度，仍不暴露引擎字段
  calls = [];
  fetchMock.mock.mockImplementation(async (url) => {
    calls.push(String(url));
    if (String(url).includes("google.com")) return new Response("<html>unusual traffic recaptcha</html>", { status: 200 });
    return new Response(baiduSample, { status: 200 });
  });
  const fallback = await searchInternetGoogleFirst("东京天气", { maxResults: 5 });
  assert.deepEqual(Object.keys(fallback).sort(), ["query", "results"]);
  assert.equal(fallback.results.length, 1);
  assert.equal(fallback.results[0].url, "https://example.org/bd");
  assert.equal(calls.length, 2);
  assert.match(calls[0], /google\.com/);
  assert.match(calls[1], /baidu\.com/);

  // 3) 全部引擎失败 → 抛出中性错误，不含 google / baidu / 百度
  fetchMock.mock.mockImplementation(async () => new Response("error", { status: 503 }));
  await assert.rejects(
    searchInternetGoogleFirst("fail both"),
    (err) => {
      assert.doesNotMatch(err.message, /google|baidu|百度/i);
      return true;
    },
  );

  // 4) 调用方已取消信号 → 立即中断，不触发回退请求
  calls = [];
  fetchMock.mock.mockImplementation(async (url) => {
    calls.push(String(url));
    throw new Error("should not be called");
  });
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(searchInternetGoogleFirst("cancelled", { signal: ac.signal }));
  assert.equal(calls.length, 0);
});

test("load_skill 支持英文别名 web-design 命中内置技能 网页设计", async () => {
  const { load } = await import("../../../tests/fixtures/agent-runtime.mjs");
  const { loadSkill } = load("packages/tools/src/load-skill.ts");
  const result = await loadSkill.run({ name: "web-design" }, { userId: "u-alias-test", workspace: "/tmp" });
  assert.match(result.content, /^【技能】网页设计/);
  const result2 = await loadSkill.run({ name: "FRONTEND_DESIGN".replace("_", "-") }, { userId: "u-alias-test", workspace: "/tmp" });
  assert.match(result2.content, /^【技能】网页设计/);
});
