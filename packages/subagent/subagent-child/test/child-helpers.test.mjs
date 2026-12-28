import assert from "node:assert/strict";
import { test } from "node:test";
import { load } from "../../../../tests/fixtures/agent-runtime.mjs";

const { makePrompt } = load("packages/subagent/subagent-child/src/child-prompt.ts");
const { lookupSignature, documentExcerpt, resultSource } = load("packages/subagent/subagent-child/src/scoped-tool-executor.ts");

test("subagent-child：makePrompt 按微调、只读续聊、工作区读写与只读模式生成清晰提示", () => {
  const scopeOf = ({ access = "readonly", revisionPath, writeScopeLabels = [], hasTodo = true, hasArtifact = false }) => ({
    access,
    revisionPath,
    writeScopeLabels,
    find: (name) => (name === "todo_write" ? hasTodo : name === "create_artifact" ? hasArtifact : undefined),
  });

  const revision = makePrompt("", scopeOf({ access: "workspace", revisionPath: "src/app.ts" }), false);
  assert.match(revision, /文件微调/);
  assert.match(revision, /"src\/app\.ts"/);

  const ws = makePrompt("项目规范：保持简洁", scopeOf({ access: "workspace", writeScopeLabels: ["src/", "output/"], hasArtifact: true }), false);
  assert.match(ws, /工作区读写与执行模式/);
  assert.match(ws, /真实成品/);
  assert.match(ws, /create_artifact/);
  assert.match(ws, /todo_write/);
  assert.match(ws, /项目规范：保持简洁/);

  const followup = makePrompt("", scopeOf({ access: "readonly" }), true);
  assert.match(followup, /本次续聊只读/);

  const ro = makePrompt("", scopeOf({ access: "readonly" }), false);
  assert.match(ro, /只读模式/);
  assert.match(ro, /不能修改文件或执行命令/);
});

test("subagent-child：lookupSignature 忽略 purpose 并对参数键稳定排序", () => {
  const a = lookupSignature("read_file", { path: "a.ts", purpose: "查看", offset: 10 });
  const b = lookupSignature("read_file", { offset: 10, path: "a.ts", purpose: "不同说明" });
  assert.equal(a, b);
  assert.notEqual(a, lookupSignature("read_file", { path: "b.ts", offset: 10 }));
});

test("subagent-child：documentExcerpt 与 resultSource 保持分页提示与路径语义", () => {
  const page = documentExcerpt(JSON.stringify({ content: "hello world", totalChars: 100 }), 0);
  assert.equal(page.text, "hello world");
  assert.match(page.next, /offset=11/);

  assert.equal(resultSource({ id: "1", name: "grep", arguments: JSON.stringify({ pattern: "TODO" }) }, "no json"), ".");
  assert.equal(resultSource({ id: "2", name: "read_file", arguments: JSON.stringify({ path: "src/a.ts" }) }, JSON.stringify({ path: "src/a.ts" })), "src/a.ts");
  assert.equal(resultSource({ id: "3", name: "web_fetch", arguments: JSON.stringify({ url: "https://example.com" }) }, JSON.stringify({ url: "https://example.com/final" })), "https://example.com/final");
});
