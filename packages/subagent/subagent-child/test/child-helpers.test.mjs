import { test } from "node:test";
import assert from "node:assert/strict";
import { load } from "../../../../tests/fixtures/agent-runtime.mjs";

const { makePrompt } = load("packages/subagent/subagent-child/src/child-prompt.ts");
const {
  codeOutcome,
  documentExcerpt,
  lookupSignature,
  resultSource,
  scopedToolSpecs,
} = load("packages/subagent/subagent-child/src/scoped-tool-executor.ts");

test("subagent-child：makePrompt 按微调、执行、只读续聊与调研正确生成权限边界提示", () => {
  const rev = makePrompt("负责修改", [], [], [], "src/a.ts");
  assert.match(rev, /唯一可读写的文件是 "src\/a\.ts"/);

  const impl = makePrompt("负责实现", ["通过测试"], ["fact:ok"], ["改代码", "跑测试"], undefined, ["src/a.ts"], false);
  assert.match(impl, /明确可写的文件为 \["src\/a\.ts"\]/);
  assert.match(impl, /1\. 改代码/);
  assert.match(impl, /只负责这些事实：fact:ok/);
  assert.match(impl, /严禁新增、改名或输出其他分支的事实键/);
  assert.ok(impl.includes('"facts":[{"key":"fact:ok"'));
  assert.ok(makePrompt("核对", ["验收"], [], []).includes('"facts":[]'));

  const followup = makePrompt("只读回答", [], [], [], undefined, undefined, true);
  assert.match(followup, /本次续聊只读，不得修改文件或执行命令/);
});

test("subagent-child：codeOutcome 兼容省略 timedOut 的数值退出码并拒绝非结构化文本", () => {
  assert.deepEqual(codeOutcome(JSON.stringify({ exitCode: 0 })), { exitCode: 0, timedOut: false });
  assert.deepEqual(codeOutcome(JSON.stringify({ exitCode: 1, timedOut: true })), { exitCode: 1, timedOut: true });
  assert.deepEqual(codeOutcome(JSON.stringify({ exitCode: null, timedOut: true })), { exitCode: null, timedOut: true });
  assert.equal(codeOutcome("exitCode=0"), undefined);
});

test("subagent-child：resultSource 对 FILE_TOOLS 严守路径语义，不把 grep pattern 混入 source", () => {
  const grepCall = { id: "c1", name: "grep", arguments: JSON.stringify({ pattern: "../secret" }) };
  assert.equal(resultSource(grepCall, "match line"), ".");

  const webCall = { id: "c2", name: "web_fetch", arguments: JSON.stringify({ url: "https://example.com" }) };
  assert.equal(resultSource(webCall, JSON.stringify({ url: "https://example.com/final" })), "https://example.com/final");
});

test("subagent-child：lookupSignature 忽略 purpose/factKey 并对参数键稳定排序", () => {
  const sig1 = lookupSignature("read_file", { path: "a.ts", limit: 10, purpose: "说明 A", factKey: "k1" });
  const sig2 = lookupSignature("read_file", { limit: 10, path: "a.ts", purpose: "说明 B", factKey: "k2" });
  assert.equal(sig1, sig2);
});

test("subagent-child：scopedToolSpecs 与 documentExcerpt 正确追加 factKey 约束和分页提示", () => {
  const specs = scopedToolSpecs([{ name: "read_file", description: "", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }], ["k1"]);
  assert.deepEqual(specs[0].parameters.properties.factKey, { type: "string", enum: ["k1"] });
  assert.deepEqual(specs[0].parameters.required, ["path"]);
  assert.deepEqual(scopedToolSpecs(specs, ["k1", "k2"])[0].parameters.required, ["path", "factKey"]);

  const excerpt = documentExcerpt(JSON.stringify({ content: "hello", totalChars: 10 }), 0);
  assert.equal(excerpt.text, "hello");
  assert.match(excerpt.next, /offset=5/);
});
