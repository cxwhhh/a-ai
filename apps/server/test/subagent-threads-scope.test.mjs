import assert from "node:assert/strict";
import { test } from "node:test";
import { load, overrides, store } from "../../../tests/fixtures/agent-runtime.mjs";

const { createProject } = load("packages/application/projects/src/projects.ts");
const { getSettings } = load("packages/application/settings/src/settings.ts");

function makeRuntime() {
  const { agentSessions } = load("packages/session/src/agent-session.ts");
  let capturedCtx;
  const subagents = {
    pendingApproval: () => undefined,
    start(_input, ctx) {
      capturedCtx = ctx;
      const record = {
        id: "thread-1",
        role: "workspace",
        contract: { task: "开发页面", name: "页面线程", access: "workspace" },
        status: "running",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      return { record, finished: Promise.resolve(record) };
    },
    cancel: () => true,
    reconcileWriteReview: () => undefined,
  };
  return {
    runtime: {
      agentSessions,
      subagents,
      models: () => ({ id: "mock", async *stream() { yield { type: "done" }; } }),
    },
    getCapturedCtx: () => capturedCtx,
  };
}

test("独立线程接口仅限项目内调用：普通对话 GET threads 为空且 POST/PATCH/DELETE 返回 403", async () => {
  overrides["packages/application/users/src/auth.ts"] = {
    currentUser: async () => ({ id: "u" }),
    unauthorized: () => new Response(null, { status: 401 }),
    notFound: () => new Response(null, { status: 404 }),
  };
  overrides["packages/application/settings/src/settings.ts"] = {
    getSettings: () => ({ ...load("packages/protocol/src/lib/settings.ts").DEFAULT_SETTINGS }),
  };
  overrides["packages/sandbox/src/sandbox.ts"] = {
    ...overrides["packages/sandbox/src/sandbox.ts"],
    unavailableTools: async () => ({}),
  };
  void getSettings;
  const route = load("apps/server/src/routes/api/sessions/[id]/agent/subagents/route.ts");

  const normal = store.createSession("u", "普通对话");
  const project = createProject("u", { name: "测试项目", description: "", memory: "global", share: false });
  const projSession = store.createSession("u", "项目主对话", project.id);

  const { runtime, getCapturedCtx } = makeRuntime();

  // 普通对话：GET ?threads=1 返回空列表
  const normalList = await route.GET(
    new Request(`http://localhost/api/sessions/${normal.id}/agent/subagents?threads=1`),
    { params: Promise.resolve({ id: normal.id }), runtime },
  );
  assert.equal(normalList.status, 200);
  assert.deepEqual(await normalList.json(), { tasks: [] });

  // 普通对话：POST 创建线程返回 403
  const normalPost = await route.POST(
    new Request(`http://localhost/api/sessions/${normal.id}/agent/subagents`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ task: "新建独立线程" }),
    }),
    { params: Promise.resolve({ id: normal.id }), runtime },
  );
  assert.equal(normalPost.status, 403);

  // 普通对话：PATCH / DELETE 返回 403
  const normalPatch = await route.PATCH(
    new Request(`http://localhost/api/sessions/${normal.id}/agent/subagents?taskId=t1`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ active: true }),
    }),
    { params: Promise.resolve({ id: normal.id }), runtime },
  );
  assert.equal(normalPatch.status, 403);

  const normalDel = await route.DELETE(
    new Request(`http://localhost/api/sessions/${normal.id}/agent/subagents?taskId=t1`, { method: "DELETE" }),
    { params: Promise.resolve({ id: normal.id }), runtime },
  );
  assert.equal(normalDel.status, 403);

  // 项目内对话：POST 放行并注入 projectWorker: true, depth: 0
  const projPost = await route.POST(
    new Request(`http://localhost/api/sessions/${projSession.id}/agent/subagents`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ task: "新建项目独立线程", access: "workspace" }),
    }),
    { params: Promise.resolve({ id: projSession.id }), runtime },
  );
  assert.equal(projPost.status, 202);
  assert.equal(getCapturedCtx().projectWorker, true);
  assert.equal(getCapturedCtx().depth, 0);
  assert.equal(getCapturedCtx().projectId, project.id);
});
