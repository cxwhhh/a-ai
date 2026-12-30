import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const here = dirname(fileURLToPath(import.meta.url));
const nodeRequire = createRequire(import.meta.url);

/** 加载前端 TypeScript 工具模块，按 tsconfig 的无扩展名相对路径解析同仓库 .ts 依赖。 */
function loadTs(relPath) {
  const entry = resolve(here, relPath);
  const cache = new Map();
  const resolveLocal = (fromFile, spec) => {
    for (const candidate of [
      resolve(dirname(fromFile), spec),
      resolve(dirname(fromFile), `${spec}.ts`),
      resolve(dirname(fromFile), `${spec}.tsx`),
      resolve(dirname(fromFile), `${spec}/index.ts`),
    ]) {
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    }
    return null;
  };
  const compile = (file) => {
    if (cache.has(file)) return cache.get(file).exports;
    const mod = { exports: {} };
    cache.set(file, mod);
    const source = readFileSync(file, "utf8");
    const compiled = ts.transpileModule(source, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    }).outputText;
    const localRequire = (spec) => {
      if (spec.startsWith(".")) {
        const target = resolveLocal(file, spec);
        if (target) return compile(target);
      }
      return nodeRequire(spec);
    };
    new Function("require", "module", "exports", compiled)(localRequire, mod, mod.exports);
    return mod.exports;
  };
  return compile(entry);
}

const { cx } = loadTs("../src/utils/cx.ts");
const { isSvg } = loadTs("../src/lib/svg.ts");
const { diffLines, countDiff, fileChanges, originalOf, computeFileChangeStats } = loadTs("../src/lib/diff.ts");
const { isFileName, rehypeFileChips, resolveFileName } = loadTs("../src/lib/file-chips.ts");
const { langOf, highlight, highlightLines } = loadTs("../src/lib/highlight.ts");
const { createLiveStore } = loadTs("../src/lib/live.ts");

test("cx 合并有效类名并过滤假值", () => {
  assert.equal(cx("btn", false, null, undefined, "", "btn-primary", "active"), "btn btn-primary active");
  assert.equal(cx(false, null, undefined), "");
});

test("isSvg 识别合法 SVG 文本并排除普通 HTML", () => {
  assert.equal(isSvg('<svg viewBox="0 0 10 10"><rect /></svg>'), true);
  assert.equal(isSvg('  <?xml version="1.0"?><!-- chart --><!DOCTYPE svg><svg><path /></svg>'), true);
  assert.equal(isSvg("<div><svg /></div>"), false);
  assert.equal(isSvg("svg"), false);
});

test("diffLines 与 countDiff 正确计算行级增删及超大文本兜底", () => {
  assert.deepEqual(diffLines("", ""), []);
  const lines = diffLines("a\nb\nc\n", "a\nx\ny\nc\n");
  assert.deepEqual(lines, [
    { kind: "same", text: "a", oldNo: 1, newNo: 1 },
    { kind: "del", text: "b", oldNo: 2 },
    { kind: "add", text: "x", newNo: 2 },
    { kind: "add", text: "y", newNo: 3 },
    { kind: "same", text: "c", oldNo: 3, newNo: 4 },
  ]);
  assert.deepEqual(countDiff(lines), { add: 2, del: 1 });

  const hugeA = Array.from({ length: 2001 }, (_, i) => `old-${i}`).join("\n");
  const hugeB = Array.from({ length: 2001 }, (_, i) => `new-${i}`).join("\n");
  const fallback = diffLines(hugeA, hugeB);
  assert.equal(fallback.length, 4002);
  assert.deepEqual(countDiff(fallback), { add: 2001, del: 2001 });
});

test("fileChanges 与 originalOf 追踪同一对话内的文件修改历史并可回推原文", () => {
  const messages = [
    {
      id: "m1",
      role: "assistant",
      content: "",
      createdAt: 1,
      toolCalls: [
        { id: "c1", name: "edit_file", arguments: JSON.stringify({ path: "src/app.ts", old_string: "const a = 1;", new_string: "const a = 2;" }) },
        { id: "c2", name: "edit_file", arguments: JSON.stringify({ path: "./src/app.ts/", old_string: "2", new_string: "3", replace_all: true }) },
        { id: "c3", name: "edit_file", arguments: JSON.stringify({ path: "src/app.ts", old_string: "boom", new_string: "fail" }) },
        { id: "c4", name: "write_file", arguments: JSON.stringify({ path: "notes.md", content: "v1\n" }) },
        { id: "c5", name: "write_file", arguments: JSON.stringify({ path: "notes.md", content: "v2\n" }) },
      ],
    },
    { id: "t1", role: "tool", toolCallId: "c1", content: JSON.stringify({ status: "ok", path: "src/app.ts", line: 12 }), createdAt: 10 },
    { id: "t2", role: "tool", toolCallId: "c2", content: JSON.stringify({ status: "ok", path: "src/app.ts", line: 12 }), createdAt: 20 },
    { id: "t3", role: "tool", toolCallId: "c3", isError: true, content: "工具执行失败：未找到", createdAt: 30 },
    { id: "t4", role: "tool", toolCallId: "c4", content: JSON.stringify({ status: "ok", created: true }), createdAt: 40 },
    { id: "t5", role: "tool", toolCallId: "c5", content: JSON.stringify({ status: "ok", created: false }), createdAt: 50 },
  ];

  const appChanges = fileChanges(messages, "src/app.ts");
  assert.equal(appChanges.length, 2);
  assert.equal(appChanges[0].startLine, 12);
  assert.equal(appChanges[0].countable, true);
  assert.equal(appChanges[1].countable, false);
  assert.equal(originalOf("const a = 3;", appChanges), "const a = 1;");

  const noteChanges = fileChanges(messages, "notes.md");
  assert.equal(noteChanges.length, 2);
  assert.equal(noteChanges[0].isNew, true);
  assert.equal(noteChanges[0].countable, true);
  assert.equal(noteChanges[1].isNew, false);
  assert.equal(noteChanges[1].before, "v1\n");
  assert.equal(originalOf("v2\n", noteChanges), "");
});

test("computeFileChangeStats 精确计算净增删、跨轮基线、编辑合并及 create_artifact 回退", () => {
  // 1. 新建文件后连续 edit_file（含 replace_all 与 $& / $$ 特殊字符）→ 净增删为 { add: 最终行数, del: 0 }
  const newFileMsgs = [
    {
      id: "a1",
      role: "assistant",
      content: "",
      createdAt: 1,
      toolCalls: [
        { id: "w1", name: "write_file", arguments: JSON.stringify({ path: "weather.html", content: "l1\nprice $&\nl3\n" }) },
        { id: "e1", name: "edit_file", arguments: JSON.stringify({ path: "weather.html", old_string: "l3", new_string: "l3a\nl3b" }) },
        { id: "e2", name: "edit_file", arguments: JSON.stringify({ path: "weather.html", old_string: "l", new_string: "L", replace_all: true }) },
      ],
    },
    { id: "t1", role: "tool", toolCallId: "w1", content: JSON.stringify({ status: "ok", path: "weather.html", created: true }), createdAt: 2 },
    { id: "t2", role: "tool", toolCallId: "e1", content: JSON.stringify({ status: "ok", path: "weather.html", line: 3 }), createdAt: 3 },
    { id: "t3", role: "tool", toolCallId: "e2", content: JSON.stringify({ status: "ok", path: "weather.html", line: 1 }), createdAt: 4 },
  ];
  assert.deepEqual(computeFileChangeStats(newFileMsgs, "weather.html"), { add: 4, del: 0 });

  // 2. 已有文件无全文基线：同区域重叠编辑合并，不重叠编辑分别累加
  const existingEditMsgs = [
    {
      id: "a1",
      role: "assistant",
      content: "",
      createdAt: 1,
      toolCalls: [
        { id: "e1", name: "edit_file", arguments: JSON.stringify({ path: "app.ts", old_string: "a = 1;\nb = 2;", new_string: "a = 10;\nb = 2;" }) },
        { id: "e2", name: "edit_file", arguments: JSON.stringify({ path: "app.ts", old_string: "a = 10;", new_string: "a = 1;" }) },
        { id: "e3", name: "edit_file", arguments: JSON.stringify({ path: "app.ts", old_string: "z = 9;", new_string: "z = 99;\nw = 0;" }) },
      ],
    },
    { id: "t1", role: "tool", toolCallId: "e1", content: JSON.stringify({ status: "ok", path: "app.ts", line: 5 }), createdAt: 2 },
    { id: "t2", role: "tool", toolCallId: "e2", content: JSON.stringify({ status: "ok", path: "app.ts", line: 5 }), createdAt: 3 },
    { id: "t3", role: "tool", toolCallId: "e3", content: JSON.stringify({ status: "ok", path: "app.ts", line: 20 }), createdAt: 4 },
  ];
  assert.deepEqual(computeFileChangeStats(existingEditMsgs, "app.ts"), { add: 2, del: 1 });

  // 3. 跨轮覆盖写：第 1 轮 write_file，第 2 轮 write_file (created: false) 需回溯第 1 轮基线
  const turn1 = [
    { id: "u1", role: "user", content: "init", createdAt: 1 },
    { id: "a1", role: "assistant", content: "", createdAt: 2, toolCalls: [{ id: "w1", name: "write_file", arguments: JSON.stringify({ path: "data.txt", content: "one\ntwo\n" }) }] },
    { id: "t1", role: "tool", toolCallId: "w1", content: JSON.stringify({ status: "ok", path: "data.txt", created: true }), createdAt: 3 },
  ];
  const turn2 = [
    { id: "u2", role: "user", content: "update", createdAt: 10 },
    { id: "a2", role: "assistant", content: "", createdAt: 11, toolCalls: [{ id: "w2", name: "write_file", arguments: JSON.stringify({ path: "data.txt", content: "one\nTWO\nthree\n" }) }] },
    { id: "t2", role: "tool", toolCallId: "w2", content: JSON.stringify({ status: "ok", path: "data.txt", created: false }), createdAt: 12 },
  ];
  assert.deepEqual(computeFileChangeStats(turn2, "data.txt", undefined, [...turn1, ...turn2]), { add: 2, del: 1 });

  // 4. create_artifact 单次、同轮重交（无 fileCreated）与跨轮更新
  const artTurn1 = [
    { id: "u1", role: "user", content: "page", createdAt: 1 },
    { id: "a1", role: "assistant", content: "", createdAt: 2, toolCalls: [{ id: "c1", name: "create_artifact", arguments: JSON.stringify({ content: "<html>\n<body>v1</body>\n</html>" }) }] },
    { id: "t1", role: "tool", toolCallId: "c1", artifactId: "art1", content: "{}", createdAt: 3 },
  ];
  const artTurn2 = [
    { id: "u2", role: "user", content: "refine", createdAt: 10 },
    { id: "a2", role: "assistant", content: "", createdAt: 11, toolCalls: [{ id: "c2", name: "create_artifact", arguments: JSON.stringify({ content: "<html>\n<body>v2</body>\n<footer>ok</footer>\n</html>" }) }] },
    { id: "t2", role: "tool", toolCallId: "c2", artifactId: "art1", content: "{}", createdAt: 12 },
  ];
  const art = {
    id: "art1",
    kind: "html",
    title: "天气页面",
    content: "<html>\n<body>v2</body>\n<footer>ok</footer>\n</html>",
    file: "output/s1/天气页面.html",
    sourceToolCallId: "c2",
    createdAt: 3,
  };
  assert.deepEqual(computeFileChangeStats(artTurn1, "output/s1/天气页面.html", art, artTurn1), { add: 3, del: 0 });
  assert.deepEqual(computeFileChangeStats(artTurn1, "output/s1/天气页面.html", art, [...artTurn1, ...artTurn2]), { add: 3, del: 0 });
  assert.deepEqual(computeFileChangeStats(artTurn2, "output/s1/天气页面.html", art, [...artTurn1, ...artTurn2]), { add: 2, del: 1 });

  // 5. 无前序基线且 created: false 覆盖未知旧文件 → 返回 null（不伪造增删数）
  const unknownOverwrite = [
    { id: "a1", role: "assistant", content: "", createdAt: 1, toolCalls: [{ id: "w1", name: "write_file", arguments: JSON.stringify({ path: "legacy.txt", content: "abc\n" }) }] },
    { id: "t1", role: "tool", toolCallId: "w1", content: JSON.stringify({ status: "ok", path: "legacy.txt", created: false }), createdAt: 2 },
  ];
  assert.equal(computeFileChangeStats(unknownOverwrite, "legacy.txt"), null);
});

test("create_artifact 新建后同轮或跨轮 edit_file 均准确识别新建基线与净增删", () => {
  const path = "output/s1/月支出统计看板.html";
  const initialHtml = "<!doctype html>\n<html>\n<body>\n<h1>old</h1>\n</body>\n</html>";
  const artifact = {
    id: "art-dash",
    kind: "html",
    title: "月支出统计看板",
    content: initialHtml,
    file: path,
    fileCreated: true,
    sourceToolCallId: "ca1",
    createdAt: 3,
  };

  // 同轮：create_artifact 后紧跟两次 edit_file（新增 2 行、改写 1 行）→ 净增删为 { add: 8, del: 0 }，originalOf 为 ""
  const sameTurn = [
    { id: "u1", role: "user", content: "做月支出看板", createdAt: 1 },
    {
      id: "a1",
      role: "assistant",
      content: "",
      createdAt: 2,
      toolCalls: [
        { id: "ca1", name: "create_artifact", arguments: JSON.stringify({ title: "月支出统计看板", kind: "html", content: initialHtml }) },
        { id: "e1", name: "edit_file", arguments: JSON.stringify({ path, old_string: "<h1>old</h1>", new_string: "<h1>new</h1>\n<p>m1</p>" }) },
        { id: "e2", name: "edit_file", arguments: JSON.stringify({ path, old_string: "<p>m1</p>", new_string: "<p>m1</p>\n<p>m2</p>" }) },
      ],
    },
    { id: "t1", role: "tool", toolCallId: "ca1", artifactId: "art-dash", content: "{}", createdAt: 3 },
    { id: "t2", role: "tool", toolCallId: "e1", content: JSON.stringify({ status: "ok", path, line: 4 }), createdAt: 4 },
    { id: "t3", role: "tool", toolCallId: "e2", content: JSON.stringify({ status: "ok", path, line: 5 }), createdAt: 5 },
  ];
  const ch = fileChanges(sameTurn, path, artifact);
  assert.equal(ch.length, 3);
  assert.equal(ch[0].isNew, true);
  assert.equal(originalOf("<!doctype html>\n<html>\n<body>\n<h1>new</h1>\n<p>m1</p>\n<p>m2</p>\n</body>\n</html>", ch), "");
  assert.deepEqual(computeFileChangeStats(sameTurn, path, artifact, sameTurn), { add: 8, del: 0 });

  // 跨轮：第 1 轮 create_artifact，第 2 轮 edit_file 修改该落盘文件
  const turn1 = [
    { id: "u1", role: "user", content: "创建", createdAt: 1 },
    { id: "a1", role: "assistant", content: "", createdAt: 2, toolCalls: [{ id: "ca1", name: "create_artifact", arguments: JSON.stringify({ content: initialHtml }) }] },
    { id: "t1", role: "tool", toolCallId: "ca1", artifactId: "art-dash", content: "{}", createdAt: 3 },
  ];
  const turn2 = [
    { id: "u2", role: "user", content: "修正数据", createdAt: 10 },
    { id: "a2", role: "assistant", content: "", createdAt: 11, toolCalls: [{ id: "e1", name: "edit_file", arguments: JSON.stringify({ path, old_string: "<h1>old</h1>", new_string: "<h1>new</h1>\n<p>m1</p>" }) }] },
    { id: "t2", role: "tool", toolCallId: "e1", content: JSON.stringify({ status: "ok", path, line: 4 }), createdAt: 12 },
  ];
  const all = [...turn1, ...turn2];
  assert.deepEqual(computeFileChangeStats(turn1, path, artifact, all), { add: 6, del: 0 });
  assert.deepEqual(computeFileChangeStats(turn2, path, artifact, all), { add: 2, del: 1 });
  assert.deepEqual(computeFileChangeStats(all, path, artifact, all), { add: 7, del: 0 });
});

test("file-chips 识别文件名、跳过代码/链接节点并按对话上下文解析打开目标", () => {
  assert.equal(isFileName("src/main.py"), true);
  assert.equal(isFileName("复利表.md"), true);
  assert.equal(isFileName("next.js"), false);
  assert.equal(isFileName("v1.2"), false);

  const tree = {
    type: "root",
    children: [
      { type: "element", tagName: "p", children: [{ type: "text", value: "请查看 src/main.py 与 react.js" }] },
      { type: "element", tagName: "code", children: [{ type: "text", value: "src/main.py" }] },
      { type: "element", tagName: "a", children: [{ type: "text", value: "notes.md" }] },
    ],
  };
  rehypeFileChips()(tree);
  assert.deepEqual(tree.children[0].children, [
    { type: "text", value: "请查看 " },
    { type: "element", tagName: "span", properties: { className: ["file-chip"] }, children: [{ type: "text", value: "src/main.py" }] },
    { type: "text", value: " 与 react.js" },
  ]);
  assert.equal(tree.children[1].children[0].type, "text");
  assert.equal(tree.children[2].children[0].type, "text");

  const msgs = [
    { id: "m1", role: "assistant", content: "", createdAt: 1, toolCalls: [{ id: "1", name: "read_file", arguments: JSON.stringify({ path: "demo/fib.py" }) }] },
  ];
  const artifacts = [{ id: "art-1", title: "周报", type: "markdown", file: "reports/weekly.md" }];
  assert.deepEqual(resolveFileName("./reports/weekly.md", msgs, artifacts), { type: "artifact", id: "art-1" });
  assert.deepEqual(resolveFileName("周报", msgs, artifacts), { type: "artifact", id: "art-1" });
  assert.deepEqual(resolveFileName("fib.py", msgs, artifacts), { type: "file", path: "demo/fib.py" });
  assert.deepEqual(resolveFileName("./unknown.txt", msgs, artifacts), { type: "file", path: "unknown.txt" });
});

test("文件名解析优先采用子任务回传和成功写入路径，保留显式目录并避开同名歧义", () => {
  const path = "src/js/03-log-generator.js";
  const messages = [
    { role: "tool", content: "", outputFiles: [path] },
    { role: "assistant", toolCalls: [{ id: "read", name: "read_file", arguments: '{"path":"baseline/03-log-generator.js"}' }] },
  ];
  const open = (name) => resolveFileName(name, messages, []).path;
  assert.equal(open("03-log-generator.js"), path);
  assert.equal(open("/workspace/src/js/03-log-generator.js"), path);
  assert.equal(open("baseline/03-log-generator.js"), "baseline/03-log-generator.js");
  assert.equal(open("./03-log-generator.js"), "03-log-generator.js");
  assert.equal(open("/workspace/03-log-generator.js"), "03-log-generator.js");
  assert.equal(open(".\\03-log-generator.js"), "03-log-generator.js");
  messages.push({ role: "tool", content: "", outputFiles: ["app/03-log-generator.js"] });
  assert.equal(open("03-log-generator.js"), "03-log-generator.js");
});

test("resolveFileName 从命令、脚本和正文中提取唯一的子目录路径且遇多义不猜测", () => {
  const single = [
    {
      role: "assistant",
      content: "",
      toolCalls: [{ id: "py1", name: "run_python", arguments: JSON.stringify({ code: 'open("build/summary.json", "w").write("{}")' }) }],
    },
    { role: "tool", toolCallId: "py1", content: "已写入 build/summary.json" },
  ];
  assert.deepEqual(resolveFileName("summary.json", single, []), { type: "file", path: "build/summary.json" });
  assert.deepEqual(resolveFileName("./summary.json", single, []), { type: "file", path: "summary.json" });

  const ambiguous = [
    { role: "assistant", content: "对比了 a/summary.json 和 b/summary.json" },
  ];
  assert.deepEqual(resolveFileName("summary.json", ambiguous, []), { type: "file", path: "summary.json" });
});

test("已卸载的编辑结果保留工作区路径和行号，变更与文件名解析指向同一文件", () => {
  const messages = [
    { role: "assistant", toolCalls: [{ id: "edit", name: "edit_file", arguments: '{"path":"old/a.js","old_string":"x","new_string":"y"}' }] },
    { role: "tool", status: "ok", toolCallId: "edit", content: "已卸载", toolResult: { fields: { path: "/workspace/src/a.js", line: 7 } } },
  ];
  assert.equal(resolveFileName("a.js", messages, []).path, "src/a.js");
  assert.equal(fileChanges(messages, "src/a.js")[0].startLine, 7);
  assert.equal(fileChanges(messages, "old/a.js").length, 0);
});

test("highlight 正确映射语言、转义纯文本及超长代码并闭合跨行 span", () => {
  assert.equal(langOf("packages/ui/App.tsx"), "typescript");
  assert.equal(langOf("run.py"), "python");
  assert.equal(langOf("build.sh"), "bash");
  assert.equal(langOf("index.html"), "xml");
  assert.equal(langOf("README.txt"), "plaintext");
  assert.equal(langOf("nonexistent_lang_xyz"), "");

  assert.equal(highlight("<script>alert(1)</script>", "plaintext"), "&lt;script&gt;alert(1)&lt;/script&gt;");
  assert.equal(highlight("<b>" + "x".repeat(80_005), "html"), "&lt;b&gt;" + "x".repeat(80_005));

  const lines = highlightLines('const s = `line1\nline2`;\nconst n = 1;', "ts");
  assert.equal(lines.length, 3);
  for (const line of lines) {
    const opens = (line.match(/<span[^>]*>/g) ?? []).length;
    const closes = (line.match(/<\/span>/g) ?? []).length;
    assert.equal(opens, closes);
  }
});

test("createLiveStore 合并连续输出、截断上限并管理审批与订阅清理", () => {
  const store = createLiveStore();
  let notifications = 0;
  const off = store.subscribe(() => { notifications++; });

  store.apply({ type: "tool_output", callId: "c1", stream: "out", delta: "hello " });
  store.apply({ type: "tool_output", callId: "c1", stream: "out", delta: "world" });
  store.apply({ type: "tool_output", callId: "c1", stream: "err", delta: "warn" });
  assert.deepEqual(store.getOutput("c1"), [
    { s: "out", t: "hello world" },
    { s: "err", t: "warn" },
  ]);

  store.apply({ type: "tool_output", callId: "c2", stream: "out", delta: "a".repeat(200_050) });
  const totalLen = store.getOutput("c2").reduce((sum, chunk) => sum + chunk.t.length, 0);
  assert.equal(totalLen, 200_000);

  store.apply({ type: "approval", callId: "c1", approvalId: "ap-1", command: "rm -rf /tmp/x", reason: "清理" });
  assert.deepEqual(store.getApprovals(), { c1: { approvalId: "ap-1", command: "rm -rf /tmp/x", reason: "清理" } });
  store.apply({ type: "approval_end", callId: "c1" });
  assert.deepEqual(store.getApprovals(), {});

  off();
  const countBeforeUnsubscribedApply = notifications;
  store.reset();
  assert.equal(notifications, countBeforeUnsubscribedApply);
});
