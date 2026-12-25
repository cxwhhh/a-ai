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
