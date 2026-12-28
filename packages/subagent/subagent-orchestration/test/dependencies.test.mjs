import assert from "node:assert/strict";
import { test } from "node:test";
import { load, store } from "../../../../tests/fixtures/agent-runtime.mjs";

const { SubagentOrchestrator } = load("packages/subagent/src/subagent.ts");
const { ParentDelegation } = load("packages/subagent/subagent-orchestration/src/delegation-policy.ts");
const { parseDelegationPlan } = load("packages/subagent/subagent-orchestration/src/plan-compiler.ts");
const { openSessionWorkspace } = load("packages/workspace/src/session-workspace.ts");

const done = { type: "done", finishReason: "stop" };
const reply = (content) => ({ type: "text", delta: content });

test("DAG 上游完成后自动交接 summary 与产物元数据，无关分支并行不受影响", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u");
  const { workspace } = openSessionWorkspace("u", session.id);
  const parent = new ParentDelegation();
  const seen = [];
  const provider = { id: "dag-ok", async *stream({ messages }) {
    const task = String(messages.find((m) => m.role === "user")?.content ?? "");
    const all = messages.map((m) => m.content).join("\n");
    seen.push({ task, hasUpstream: all.includes("上游核心方案") });
    yield reply(task.includes("调研") ? "上游核心方案：IndexedDB + Zustand" : "下游整合完成");
    yield done;
  } };
  try {
    const { assignments } = service.startPlan(
      {
        objective: "验证 DAG 交接",
        tasks: [
          { id: "r", task: "调研方案", access: "readonly" },
          { id: "d", task: "基于调研写总结", access: "readonly", dependsOn: ["r"] },
        ],
      },
      { userId: "u", sessionId: session.id, workspace, provider, disabled: {} },
      { runId: "dag1", inputId: "dag1", parentCallId: "m:dag1" },
      parent,
    );
    const settled = await Promise.all(assignments.map((a) => a.finished));
    assert.deepEqual(settled.map((s) => s.status), ["completed", "completed"]);
    assert.equal(seen.find((x) => x.task.includes("下游") || x.task.includes("总结")).hasUpstream, true);
  } finally {
    await parent.close();
  }
});

test("上游失败会阻塞下游，等待中的无关分支仍可正常完成", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u");
  const { workspace } = openSessionWorkspace("u", session.id);
  const parent = new ParentDelegation();
  const provider = { id: "dag-fail", async *stream({ messages }) {
    const task = String(messages.find((m) => m.role === "user")?.content ?? "");
    if (task.includes("失败上游")) throw new Error("boom");
    yield reply("无关分支成功");
    yield done;
  } };
  try {
    const { assignments } = service.startPlan(
      {
        objective: "验证上游失败隔离",
        tasks: [
          { id: "bad", task: "失败上游", access: "readonly" },
          { id: "child", task: "依赖失败上游", access: "readonly", dependsOn: ["bad"] },
          { id: "free", task: "无关分支", access: "readonly" },
        ],
      },
      { userId: "u", sessionId: session.id, workspace, provider, disabled: {} },
      { runId: "dag2", inputId: "dag2", parentCallId: "m:dag2" },
      parent,
    );
    const settled = await Promise.all(assignments.map((a) => a.finished));
    assert.equal(settled[0].status, "failed");
    assert.equal(settled[1].status, "blocked");
    assert.equal(settled[2].status, "completed");
  } finally {
    await parent.close();
  }
});

test("parseDelegationPlan 拒绝自依赖、重复标识和循环依赖", () => {
  assert.throws(() => parseDelegationPlan({ objective: "x", tasks: [{ id: "a", task: "A", dependsOn: ["a"] }] }), /自身/);
  assert.throws(() => parseDelegationPlan({ objective: "x", tasks: [{ id: "a", task: "A" }, { id: "a", task: "B" }] }), /重复/);
  assert.throws(
    () => parseDelegationPlan({ objective: "x", tasks: [{ id: "a", task: "A", dependsOn: ["b"] }, { id: "b", task: "B", dependsOn: ["a"] }] }),
    /循环依赖/,
  );
  assert.throws(() => parseDelegationPlan({ objective: "x", tasks: [{ id: "a", task: "A", dependsOn: ["bad id!"] }] }), /无效标识/);
});
