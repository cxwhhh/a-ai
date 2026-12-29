import assert from "node:assert/strict";
import { test } from "node:test";
import { load, store } from "../../../tests/fixtures/agent-runtime.mjs";

const { SubagentOrchestrator } = load("packages/subagent/src/subagent.ts");
const { openSessionWorkspace } = load("packages/workspace/src/session-workspace.ts");

test("子线程启用 CoT 压缩：双份落盘、第二步回传完整原文、且 maxConcurrency=1 不死锁", async () => {
  const service = new SubagentOrchestrator({ global: 1, user: 1, session: 1, provider: 1, commands: 1 });
  const session = store.createSession("u");
  const owner = { sessionId: session.id, userId: "u" };
  const { workspace } = openSessionWorkspace("u", session.id);

  // 使用非重复的长原始思考文本，避免触发子线程 StreamRepetition 看门狗。
  const longRaw = Array.from({ length: 16 }, (_, i) =>
    `第 ${i + 1} 步分析：先检查工作区模块 ${i + 1} 的文件边界与接口参数。等等，不对，再核对第 ${i + 1} 处路径依赖与返回值格式。`
  ).join(" ");
  const replayed = [];
  let childCalls = 0;
  let summaryCalls = 0;

  const childProvider = {
    id: "child-deepseek",
    connectionId: "ds",
    maxConcurrency: 1,
    requestOptions: () => ({ protocol: "openai-compatible", model: "deepseek-v4-pro", reasoningFormat: "raw", sendReasoning: true }),
    async *stream(req) {
      childCalls++;
      replayed.push(req.messages);
      if (childCalls === 1) {
        yield { type: "reasoning", delta: longRaw, format: "raw" };
        yield { type: "tool_call", call: { id: "c1", name: "list_files", arguments: "{}" } };
        yield { type: "done", finishReason: "tool_calls" };
        return;
      }
      yield { type: "text", delta: "已完成工作区查看。" };
      yield { type: "done", finishReason: "stop" };
    },
  };

  // 与子线程共享 connectionId，若错误绑定了 capacity 锁则会在 maxConcurrency=1 时死锁。
  const summaryProvider = {
    id: "summary-tiny",
    connectionId: "ds",
    maxConcurrency: 1,
    requestOptions: () => ({ protocol: "openai-compatible", model: "deepseek-chat", thinking: "disabled", sendReasoning: false }),
    async *stream() {
      summaryCalls++;
      yield { type: "text", delta: "**检查工作区**：读取目录并核对路径结构。" };
      yield { type: "done", finishReason: "stop", usage: { inputTokens: 60, outputTokens: 16 } };
    },
  };

  const task = await service.start(
    { access: "readonly", task: "列出工作区文件并说明" },
    {
      ...owner,
      workspace,
      provider: childProvider,
      reasoningSummary: { enabled: true, provider: summaryProvider },
      disabled: {},
    },
    { runId: "cot1", inputId: "cot1" },
  ).finished;

  assert.equal(task.status, "completed");
  assert.equal(summaryCalls, 1, "子线程长思考整步只应调用 1 次全局摘要小模型");
  const firstAssistant = task.messages.find((m) => m.role === "assistant");
  assert.equal(firstAssistant?.reasoning, longRaw, "子线程消息必须完整保留原始思维链");
  assert.equal(firstAssistant?.reasoningFormat, "raw");
  assert.equal(firstAssistant?.reasoningSummarySource, "model");
  assert.equal(firstAssistant?.reasoningSummary, "**检查工作区**：读取目录并核对路径结构。", "单行精炼摘要直接保留并落盘");

  // 验证第二步工具调用回传给 DeepSeek 子线程模型的历史消息里带着完整 reasoning 原文。
  assert.ok(replayed.length >= 2);
  const replayedAssistant = replayed[1].find((m) => m.role === "assistant");
  assert.equal(replayedAssistant?.reasoning, longRaw);
});

test("异构子线程使用 summary 模型时不触发摘要小模型（避免二次压缩）", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u");
  const owner = { sessionId: session.id, userId: "u" };
  const { workspace } = openSessionWorkspace("u", session.id);

  let summaryCalls = 0;
  const claudeChild = {
    id: "child-claude",
    requestOptions: () => ({ protocol: "anthropic", model: "claude-opus-5-5", reasoningFormat: "summary" }),
    async *stream() {
      const summaryLines = Array.from({ length: 18 }, (_, i) =>
        `**阶段 ${i + 1}**：已确认第 ${i + 1} 项约束并整理输出要点。`
      ).join("\n");
      yield { type: "reasoning", delta: summaryLines, format: "summary" };
      yield { type: "text", delta: "子线程结果。" };
      yield { type: "done", finishReason: "stop" };
    },
  };
  const summaryProvider = {
    id: "summary-tiny",
    async *stream() {
      summaryCalls++;
      yield { type: "text", delta: "不应调用" };
      yield { type: "done", finishReason: "stop" };
    },
  };

  const task = await service.start(
    { access: "readonly", task: "直接回答" },
    {
      ...owner,
      workspace,
      provider: claudeChild,
      reasoningSummary: { enabled: true, provider: summaryProvider },
      disabled: {},
    },
    { runId: "cot2", inputId: "cot2" },
  ).finished;

  assert.equal(task.status, "completed");
  assert.equal(summaryCalls, 0);
  const assistant = task.messages.find((m) => m.role === "assistant");
  assert.equal(assistant?.reasoningFormat, "summary");
  assert.equal(assistant?.reasoningSummarySource, "passthrough");
});
