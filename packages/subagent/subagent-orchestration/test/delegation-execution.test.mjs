import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { load, overrides, store } from "../../../../tests/fixtures/agent-runtime.mjs";

const { SubagentOrchestrator, runSubagentTool } = load("packages/subagent/src/subagent.ts");
const { ParentDelegation } = load("packages/subagent/subagent-orchestration/src/delegation-policy.ts");
const { listSubagentThreads } = load("packages/subagent/subagent-recovery/src/ownership-claim.ts");
const { openSessionWorkspace } = load("packages/workspace/src/session-workspace.ts");
const { readFile: readText, writeFile, editFile } = load("packages/tools/src/files.ts");
const { createArtifact } = load("packages/tools/src/create-artifact.ts");
const { webSearch } = load("packages/tools/src/web-search.ts");
const { todoWrite } = load("packages/tools/src/todo.ts");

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

test("workspace 子任务可自由组合联网、todo_write、写文件与 create_artifact 交付真实网页，且不截断长回复", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u");
  const { workspace } = openSessionWorkspace("u", session.id);
  const parent = new ParentDelegation();
  const emitted = [];
  const restore = useTools([readText, writeFile, editFile, webSearch, createArtifact, todoWrite]);
  try {
    let step = 0;
    const longSummary = "完成说明：\n" + Array.from({ length: 80 }, (_, i) => `第 ${i + 1} 项交付核验：页面交互、状态管理与样式布局已独立完成。`).join("");
    const provider = { id: "web-builder", async *stream() {
      step++;
      if (step === 1) {
        yield call("todo_write", { todos: [{ content: "编写待办网页", status: "in_progress" }, { content: "交付预览", status: "pending" }] }, "todo1");
        yield call("write_file", { path: "output/todo.html", content: "<!doctype html><html><body><h1>Todo</h1></body></html>" }, "w1");
        yield call("create_artifact", { title: "待办应用", kind: "html", content: "<!doctype html><html><body><h1>Todo</h1></body></html>" }, "a1");
        yield toolsDone;
      } else {
        yield reply(longSummary);
        yield done;
      }
    } };
    const toolRes = await runSubagentTool(
      {
        id: "call-1",
        name: "delegate_tasks",
        arguments: JSON.stringify({
          objective: "实现待办网页应用",
          tasks: [{ id: "ui", name: "页面设计智能体", task: "设计并实现 output/todo.html", access: "workspace" }],
        }),
      },
      {
        orchestrator: service,
        parent,
        origin: { runId: "r1", inputId: "i1", parentCallId: "m1:call-1" },
        userId: "u",
        sessionId: session.id,
        workspace,
        provider,
        disabled: {},
        emitArtifact: (a) => {
          const saved = { ...a, id: `art-${emitted.length + 1}`, createdAt: Date.now() };
          emitted.push(saved);
          return saved;
        },
      },
    );
    assert.equal(toolRes.isError, false, toolRes.content);
    assert.equal(toolRes.status, "ok");
    const html = await readFile(path.join(workspace, "output/todo.html"), "utf8");
    assert.match(html, /Todo/);
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].kind, "html");
    const jsonBlock = /```json\n([\s\S]*?)\n```/.exec(toolRes.content);
    const payload = JSON.parse(jsonBlock[1]);
    assert.equal(payload.batchStatus, "completed");
    assert.equal(payload.results[0].summary.length, longSummary.length);
    assert.ok(payload.results[0].artifactIds.includes("art-1"));
    assert.ok(payload.results[0].writtenPaths.includes("output/todo.html"));

    // 校验 SubagentThread 暴露分发卡片所需的实时关联字段
    const threads = listSubagentThreads({ userId: "u", sessionId: session.id });
    assert.equal(threads[0].parentCallId, "m1:call-1");
    assert.equal(threads[0].taskKey, "ui");
    assert.ok(threads[0].writtenPaths.includes("output/todo.html"));
    assert.ok(threads[0].artifactIds.includes("art-1"));
  } finally {
    await parent.close();
    restore();
  }
});

test("动态写锁与主循环写占位双向互斥，同批 DAG 允许有序接力写同一文件", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u");
  const owner = { sessionId: session.id, userId: "u" };
  const { workspace } = openSessionWorkspace("u", session.id);
  const parent = new ParentDelegation();
  const restore = useTools([readText, writeFile]);
  try {
    // 主循环正在写 shared.txt 时，子任务动态申请写锁会被拦下
    const releaseParent = service.trackParentWrite(owner, "shared.txt");
    let childWriteResult = "";
    let step = 0;
    const provider = { id: "lock-test", async *stream({ messages }) {
      step++;
      if (step === 1) {
        yield call("write_file", { path: "shared.txt", content: "child" }, "w1");
        yield toolsDone;
      } else {
        childWriteResult = String(messages.at(-1)?.content ?? "");
        yield reply("写入被拒");
        yield done;
      }
    } };
    await service.start(
      { access: "workspace", task: "尝试写 shared.txt" },
      { ...owner, workspace, provider, disabled: {} },
      { runId: "l1", inputId: "l1" },
    ).finished;
    assert.match(childWriteResult, /主对话写入/);
    releaseParent();

    // 同批 DAG：step1 完成后 step2 允许接力写同一文件 output/chain.txt
    const order = [];
    const chainProvider = { id: "chain", async *stream({ messages }) {
      const taskText = String(messages.find((m) => m.role === "user")?.content ?? "");
      const hasTool = messages.some((m) => m.role === "tool");
      if (!hasTool) {
        const tag = taskText.includes("第一步") ? "v1" : "v2";
        order.push(tag);
        yield call("write_file", { path: "output/chain.txt", content: tag }, `w-${tag}`);
        yield toolsDone;
      } else {
        yield reply("ok");
        yield done;
      }
    } };
    const res = await runSubagentTool(
      {
        id: "dag-write",
        name: "delegate_tasks",
        arguments: JSON.stringify({
          objective: "接力写入",
          tasks: [
            { id: "a", task: "第一步写入", access: "workspace", writeScope: ["output/chain.txt"] },
            { id: "b", task: "第二步覆盖", access: "workspace", writeScope: ["output/chain.txt"], dependsOn: ["a"] },
          ],
        }),
      },
      { orchestrator: service, parent, origin: { runId: "c1", inputId: "c1", parentCallId: "m:c1" }, ...owner, workspace, provider: chainProvider, disabled: {} },
    );
    assert.equal(res.isError, false, res.content);
    assert.deepEqual(order, ["v1", "v2"]);
    assert.equal(await readFile(path.join(workspace, "output/chain.txt"), "utf8"), "v2");
  } finally {
    await parent.close();
    restore();
  }
});

test("不再存在静态 4 角色分类器 403，旧 role 兼容映射且并行只读共享查询不互斥", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u");
  const owner = { sessionId: session.id, userId: "u" };
  const { workspace } = openSessionWorkspace("u", session.id);
  const parent = new ParentDelegation();
  const restore = useTools([readText, webSearch, writeFile]);
  let reads = 0;
  const origRun = readText.run;
  readText.run = async () => { reads++; return { content: JSON.stringify({ path: "README.md", content: "hi" }) }; };
  try {
    const provider = { id: "parallel-ro", async *stream({ messages }) {
      if (!messages.some((m) => m.role === "tool")) {
        yield call("read_file", { path: "README.md" }, "r1");
        yield toolsDone;
      } else {
        yield reply("已阅读");
        yield done;
      }
    } };
    const res = await runSubagentTool(
      {
        id: "p1",
        name: "delegate_tasks",
        arguments: JSON.stringify({
          objective: "并行读同一文件",
          tasks: [
            { id: "a", role: "review", task: "审阅 README.md" },
            { id: "b", role: "analysis", task: "分析 README.md" },
          ],
        }),
      },
      { orchestrator: service, parent, origin: { runId: "p1", inputId: "p1", parentCallId: "m:p1" }, ...owner, workspace, provider, disabled: {} },
    );
    assert.equal(res.isError, false, res.content);
    assert.equal(reads, 2);
  } finally {
    readText.run = origRun;
    await parent.close();
    restore();
  }
});
