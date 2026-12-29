import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { buildSync } from "esbuild";

const entry = fileURLToPath(new URL("../src/reasoning-summary.ts", import.meta.url));
const protocolEntry = fileURLToPath(new URL("../../protocol/src/lib/reasoning.ts", import.meta.url));
const compatEntry = fileURLToPath(new URL("../src/providers/openai-compatible.ts", import.meta.url));
const [summaryCode, protocolCode, compatCode] = buildSync({
  entryPoints: [entry, protocolEntry, compatEntry], bundle: true, format: "cjs", platform: "node",
  packages: "external", write: false, outdir: "unused",
}).outputFiles;
const load = (code) => {
  const mod = { exports: {} };
  new Function("require", "module", "exports", code.text)(createRequire(import.meta.url), mod, mod.exports);
  return mod.exports;
};
const {
  classifyReasoningText,
  cleanSummary,
  clearReasoningFormatCache,
  createReasoningSummarizer,
  extractLiveReasoningHint,
  extractLocalReasoningSummary,
  getCachedReasoningFormat,
  sampleReasoningForSummary,
} = load(summaryCode);
const { inferModelReasoningFormat, displayReasoning } = load(protocolCode);
const { OpenAICompatibleProvider } = load(compatCode);

test("四层静态判定：L0 覆写 > L1 预设 > L2 聚合网关模型族谱", () => {
  // L0 显式覆写
  assert.equal(inferModelReasoningFormat({ modelId: "deepseek-r1", reasoningMode: "summary" }, { preset: "deepseek" }), "summary");
  assert.equal(inferModelReasoningFormat({ modelId: "claude-opus-5-5", reasoningMode: "raw" }, { preset: "anthropic" }), "raw");

  // L1 预设与演示
  assert.equal(inferModelReasoningFormat({ value: "mock" }), "summary");
  assert.equal(inferModelReasoningFormat({ modelId: "any" }, { preset: "anthropic" }), "summary");
  assert.equal(inferModelReasoningFormat({ modelId: "any" }, { preset: "deepseek" }), "raw");

  // L2 聚合网关（custom preset，例如 OpenCode / OpenRouter 订阅）
  const gateway = { preset: "custom", baseUrl: "https://opencode.example/v1" };
  assert.equal(inferModelReasoningFormat({ modelId: "anthropic/claude-sonnet-4-5" }, gateway), "summary");
  assert.equal(inferModelReasoningFormat({ modelId: "openai/gpt-5.2" }, gateway), "summary");
  assert.equal(inferModelReasoningFormat({ modelId: "openai/o3-mini" }, gateway), "summary");
  assert.equal(inferModelReasoningFormat({ modelId: "google/gemini-2.5-pro" }, gateway), "summary");
  assert.equal(inferModelReasoningFormat({ modelId: "deepseek/deepseek-r1" }, gateway), "raw");
  assert.equal(inferModelReasoningFormat({ modelId: "qwen/qwen3-235b" }, gateway), "raw");
  assert.equal(inferModelReasoningFormat({ modelId: "qwen/qwq-32b" }, gateway), "raw");
  assert.equal(inferModelReasoningFormat({ modelId: "moonshot/kimi-k2-thinking" }, gateway), "raw");
  assert.equal(inferModelReasoningFormat({ modelId: "opencode/auto" }, gateway), "unknown");
  assert.equal(inferModelReasoningFormat({ modelId: "local-alias" }, { preset: "custom", baseUrl: "http://127.0.0.1:11434/v1" }), "raw");

  assert.equal(displayReasoning({ reasoning: "原文", reasoningSummary: "摘要" }), "摘要");
  assert.equal(displayReasoning({ reasoning: "原文" }), "原文");
});

test("OpenAICompatibleProvider 解析 reasoning_details 的 summary/text 语义标签", async (t) => {
  const sse = (...events) => new Response(events.map((ev) => `data: ${JSON.stringify(ev)}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "Content-Type": "text/event-stream" },
  });
  const dns = await import("node:dns/promises");
  t.mock.method(dns.default, "lookup", async () => [{ address: "93.184.215.14", family: 4 }]);
  t.mock.method(globalThis, "fetch", async () => sse(
    { choices: [{ delta: { reasoning_details: [{ type: "reasoning.summary", summary: "阶段摘要" }] } }] },
    { choices: [{ delta: { reasoning_details: [{ type: "reasoning.text", text: "原始思考" }] } }] },
    { choices: [{ delta: { reasoning: "兼容字段思考" }, finish_reason: "stop" }] },
  ));
  const provider = new OpenAICompatibleProvider({ baseUrl: "https://proxy.example/v1", apiKey: "k", model: "alias" });
  const chunks = [];
  for await (const c of provider.stream({ messages: [{ role: "user", content: "hi" }] })) chunks.push(c);
  const reasoning = chunks.filter((c) => c.type === "reasoning");
  assert.deepEqual(reasoning, [
    { type: "reasoning", delta: "阶段摘要", format: "summary" },
    { type: "reasoning", delta: "原始思考", format: "raw" },
    { type: "reasoning", delta: "兼容字段思考" },
  ]);
});

test("summary 模型与短思考绝对不触发摘要小模型（杜绝二次压缩）", async () => {
  let modelCalls = 0;
  const fakeSummaryModel = {
    id: "tiny",
    async *stream() {
      modelCalls++;
      yield { type: "text", delta: "**不应出现**：错误压缩" };
      yield { type: "done", finishReason: "stop" };
    },
  };
  const passthrough = [];
  const summaries = [];
  const s1 = createReasoningSummarizer({
    enabled: true,
    provider: fakeSummaryModel,
    formatHint: "summary",
    onPassthrough: (delta) => passthrough.push(delta),
    onSummary: (ev) => summaries.push(ev),
  });
  s1.push("A".repeat(1200));
  const r1 = await s1.finish();
  assert.equal(modelCalls, 0);
  assert.equal(r1.source, "passthrough");
  assert.equal(r1.format, "summary");
  assert.equal(summaries.length, 0);
  assert.equal(passthrough.join("").length, 1200);

  // raw 但总长低于免压阈值（< 360）也直接透传
  const shortPass = [];
  const s2 = createReasoningSummarizer({
    enabled: true,
    provider: fakeSummaryModel,
    formatHint: "raw",
    onPassthrough: (delta) => shortPass.push(delta),
    onSummary: () => { throw new Error("不应触发摘要"); },
  });
  s2.push("短思考步骤。");
  const r2 = await s2.finish();
  assert.equal(modelCalls, 0);
  assert.equal(r2.source, "passthrough");
  assert.equal(shortPass.join(""), "短思考步骤。");
});

test("L3 运行时特征判定并缓存 unknown 别名模型", async () => {
  clearReasoningFormatCache();
  const rawCot = "等等，让我再检查一下这个函数的实现。Wait, hmm, let me double check why this returns undefined. 不对，好像前面漏掉了边界条件？再想想，是不是应该先读一下配置文件再决定怎么改？" .repeat(4);
  const summaryText = "**分析需求**：确认目标模块与边界。\n\n**检查配置**：核对现有参数与兼容性。\n\n**执行修改**：按最小变更路径更新并准备测试。";
  assert.equal(classifyReasoningText(rawCot), "raw");
  assert.equal(classifyReasoningText(summaryText), "summary");

  const summaries = [];
  const s = createReasoningSummarizer({
    enabled: true,
    formatHint: "unknown",
    cacheKey: "opencode:auto",
    onPassthrough: () => {},
    onSummary: (ev) => summaries.push(ev),
  });
  s.push(rawCot);
  const res = await s.finish();
  assert.equal(res.format, "raw");
  assert.equal(res.source, "heuristic");
  assert.equal(getCachedReasoningFormat("opencode:auto"), "raw");
  assert.ok(summaries.length > 0 && res.summary?.length);
});

test("raw 长思考期间零次调小模型仅推单行本地提示，finish 一次性生成 2–5 条 Markdown 列表", async () => {
  let calls = 0;
  const usageSeen = [];
  const tinyModel = {
    id: "tiny-low",
    async *stream() {
      calls++;
      yield { type: "reasoning", delta: "小模型内部草稿绝不能泄漏到摘要" };
      yield { type: "text", delta: "**目标与方案**：核对路由分支与协议回传边界。\n**执行动作**：确认兼容性后继续检查。" };
      yield { type: "done", finishReason: "stop", usage: { inputTokens: 80, outputTokens: 20 } };
    },
  };
  const updates = [];
  let rawStarted = 0;
  const s = createReasoningSummarizer({
    enabled: true,
    provider: tinyModel,
    formatHint: "raw",
    onRawStart: () => { rawStarted++; },
    onPassthrough: () => { throw new Error("长 raw 不应直接透传原文"); },
    onSummary: (ev) => updates.push(ev),
    onUsage: (u) => usageSeen.push(u),
  });
  s.push("分析用户需求并检查 packages/llm/src/index.ts 中的配置路由。".repeat(30));
  assert.equal(calls, 0, "思考过程中绝不能调用摘要小模型");
  assert.equal(updates.length, 1, "达到免压阈值后应发出 1 次覆盖式本地单行动态提示");
  assert.equal(updates[0].replace, true);
  assert.ok(!updates[0].delta.includes("\n"), "本地动态提示应保持单行");

  const res = await s.finish();
  assert.equal(rawStarted, 1);
  assert.equal(calls, 1, "整步思考结束时应恰好调用 1 次摘要小模型");
  assert.equal(res.format, "raw");
  assert.equal(res.source, "model");
  assert.equal(updates.at(-1)?.replace, true);
  assert.ok(res.summary?.startsWith("- **目标与方案**"), "输出应规范为标准 Markdown 无序列表");
  assert.ok(res.summary?.includes("\n- **执行动作**"));
  assert.ok(!res.summary?.includes("内部草稿"));
  assert.ok(res.summary.length <= 120);
  assert.equal(usageSeen.length, 1);
});

test("sampleReasoningForSummary 偏尾部头中尾采样且 cleanSummary 强封顶 3 条与 120 字", () => {
  const longText = "HEAD_MARKER_" + "a".repeat(5_000) + "MID_MARKER_" + "b".repeat(4_800) + "TAIL_MARKER_" + "c".repeat(200);
  const sampled = sampleReasoningForSummary(longText, 1_000);
  assert.ok(sampled.length <= 1_000);
  assert.ok(sampled.includes("HEAD_MARKER_"), "采样应保留开头目标");
  assert.ok(sampled.includes("MID_MARKER_"), "采样应保留中段关键方案");
  assert.ok(sampled.includes("TAIL_MARKER_"), "采样应保留尾部最终决策");

  const manyLines = Array.from({ length: 8 }, (_, i) => `**条目 ${i + 1}**：${"内容".repeat(20)}`).join("\n");
  const cleaned = cleanSummary(manyLines);
  assert.ok(cleaned.split("\n").length <= 3, "最多保留 3 条");
  assert.ok(cleaned.length <= 120, "总字数不超过 120 字");
  assert.ok(cleaned.split("\n").every((line) => line.startsWith("- ")));

  const single = cleanSummary("确认单文件深色方案与模拟日志结构，开始写入 app/index.html。");
  assert.equal(single, "确认单文件深色方案与模拟日志结构，开始写入 app/index.html。");

  const hint = extractLiveReasoningHint("长思考内容：确定 SVG 分桶方案。".repeat(60));
  assert.ok(hint.startsWith("已推演 "));
  assert.ok(hint.length <= 72);
});

test("小模型失败时静默降级为本地抽取摘要且不抛错", async () => {
  const brokenModel = {
    id: "broken",
    async *stream() {
      throw new Error("503 service unavailable");
    },
  };
  const s = createReasoningSummarizer({
    enabled: true,
    provider: brokenModel,
    formatHint: "raw",
    onPassthrough: () => {},
    onSummary: () => {},
  });
  const longRaw = "先检查 packages/llm/src/index.ts 的模型解析逻辑，确认原因在于缺少 thinking 开关。等等，不对，再确认下 DeepSeek 协议字段。决定修改 getReasoningSummaryProvider 并补充单元测试验证。".repeat(5);
  s.push(longRaw);
  const res = await s.finish();
  assert.equal(res.format, "raw");
  assert.equal(res.source, "heuristic");
  assert.ok(res.summary && res.summary.length > 0 && res.summary.length <= 120);
  assert.ok(extractLocalReasoningSummary(longRaw).includes("- "));
});

test("raw 首个非空分片即触发 onRawStart，且按小模型思考状态动态分配 maxOutputTokens", async () => {
  const seenMaxTokens = [];
  const makeModel = (thinking, reasoningEffort) => ({
    id: `m-${thinking}-${reasoningEffort ?? "none"}`,
    requestOptions: () => ({ protocol: "openai-compatible", model: "tiny", thinking, reasoningEffort }),
    async *stream(req) {
      seenMaxTokens.push(req.maxOutputTokens);
      yield { type: "text", delta: "**要点**：已总结。" };
      yield { type: "done", finishReason: "stop" };
    },
  });

  let rawStarts = 0;
  const sFast = createReasoningSummarizer({
    enabled: true,
    provider: makeModel("disabled", undefined),
    formatHint: "raw",
    onRawStart: () => { rawStarts++; },
    onPassthrough: () => {},
    onSummary: () => {},
  });
  sFast.push("短首片");
  assert.equal(rawStarts, 1, "首个非空 raw 分片即应触发 onRawStart");
  sFast.push("先分析模块依赖并检查接口签名，再确认兼容性与边界条件。".repeat(16));
  await sFast.finish();

  const sLow = createReasoningSummarizer({
    enabled: true,
    provider: makeModel("enabled", "low"),
    formatHint: "raw",
    onPassthrough: () => {},
    onSummary: () => {},
  });
  sLow.push("先分析模块依赖并检查接口签名，再确认兼容性与边界条件。".repeat(18));
  await sLow.finish();

  assert.equal(seenMaxTokens[0], 256);
  assert.equal(seenMaxTokens[1], 1024);
});

test("finish 超时降级后，晚到的 inFlight 摘要不会反向污染已定稿结果", async () => {
  let resolveLate;
  const lateModel = {
    id: "slow-tiny",
    async *stream() {
      await new Promise((resolve) => { resolveLate = resolve; });
      yield { type: "text", delta: "**晚到**：不应污染结果" };
      yield { type: "done", finishReason: "stop" };
    },
  };
  const updates = [];
  const s = createReasoningSummarizer({
    enabled: true,
    provider: lateModel,
    formatHint: "raw",
    callTimeoutMs: 120,
    onPassthrough: () => {},
    onSummary: (ev) => updates.push(ev),
  });
  const longRaw = "先检查 packages/llm/src/reasoning-summary.ts 的收尾竞态条件，确认超时后不应接受晚到响应。等等，不对，再确认下 AbortController 取消链路。决定增加 settled 标记并在 finish 返回前取消在途请求。".repeat(5);
  s.push(longRaw);
  const res = await s.finish();
  assert.equal(res.source, "heuristic");
  const countAtFinish = updates.length;
  resolveLate?.();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(updates.length, countAtFinish, "finish 之后晚到的摘要绝不能再触发 onSummary");
  assert.ok(!updates.some((ev) => ev.delta.includes("不应污染结果")));
});
