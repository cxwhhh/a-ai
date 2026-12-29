import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { data, load, overrides, runAgent, store } from "../../../tests/fixtures/agent-runtime.mjs";

const { PROJECT_ORCHESTRATOR_PROMPT, SYSTEM_PROMPT } = load("packages/system-prompt/src/prompt.ts");
const { readFile, writeFile, editFile } = load("packages/tools/src/files.ts");
const { runCommand } = load("packages/tools/src/run-command.ts");
const { runPython } = load("packages/tools/src/run-python.ts");
const { createArtifact } = load("packages/tools/src/create-artifact.ts");
const { askUser } = load("packages/tools/src/ask-user.ts");
const { listFiles } = load("packages/tools/src/files.ts");

function makeRegistry() {
  const all = [readFile, listFiles, writeFile, editFile, runCommand, runPython, createArtifact, askUser];
  return {
    deferredCatalog: () => "## 按需加载的工具\n- write_document：生成文档",
    findTool: (name) => all.find((t) => t.spec.name === name),
    toolSpecs: () => all.map((t) => t.spec),
    toolsFor: () => all.map((t) => t.spec),
  };
}

test("projectOrchestrator 模式收紧主控台工具面、使用专用提示词并跳过无条件 selfCheck", async () => {
  const workspace = mkdtempSync(path.join(data, "proj-orch-"));
  const session = store.createSession("u", "项目测试");
  store.addMessage(session, { id: "u1", role: "user", content: "开发一个登录页", createdAt: Date.now() });

  const requests = [];
  const replies = [
    [{ type: "text", delta: "【规划】先拆分任务" }, { type: "done" }],
    [{ type: "text", delta: "已完成汇总交付" }, { type: "done" }],
  ];
  const provider = {
    id: "mock",
    async *stream(req) {
      requests.push(req);
      for (const chunk of replies[requests.length - 1] ?? [{ type: "done" }]) yield chunk;
    },
  };

  for await (const _ev of runAgent({
    provider,
    tools: makeRegistry(),
    session,
    workspace,
    userId: "u",
    projectOrchestrator: true,
    maxSteps: 6,
    maxFixRounds: 0,
  })) {
    /* consume */
  }

  // 主控台提示词独立于单兵 SYSTEM_PROMPT，且不包含无关的延迟写工具目录
  const system = requests[0].messages[0].content;
  assert.ok(system.includes(PROJECT_ORCHESTRATOR_PROMPT.slice(0, 20)));
  assert.ok(!system.includes(SYSTEM_PROMPT.slice(0, 20)));
  assert.ok(!system.includes("write_document：生成文档"));

  // 工具面仅保留轻量只读与协作调度工具，绝不挂载写文件/改代码/执行命令/产出工具
  const names = requests[0].tools.map((t) => t.name);
  for (const allowed of ["read_file", "list_files", "ask_user", "delegate_tasks", "manage_agents"]) {
    assert.ok(names.includes(allowed), `projectOrchestrator should keep ${allowed}`);
  }
  for (const blocked of ["write_file", "edit_file", "run_command", "run_python", "create_artifact"]) {
    assert.ok(!names.includes(blocked), `projectOrchestrator must not expose ${blocked}`);
  }

  // 无条件 selfCheck 被跳过（规划续跑后直接交付，只有 2 次请求）
  assert.equal(requests.length, 2);
});

test("非项目模式保持原有 SYSTEM_PROMPT、全工具面及 selfCheck 行为不变", async () => {
  const workspace = mkdtempSync(path.join(data, "normal-chat-"));
  const session = store.createSession("u", "普通对话");
  store.addMessage(session, { id: "u2", role: "user", content: "读取文件后总结", createdAt: Date.now() });

  const requests = [];
  const replies = [
    [{ type: "text", delta: "【规划】先读文件再回答" }, { type: "done" }],
    [{ type: "tool_call", call: { id: "r1", name: "read_file", arguments: JSON.stringify({ path: "a.txt", purpose: "读取" }) } }, { type: "done" }],
    [{ type: "text", delta: "草稿回答" }, { type: "done" }],
    [{ type: "text", delta: "自检后最终回答" }, { type: "done" }],
  ];
  const provider = {
    id: "mock",
    async *stream(req) {
      requests.push(req);
      for (const chunk of replies[requests.length - 1] ?? [{ type: "done" }]) yield chunk;
    },
  };

  for await (const _ev of runAgent({
    provider,
    tools: makeRegistry(),
    session,
    workspace,
    userId: "u",
    projectOrchestrator: false,
    maxSteps: 6,
    maxFixRounds: 0,
  })) {
    /* consume */
  }

  assert.ok(requests[0].messages[0].content.includes(SYSTEM_PROMPT.slice(0, 20)));
  assert.ok(requests[0].messages[0].content.includes("write_document：生成文档"));
  const names = requests[0].tools.map((t) => t.name);
  assert.ok(names.includes("write_file"));
  assert.ok(names.includes("run_command"));
  assert.equal(requests.length, 4);
});

test("projectOrchestrator 向 delegate_tasks 透传 projectWorker/depth=0/inputId 并完整回传多个 artifactIds", async () => {
  const workspace = mkdtempSync(path.join(data, "proj-orch-multi-"));
  const session = store.createSession("u", "项目多产物");
  store.addMessage(session, { id: "u3", role: "user", content: "生成页面和说明", createdAt: Date.now() });

  let capturedCtx;
  const subagents = {
    startPlan(_input, ctx) {
      capturedCtx = ctx;
      const a1 = ctx.emitArtifact({ title: "页面A", kind: "html", content: "<h1>A</h1>" });
      const a2 = ctx.emitArtifact({ title: "文档B", kind: "markdown", content: "# B" });
      const record = {
        id: "task-1",
        role: "workspace",
        contract: { task: "实现页面与文档", name: "整合线程", access: "workspace" },
        status: "completed",
        result: {
          status: "completed",
          summary: "已完成两个产物",
          evidence: [],
          unresolved: [],
          artifactIds: [a1.id, a2.id],
          progress: { steps: 1, toolCalls: 0, inputTokens: 0, outputTokens: 0, estimated: false, blockers: [] },
        },
      };
      return { plan: { objective: "生成页面和说明" }, assignments: [{ record, finished: Promise.resolve(record) }] };
    },
    activeWriteOwner: () => undefined,
  };

  let step = 0;
  const provider = {
    id: "mock",
    async *stream() {
      step++;
      if (step === 1) {
        yield { type: "text", delta: "我将任务派给整合线程负责页面和文档。" };
        yield {
          type: "tool_call",
          call: {
            id: "del1",
            name: "delegate_tasks",
            arguments: JSON.stringify({ purpose: "派发整合线程", objective: "生成页面和说明", tasks: [{ id: "w1", name: "整合线程", task: "实现页面与文档" }] }),
          },
        };
      } else {
        yield { type: "text", delta: "交付完成。" };
      }
      yield { type: "done" };
    },
  };

  const toolMessages = [];
  for await (const ev of runAgent({
    provider,
    tools: makeRegistry(),
    session,
    workspace,
    userId: "u",
    subagents,
    execution: { runId: "r3", inputId: "u3" },
    projectOrchestrator: true,
    maxSteps: 6,
    maxFixRounds: 0,
  })) {
    if (ev.type === "message" && ev.message.role === "tool") toolMessages.push(ev.message);
  }

  assert.equal(capturedCtx.projectWorker, true);
  assert.equal(capturedCtx.depth, 0);
  assert.equal(capturedCtx.inputId, "u3");
  assert.equal(toolMessages.length, 1);
  assert.equal(toolMessages[0].artifactIds.length, 2);
  assert.equal(toolMessages[0].artifactId, toolMessages[0].artifactIds[0]);
});

test("projectOrchestrator 中省略 access 的 delegate_tasks 在中断停止时标为 unknown（非 cancelled）", async () => {
  const workspace = mkdtempSync(path.join(data, "proj-orch-abort-"));
  const session = store.createSession("u", "项目中断");
  store.addMessage(session, { id: "u4", role: "user", content: "开发模块", createdAt: Date.now() });

  const abort = new AbortController();
  const subagents = {
    startPlan(_input, _ctx) {
      abort.abort();
      const record = {
        id: "task-abort",
        role: "workspace",
        contract: { task: "写模块", name: "模块线程", access: "workspace" },
        status: "cancelled",
        result: {
          status: "cancelled",
          summary: "已停止",
          evidence: [],
          unresolved: [],
          progress: { steps: 1, toolCalls: 0, inputTokens: 0, outputTokens: 0, estimated: false, blockers: [] },
        },
      };
      return { plan: { objective: "开发模块" }, assignments: [{ record, finished: Promise.resolve(record) }] };
    },
    activeWriteOwner: () => undefined,
  };

  const provider = {
    id: "mock",
    async *stream() {
      yield {
        type: "tool_call",
        call: {
          id: "del-abort",
          name: "delegate_tasks",
          arguments: JSON.stringify({ purpose: "派发", objective: "开发模块", tasks: [{ id: "m1", name: "模块线程", task: "写模块" }] }),
        },
      };
      yield { type: "done" };
    },
  };

  const toolMessages = [];
  for await (const ev of runAgent({
    provider,
    tools: makeRegistry(),
    session,
    workspace,
    userId: "u",
    signal: abort.signal,
    subagents,
    execution: { runId: "r4", inputId: "u4" },
    projectOrchestrator: true,
    maxSteps: 4,
    maxFixRounds: 0,
  })) {
    if (ev.type === "message" && ev.message.role === "tool") toolMessages.push(ev.message);
  }

  assert.equal(toolMessages.length, 1);
  assert.equal(toolMessages[0].status, "unknown");
  assert.match(toolMessages[0].content, /可能已经改了文件/);
});

test("异步 delegate_tasks 经 manage_agents(wait) 回填 artifactIds 并在收尾前推流 artifact，且 truncateFrom 清理多产物", async () => {
  const workspace = mkdtempSync(path.join(data, "proj-orch-async-"));
  const session = store.createSession("u", "异步产物");
  store.addMessage(session, { id: "u5", role: "user", content: "异步做页面", createdAt: Date.now() });

  const { WorkflowEngine } = load("packages/subagent/subagent-orchestration/src/workflow-engine.ts");
  const engine = new WorkflowEngine();
  let childTurn = 0;
  let parentTurn = 0;

  const provider = {
    id: "mock",
    async *stream(req) {
      const system = req.messages[0]?.content ?? "";
      // 子线程调用 create_artifact，随后结束
      if (!system.includes(PROJECT_ORCHESTRATOR_PROMPT.slice(0, 20))) {
        childTurn++;
        if (childTurn === 1) {
          yield { type: "tool_call", call: { id: "ca1", name: "create_artifact", arguments: JSON.stringify({ title: "异步网页", kind: "html", content: "<html><body>hi</body></html>" }) } };
          yield { type: "tool_call", call: { id: "ca2", name: "create_artifact", arguments: JSON.stringify({ title: "异步文档", kind: "markdown", content: "# hi" }) } };
        } else {
          yield { type: "text", delta: "子线程已完成两个产物。" };
        }
        yield { type: "done" };
        return;
      }
      parentTurn++;
      if (parentTurn === 1) {
        yield {
          type: "tool_call",
          call: {
            id: "del-async",
            name: "delegate_tasks",
            arguments: JSON.stringify({
              purpose: "异步派发",
              objective: "异步做页面",
              dispatch: "async",
              tasks: [{ id: "w-async", name: "异步线程", task: "制作网页和文档" }],
            }),
          },
        };
      } else if (parentTurn === 2) {
        yield {
          type: "tool_call",
          call: { id: "wait-async", name: "manage_agents", arguments: JSON.stringify({ action: "wait", taskIds: ["w-async"] }) },
        };
      } else {
        yield { type: "text", delta: "已收口异步产物。" };
      }
      yield { type: "done" };
    },
  };

  const toolRuntimeKey = "packages/tool-runtime/src/index.ts";
  const toolRuntime = overrides[toolRuntimeKey];
  const savedFind = toolRuntime.findTool;
  const savedSpecs = toolRuntime.toolSpecs;
  const savedToolsFor = toolRuntime.toolsFor;
  toolRuntime.findTool = (name) => name === "create_artifact" ? createArtifact : savedFind(name);
  toolRuntime.toolSpecs = () => [...savedSpecs(), createArtifact.spec];
  toolRuntime.toolsFor = () => [...savedToolsFor(), createArtifact.spec];

  const events = [];
  try {
    for await (const ev of runAgent({
      provider,
      tools: makeRegistry(),
      session,
      workspace,
      userId: "u",
      subagents: engine,
      execution: { runId: "r5", inputId: "u5" },
      projectOrchestrator: true,
      maxSteps: 6,
      maxFixRounds: 0,
    })) {
      events.push(ev);
    }
  } finally {
    toolRuntime.findTool = savedFind;
    toolRuntime.toolSpecs = savedSpecs;
    toolRuntime.toolsFor = savedToolsFor;
    await engine.close();
  }

  const waitMsg = events.find((e) => e.type === "message" && e.message.toolCallId === "wait-async")?.message;
  assert.ok(waitMsg, "should receive manage_agents wait message");
  assert.equal(waitMsg.artifactIds?.length, 2, "manage_agents wait should carry both artifactIds");
  const pushedArtifacts = events.filter((e) => e.type === "artifact").map((e) => e.artifact.id);
  for (const aid of waitMsg.artifactIds) {
    assert.ok(pushedArtifacts.includes(aid), `artifact ${aid} should be streamed`);
  }

  // 验证 truncateFrom 清理多产物 artifactIds（即使没有 sourceToolCallId 也能通过 tool.artifactIds 关联）
  const s2 = store.createSession("u", "截断多产物");
  store.addMessage(s2, { id: "tu1", role: "user", content: "生成两个产物", createdAt: 1 });
  store.addArtifact(s2, { id: "ta1", title: "A1", kind: "markdown", content: "1", createdAt: 2 });
  store.addArtifact(s2, { id: "ta2", title: "A2", kind: "markdown", content: "2", createdAt: 3 });
  store.addMessage(s2, { id: "tt1", role: "tool", toolCallId: "tc1", status: "ok", content: "ok", artifactId: "ta1", artifactIds: ["ta1", "ta2"], createdAt: 4 });
  assert.equal(store.truncateFrom(s2, "tu1", "edit"), true);
  assert.deepEqual(store.getSession(s2.id, "u").artifacts, []);
});
