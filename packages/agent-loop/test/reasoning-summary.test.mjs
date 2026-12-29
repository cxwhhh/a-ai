import assert from "node:assert/strict";
import { test } from "node:test";
import { load, store } from "../../../tests/fixtures/agent-runtime.mjs";

const { runAgent } = load("packages/agent-loop/src/run.ts");
const { createConversationTrace } = load("packages/conversation-trace/src/recorder.ts");
const { readSessionTrace } = load("packages/conversation-trace/src/projection.ts");
const { readTraceEntry } = load("packages/conversation-trace/src/store.ts");
const { openSessionWorkspace } = load("packages/workspace/src/session-workspace.ts");
const { displayReasoning } = load("packages/protocol/src/lib/reasoning.ts");

test("主循环端到端：DeepSeek 长思考双份落盘/回传原文/短思考免压透传/Trace 双份留存", async () => {
  const session = store.createSession("u");
  const { workspace } = openSessionWorkspace("u", session.id);
  const longRaw = Array.from({ length: 18 }, (_, i) =>
    `第 ${i + 1} 步思考：先检查 packages/llm/src/index.ts 的路由分支。等等，不对，让我再核对第 ${i + 1} 处兼容字段和回传逻辑。`
  ).join(" ");

  const replayed = [];
  let mainCalls = 0;
  let summaryCalls = 0;

  const deepseekMain = {
    id: "ds · deepseek-v4-pro",
    connectionId: "ds",
    requestOptions: () => ({ protocol: "openai-compatible", model: "deepseek-v4-pro", reasoningFormat: "raw", sendReasoning: true }),
    async *stream(req) {
      mainCalls++;
      replayed.push(req.messages);
      if (mainCalls === 1) {
        for (let i = 0; i < longRaw.length; i += 200) {
          yield { type: "reasoning", delta: longRaw.slice(i, i + 200), format: "raw" };
        }
        yield { type: "tool_call", call: { id: "call_1", name: "list_files", arguments: "{}" } };
        yield { type: "done", finishReason: "tool_calls", usage: { inputTokens: 100, outputTokens: 500, reasoningTokens: 450 } };
        return;
      }
      yield { type: "reasoning", delta: "目录为空，直接回答。", format: "raw" };
      yield { type: "text", delta: "已完成检查。" };
      yield { type: "done", finishReason: "stop", usage: { inputTokens: 600, outputTokens: 40, reasoningTokens: 15 } };
    },
  };

  const tinySummarizer = {
    id: "摘要 · ds · deepseek-chat",
    requestOptions: () => ({ protocol: "openai-compatible", model: "deepseek-chat", thinking: "disabled", sendReasoning: false }),
    async *stream() {
      summaryCalls++;
      // 模拟慢速本地小模型，验证不会阻塞主循环后续 text / tool_call。
      await new Promise((resolve) => setTimeout(resolve, 60));
      yield { type: "reasoning", delta: "内部草稿不应出现" };
      yield { type: "text", delta: "- **检查路由**：核对模型路由与协议回传边界。\n- **下一步**：执行目录列表检查。" };
      yield { type: "done", finishReason: "stop", usage: { inputTokens: 90, outputTokens: 20 } };
    },
  };

  const input = { id: "m-in-1", role: "user", content: "检查工作区文件", createdAt: Date.now() };
  store.addMessage(session, input);
  const events = [];
  const convTrace = createConversationTrace({
    sessionId: session.id, runId: "r-cot", inputId: input.id, model: "ds/deepseek-v4-pro", effort: "high",
  });

  for await (const ev of runAgent({
    provider: deepseekMain,
    session,
    workspace,
    userId: "u",
    maxFixRounds: 0,
    conversationTrace: convTrace,
    reasoningSummary: { enabled: true, provider: tinySummarizer },
  })) {
    events.push(ev);
  }

  assert.equal(mainCalls, 2);
  assert.equal(summaryCalls, 1, "长思考整步只应调用 1 次全局摘要小模型");
  assert.ok(events.some((e) => e.type === "reasoning_summary"));
  assert.equal(events.filter((e) => e.type === "reasoning").map((e) => e.delta).join(""), "目录为空，直接回答。");

  const assistants = session.messages.filter((m) => m.role === "assistant");
  // 第 1 步长原始 CoT：双份落盘，前端展示摘要，内部草稿不泄漏
  assert.equal(assistants[0].reasoning, longRaw);
  assert.equal(assistants[0].reasoningFormat, "raw");
  assert.equal(assistants[0].reasoningSummarySource, "model");
  assert.ok(assistants[0].reasoningSummary?.includes("- **检查路由**"));
  assert.ok(!assistants[0].reasoningSummary?.includes("内部草稿"));
  assert.equal(displayReasoning(assistants[0]), assistants[0].reasoningSummary);

  // 校验异步回写确实已落入 SQLite messages 表
  const reloaded = store.getSession(session.id, "u");
  assert.equal(reloaded?.messages.find((m) => m.id === assistants[0].id)?.reasoningSummary, assistants[0].reasoningSummary);
  assert.equal(reloaded?.messages.find((m) => m.id === assistants[0].id)?.reasoningSummarySource, "model");

  // 第 2 步请求中回传的 assistant.reasoning 与原始 CoT 完全一致
  assert.equal(replayed[1].find((m) => m.role === "assistant")?.reasoning, longRaw);

  // 第 2 步短思考：免压透传，展示原文
  assert.equal(assistants[1].reasoning, "目录为空，直接回答。");
  assert.equal(assistants[1].reasoningFormat, "raw");
  assert.equal(assistants[1].reasoningSummarySource, "passthrough");
  assert.equal(displayReasoning(assistants[1]), "目录为空，直接回答。");

  // Trace 列表与请求详情均同时留存原文与摘要
  const trace = readSessionTrace(session.id, "u");
  const modelRow0 = trace.rows.find((r) => r.kind === "model" && !r.traceId);
  const reqRow0 = trace.rows.find((r) => r.kind === "model" && r.traceId);
  assert.equal(modelRow0?.reasoning, longRaw);
  assert.equal(modelRow0?.reasoningSummary, assistants[0].reasoningSummary);
  assert.equal(modelRow0?.reasoningFormat, "raw");
  assert.equal(modelRow0?.reasoningSummarySource, "model");

  const detail0 = readTraceEntry(session.id, "u", reqRow0.traceId);
  assert.equal(detail0?.response?.reasoningSummary, assistants[0].reasoningSummary);
  assert.equal(detail0?.response?.reasoningFormat, "raw");
  assert.equal(detail0?.response?.blocks?.find((b) => b.kind === "reasoning")?.text?.length, longRaw.length);
});

test("主循环切换为 Claude（summary）时零次调用摘要小模型", async () => {
  const session = store.createSession("u");
  const { workspace } = openSessionWorkspace("u", session.id);
  let summaryCalls = 0;

  const claudeMain = {
    id: "claude-opus-5-5",
    requestOptions: () => ({ protocol: "anthropic", model: "claude-opus-5-5", reasoningFormat: "summary" }),
    async *stream() {
      const summaryLines = Array.from({ length: 15 }, (_, i) =>
        `**阶段 ${i + 1}**：确认约束并组织输出。`
      ).join("\n");
      yield { type: "reasoning", delta: summaryLines, format: "summary" };
      yield { type: "text", delta: "已完成。" };
      yield { type: "done", finishReason: "stop", usage: { inputTokens: 80, outputTokens: 30 } };
    },
  };
  const tinySummarizer = {
    id: "摘要模型",
    async *stream() {
      summaryCalls++;
      yield { type: "text", delta: "不应被调用" };
      yield { type: "done", finishReason: "stop" };
    },
  };

  const input = { id: "m-in-2", role: "user", content: "直接回答", createdAt: Date.now() };
  store.addMessage(session, input);
  for await (const _ev of runAgent({
    provider: claudeMain,
    session,
    workspace,
    userId: "u",
    maxFixRounds: 0,
    reasoningSummary: { enabled: true, provider: tinySummarizer },
  })) { /* consume */ }

  assert.equal(summaryCalls, 0);
  const assistant = session.messages.find((m) => m.role === "assistant");
  assert.equal(assistant?.reasoningFormat, "summary");
  assert.equal(assistant?.reasoningSummarySource, "passthrough");
  assert.equal(assistant?.reasoningSummary, undefined);
});
