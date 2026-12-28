import assert from "node:assert/strict";
import { writeFile as saveFixture } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { load, overrides, store } from "../../../../tests/fixtures/agent-runtime.mjs";

const { SubagentOrchestrator } = load("packages/subagent/src/subagent.ts");
const { openSessionWorkspace } = load("packages/workspace/src/session-workspace.ts");
const { createConversationTrace } = load("packages/conversation-trace/src/recorder.ts");
const { readSessionTrace } = load("packages/conversation-trace/src/projection.ts");
const { readFile: readText, writeFile, editFile } = load("packages/tools/src/files.ts");
const { runCommand } = load("packages/tools/src/run-command.ts");
const sandbox = load("packages/sandbox/src/sandbox.ts");

const done = { type: "done", finishReason: "stop" };
const toolsDone = { type: "done", finishReason: "tool_calls" };
const call = (name, args, id = name) => ({ type: "tool_call", call: { id, name, arguments: JSON.stringify(args) } });
const reply = (content) => ({ type: "text", delta: content });

function useTools(extra) {
  const registry = overrides["packages/tool-runtime/src/index.ts"];
  const saved = { ...registry };
  const byName = new Map(extra.map((t) => [t.spec.name, t]));
  registry.findTool = (name) => byName.get(name) ?? saved.findTool(name);
  registry.toolSpecs = () => [...saved.toolSpecs().filter(({ name }) => !byName.has(name)), ...extra.map(({ spec }) => spec)];
  return () => Object.assign(registry, saved);
}

test("命令或脚本执行失败时触发有界修复提醒，持续失败结算为 partial", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u");
  const owner = { sessionId: session.id, userId: "u" };
  const { workspace } = openSessionWorkspace("u", session.id);
  const realMode = sandbox.sandboxInfo;
  sandbox.sandboxInfo = () => ({ ...realMode(), mode: "docker" });
  let runs = 0;
  const terminal = { ...runCommand, async run() {
    runs++;
    return { content: JSON.stringify({ exitCode: 1, timedOut: false, output: "AssertionError" }) };
  } };
  const restore = useTools([writeFile, editFile, terminal]);
  try {
    let step = 0;
    const reminders = [];
    const provider = { id: "bounded-fail", async *stream({ messages }) {
      const last = messages.at(-1);
      if (last?.role === "user" && last.content.includes("最近一次命令或脚本执行未通过")) reminders.push(last.content);
      step++;
      if (step === 1) {
        yield call("run_command", { command: "npm test" }, "t1");
        yield toolsDone;
      } else {
        yield reply("测试仍失败，环境阻塞无法修复。");
        yield done;
      }
    } };
    const result = await service.start(
      { access: "workspace", name: "测试修复", task: "运行测试并汇报" },
      { ...owner, workspace, provider, disabled: {}, commandApproval: "auto" },
      { runId: "f1", inputId: "f1" },
    ).finished;
    assert.equal(runs, 1);
    assert.equal(reminders.length, 2);
    assert.equal(result.status, "partial");
    assert.equal(result.result.verification[0].exitCode, 1);
  } finally {
    restore();
    sandbox.sandboxInfo = realMode;
  }
});

test("轨迹按 readonly、workspace、followup、revision 区分 subagentKind 与标题", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u");
  const owner = { sessionId: session.id, userId: "u" };
  const { workspace } = openSessionWorkspace("u", session.id);
  await saveFixture(path.join(workspace, "note.txt"), "hello v1\n", "utf8");
  const restore = useTools([readText, editFile]);
  try {
    const provider = { id: "trace-kinds", async *stream({ messages }) {
      const hasTask = messages.some((m) => m.role === "user" && m.content.includes("note.txt"));
      const hasTool = messages.some((m) => m.role === "tool");
      if (hasTask && !hasTool) {
        yield call("read_file", { path: "note.txt" }, "r1");
        yield toolsDone;
      } else {
        yield reply("完成");
        yield done;
      }
    } };
    const mkTrace = (id) => ({ recorder: createConversationTrace({ sessionId: session.id, runId: id, inputId: id, model: "mock", effort: "default" }), step: 1 });
    const ro = await service.start(
      { access: "readonly", task: "读取 note.txt" },
      { ...owner, workspace, provider, disabled: {}, trace: mkTrace("t-ro") },
      { runId: "t-ro", inputId: "t-ro" },
    ).finished;
    const ws = await service.start(
      { access: "workspace", task: "查看 note.txt" },
      { ...owner, workspace, provider, disabled: {}, trace: mkTrace("t-ws") },
      { runId: "t-ws", inputId: "t-ws" },
    ).finished;
    await service.continueTask("补充说明", undefined, { ...owner, workspace, provider, disabled: {}, trace: mkTrace("t-fu") }, { runId: "t-fu", inputId: "t-fu", retryOf: ro.id }).finished;
    await service.continueTask("微调", "note.txt", { ...owner, workspace, provider, disabled: {}, trace: mkTrace("t-rv") }, { runId: "t-rv", inputId: "t-rv", retryOf: ws.id }).finished;

    const trace = readSessionTrace(session.id, "u", true);
    const kinds = new Set(trace.rows.filter((r) => r.subagentKind).map((r) => r.subagentKind));
    assert.ok(kinds.has("readonly"));
    assert.ok(kinds.has("workspace"));
    assert.ok(kinds.has("followup"));
    assert.ok(kinds.has("revision"));
  } finally {
    restore();
  }
});
