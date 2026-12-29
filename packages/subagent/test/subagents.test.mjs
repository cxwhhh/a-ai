import assert from "node:assert/strict";
import { writeFile as saveFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { load, overrides, store } from "../../../tests/fixtures/agent-runtime.mjs";

const { SubagentOrchestrator } = load("packages/subagent/src/subagent.ts");
const { makeSubagentResolver } = load("packages/llm/src/index.ts");
const { openSessionWorkspace } = load("packages/workspace/src/session-workspace.ts");
const { readFile: readText, editFile } = load("packages/tools/src/files.ts");

const done = { type: "done", finishReason: "stop" };
const toolsDone = { type: "done", finishReason: "tool_calls" };
const call = (name, args, id = name) => ({ type: "tool_call", call: { id, name, arguments: JSON.stringify(args) } });
const reply = (content) => ({ type: "text", delta: content });

test("makeSubagentResolver 透传 model 与 reasoningEffort，支持主 Gemini / 子 ChatGPT 异构组合", async () => {
  const seen = [];
  const settings = {
    connections: [
      { id: "gem", name: "Gemini", preset: "custom", baseUrl: "https://g.example/v1", apiKey: "k1", models: [{ id: "gemini-3", contextWindow: 1_000_000, reasoningEfforts: ["low", "high"] }] },
      { id: "oa", name: "OpenAI", preset: "custom", baseUrl: "https://o.example/v1", apiKey: "k2", models: [{ id: "gpt-5", contextWindow: 400_000, reasoningEfforts: ["low", "medium", "high"] }] },
    ],
    subagentModels: {
      default: { model: "oa/gpt-5", effort: "high" },
      fast: { model: "gem/gemini-3", effort: "low" },
    },
  };
  const resolver = makeSubagentResolver(settings, (cfg) => {
    seen.push({ model: cfg.currentModel, effort: cfg.reasoningEffort });
    return { id: `${cfg.currentModel}:${cfg.reasoningEffort}`, async *stream() { yield reply("ok"); yield done; } };
  });
  const def = resolver("default");
  const fast = resolver("fast");
  const strong = resolver("strong");
  assert.equal(def.contextWindow, 400_000);
  assert.equal(def.effort, "high");
  assert.equal(fast.contextWindow, 1_000_000);
  assert.equal(fast.effort, "low");
  // 未单独配置 strong 时回退到 default
  assert.equal(strong.model, "oa/gpt-5");
  assert.equal(strong.effort, "high");
  assert.deepEqual(seen, [
    { model: "oa/gpt-5", effort: "high" },
    { model: "gem/gemini-3", effort: "low" },
    { model: "oa/gpt-5", effort: "high" },
  ]);
});

test("控制台 modelOverride 覆盖与单文件微调（revision）正常工作且支持取消", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u");
  const owner = { sessionId: session.id, userId: "u" };
  const { workspace } = openSessionWorkspace("u", session.id);
  await saveFile(path.join(workspace, "index.html"), "<!-- long child tool receipt 123456789 -->\n".repeat(1_500) + "<h1>Old</h1>\n", "utf8");
  const builtins = overrides["packages/tool-runtime/src/index.ts"];
  const saved = { ...builtins };
  builtins.findTool = (name) => [readText, editFile].find((t) => t.spec.name === name) ?? saved.findTool(name);
  builtins.toolSpecs = () => [readText.spec, editFile.spec];
  try {
    let usedOverride = false;
    const baseProvider = { id: "main-gemini", async *stream() { yield reply("should not run"); yield done; } };
    const overrideProvider = { id: "sub-chatgpt:high", async *stream({ messages }) {
      usedOverride = true;
      if (!messages.some((m) => m.role === "tool")) {
        yield call("read_file", { path: "index.html" }, "r1");
        yield toolsDone;
      } else {
        // 验证经过证据编号包装后，子模型仍能拿到 64k 字符之后的文件尾与完整 JSON。
        const receipt = messages.find(m => m.toolCallId === "r1").content;
        assert.match(JSON.parse(receipt.slice(receipt.indexOf("\n") + 1)).content, /<h1>Old<\/h1>$/);
        yield reply("已读取 index.html");
        yield done;
      }
    } };
    const first = await service.start(
      { task: "读取 index.html", access: "readonly", modelOverride: { model: "oa/gpt-5", effort: "high" } },
      {
        ...owner, workspace, provider: baseProvider, disabled: {},
        resolveExplicitModel: (ov) => (ov.model === "oa/gpt-5" && ov.effort === "high" ? { provider: overrideProvider, contextWindow: 128_000 } : undefined),
      },
      { runId: "ov1", inputId: "ov1" },
    ).finished;
    assert.equal(usedOverride, true);
    assert.equal(first.status, "completed");

    // 针对已读取文件发起定向微调
    const rev = await service.continueTask(
      "把 Old 改成 New",
      "index.html",
      {
        ...owner, workspace,
        provider: { id: "rev-p", async *stream({ messages }) {
          if (!messages.some((m) => m.role === "tool")) {
            yield call("edit_file", { path: "index.html", old_string: "Old", new_string: "New" }, "e1");
            yield toolsDone;
          } else {
            yield reply("已改为 New");
            yield done;
          }
        } },
        disabled: {},
      },
      { runId: "rev1", inputId: "rev1", retryOf: first.id },
    ).finished;
    assert.equal(rev.status, "completed");
    assert.equal(rev.assignment.mode, "revision");

    // 续聊显式传入新的 modelOverride 时应覆盖上一轮模型；传入 null 时清空并跟随默认模型
    let usedFollowupOverride = false;
    let usedDefaultAfterClear = false;
    const switched = await service.continueTask(
      "用新模型复核 index.html",
      "index.html",
      {
        ...owner, workspace,
        provider: { id: "default-p", async *stream() { yield reply("should use override"); yield done; } },
        resolveExplicitModel: (ov) => (ov.model === "gem/gemini-3" && ov.effort === "low" ? {
          provider: { id: "gem:low", async *stream() { usedFollowupOverride = true; yield reply("新模型已复核"); yield done; } },
          contextWindow: 128_000,
        } : undefined),
        disabled: {},
      },
      { runId: "rev2", inputId: "rev2", retryOf: rev.id },
      { model: "gem/gemini-3", effort: "low" },
    ).finished;
    assert.equal(switched.status, "completed");
    assert.equal(usedFollowupOverride, true);
    assert.deepEqual(switched.contract.modelOverride, { model: "gem/gemini-3", effort: "low" });

    const cleared = await service.continueTask(
      "恢复跟随默认模型",
      "index.html",
      {
        ...owner, workspace,
        provider: { id: "default-p", async *stream() { usedDefaultAfterClear = true; yield reply("默认模型已回复"); yield done; } },
        resolveExplicitModel: () => { throw new Error("不应再走 modelOverride"); },
        disabled: {},
      },
      { runId: "rev3", inputId: "rev3", retryOf: switched.id },
      null,
    ).finished;
    assert.equal(cleared.status, "completed");
    assert.equal(usedDefaultAfterClear, true);
    assert.equal(cleared.contract.modelOverride, undefined);

    // 验证线程级 commandApproval 在启动、续聊、动态更新与清空时的持久化行为
    const ownership = load("packages/subagent/subagent-recovery/src/ownership-claim.ts");
    const withApproval = await service.start(
      { task: "带权限启动", access: "readonly", commandApproval: "auto" },
      { ...owner, workspace, provider: { id: "p", async *stream() { yield reply("ok"); yield done; } }, disabled: {} },
      { runId: "ap1", inputId: "ap1" },
    ).finished;
    assert.equal(withApproval.contract.commandApproval, "auto");
    assert.equal(ownership.getSubagentCommandApproval(owner, withApproval.id), "auto");

    const updated = ownership.setSubagentCommandApproval(owner, withApproval.id, "ask");
    assert.equal(updated.contract.commandApproval, "ask");
    assert.equal(ownership.getSubagentCommandApproval(owner, withApproval.id), "ask");

    const continuedAuto = await service.continueTask(
      "继续并切回 auto",
      undefined,
      { ...owner, workspace, provider: { id: "p", async *stream() { yield reply("ok"); yield done; } }, disabled: {} },
      { runId: "ap2", inputId: "ap2", retryOf: withApproval.id },
      undefined,
      "auto",
    ).finished;
    assert.equal(continuedAuto.contract.commandApproval, "auto");

    const clearedApproval = await service.continueTask(
      "清空覆盖恢复继承",
      undefined,
      { ...owner, workspace, provider: { id: "p", async *stream() { yield reply("ok"); yield done; } }, disabled: {} },
      { runId: "ap3", inputId: "ap3", retryOf: continuedAuto.id },
      undefined,
      null,
    ).finished;
    assert.equal(clearedApproval.contract.commandApproval, undefined);
    assert.equal(ownership.getSubagentCommandApproval(owner, clearedApproval.id), undefined);
  } finally {
    Object.assign(builtins, saved);
  }
});
