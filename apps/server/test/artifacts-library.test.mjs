import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { load, overrides, store } from "../../../tests/fixtures/agent-runtime.mjs";

const { createProject } = load("packages/application/projects/src/projects.ts");
const { openSessionWorkspace } = load("packages/workspace/src/session-workspace.ts");
const { registerTask, settleTask } = load("packages/subagent/subagent-recovery/src/ownership-claim.ts");
const { emptyProgress } = load("packages/subagent/subagent-contract/src/progress-blockers.ts");

function setupAuth() {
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
}

function writeWsFile(userId, sessionId, rel, content) {
  const { workspace } = openSessionWorkspace(userId, sessionId);
  const full = path.join(workspace, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
  return workspace;
}

test("GET /api/artifacts 汇总常规对话、Subagent outputFiles、项目 delegate_tasks 与右侧线程 writtenPaths 且去重", async () => {
  setupAuth();
  const artifactsRoute = load("apps/server/src/routes/api/artifacts/route.ts");

  const now = Date.now();
  const project = createProject("u", { name: "产出物聚合项目", description: "", memory: "global", share: false });

  // 1. 常规对话：直接 download_file + archive(zip) + Subagent outputFiles
  const normal = store.createSession("u", "常规产出测试");
  writeWsFile("u", normal.id, "downloads/data.csv", "a,b\n1,2");
  writeWsFile("u", normal.id, "bundle.zip", "zipdata");
  writeWsFile("u", normal.id, "sub/report.md", "# sub report");
  store.addMessage(normal, { id: "nu1", role: "user", content: "生成多个文件", createdAt: now });
  store.addMessage(normal, {
    id: "na1",
    role: "assistant",
    content: "",
    createdAt: now + 1,
    toolCalls: [
      { id: "c-dl", name: "download_file", arguments: JSON.stringify({ url: "https://example.com/data.csv", path: "downloads/data.csv" }) },
      { id: "c-zip", name: "archive", arguments: JSON.stringify({ action: "zip", path: "downloads" }) },
    ],
  });
  store.addMessage(normal, {
    id: "nt1",
    role: "tool",
    toolCallId: "c-dl",
    status: "ok",
    content: JSON.stringify({ path: "downloads/data.csv" }),
    createdAt: now + 2,
  });
  store.addMessage(normal, {
    id: "nt2",
    role: "tool",
    toolCallId: "c-zip",
    status: "ok",
    content: JSON.stringify({ path: "bundle.zip" }),
    createdAt: now + 3,
  });
  // 普通对话 Subagent 返回的 outputFiles（无 write_file 工具名，仅 tool.outputFiles）
  const normalSubOnly = store.createSession("u", "普通Subagent纯outputFiles");
  writeWsFile("u", normalSubOnly.id, "sub/only.md", "# only sub");
  store.addMessage(normalSubOnly, { id: "nsu1", role: "user", content: "委派写入", createdAt: now });
  store.addMessage(normalSubOnly, {
    id: "nsa1",
    role: "assistant",
    content: "",
    createdAt: now + 1,
    toolCalls: [{ id: "c-del", name: "delegate_tasks", arguments: JSON.stringify({ tasks: [{ task: "写文件" }] }) }],
  });
  store.addMessage(normalSubOnly, {
    id: "nst1",
    role: "tool",
    toolCallId: "c-del",
    status: "ok",
    outputFiles: ["./sub/only.md"],
    content: "ok",
    createdAt: now + 2,
  });

  // 2. 项目对话：右侧手动新建线程仅写 subagent_tasks.writtenPaths，且主对话无对应 toolCalls
  const projSession = store.createSession("u", "项目独立线程产出", project.id);
  writeWsFile("u", projSession.id, "src/page.html", "<h1>page</h1>");
  writeWsFile("u", projSession.id, "output/backed.md", "# backed");
  const backedArt = {
    id: "art-backed-1",
    title: "已落盘说明",
    kind: "markdown",
    content: "# backed",
    file: "output/backed.md",
    createdAt: now + 5,
  };
  store.appendSessionArtifact("u", projSession.id, backedArt);

  const { record } = registerTask(
    { userId: "u", sessionId: projSession.id },
    { runId: "r-man", inputId: "i-man" },
    { task: "写页面", access: "workspace" },
    "workspace",
    { steps: 4, tokens: 10_000, timeoutMs: 60_000, firstTokenTimeoutMs: 10_000, idleTimeoutMs: 10_000, toolCalls: 8 },
    "manual-thread-file-key",
    "manual-fp",
  );
  settleTask(
    { userId: "u", sessionId: projSession.id },
    record.id,
    {
      status: "completed",
      summary: "写完页面",
      evidence: [],
      unresolved: [],
      progress: emptyProgress(),
      writtenPaths: ["src/page.html", "output/backed.md"],
    },
    [],
    { writtenPaths: ["src/page.html", "output/backed.md"] },
  );

  // 拉取全量产出物列表
  const res = await artifactsRoute.GET(new Request("http://localhost/api/artifacts"));
  assert.equal(res.status, 200);
  const items = await res.json();
  const ids = items.map((i) => i.id);

  assert.ok(ids.includes(`f:${normal.id}:downloads/data.csv`), "download_file should appear in library");
  assert.ok(ids.includes(`f:${normal.id}:bundle.zip`), "archive(zip) should appear in library");
  assert.ok(ids.includes(`f:${normalSubOnly.id}:sub/only.md`), "Subagent outputFiles should appear in library");
  assert.ok(ids.includes(`f:${projSession.id}:src/page.html`), "project thread writtenPaths should appear in library");
  assert.ok(ids.includes("art-backed-1"), "backed artifact should appear in library");
  // backingFile 不应同时再以 f:... 重复出现
  assert.ok(!ids.includes(`f:${projSession.id}:output/backed.md`), "artifact backingFile must not duplicate as file entry");

  // 按项目过滤
  const projRes = await artifactsRoute.GET(new Request(`http://localhost/api/artifacts?projectId=${project.id}`));
  const projItems = await projRes.json();
  const projIds = projItems.map((i) => i.id);
  assert.deepEqual(projIds.sort(), ["art-backed-1", `f:${projSession.id}:src/page.html`].sort());
});

test("appendSessionArtifact 在并发推进 history_revision 后不触发 HistoryConflict，且 multiAgent=false 可正确持久化", () => {
  const session = store.createSession("u", "并发修订与开关");
  // 旧快照 revision=0
  assert.equal(session.revision, 0);
  // 模拟主对话并发推进一次 history_revision
  store.addMessage(store.getSession(session.id, "u"), { id: "m-concurrent", role: "user", content: "并发消息", createdAt: Date.now() });
  assert.equal(store.getSession(session.id, "u").revision, 1);

  // appendSessionArtifact 不依赖旧内存快照，应成功写入并推进版本
  store.appendSessionArtifact("u", session.id, {
    id: "art-concurrent-1",
    title: "并发产物",
    kind: "markdown",
    content: "# concurrent",
    createdAt: Date.now(),
  });
  const after = store.getSession(session.id, "u");
  assert.equal(after.revision, 2);
  assert.ok(after.artifacts.some((a) => a.id === "art-concurrent-1"));

  // multiAgent: false 必须精确读回 false（而不是 undefined）
  assert.equal(after.multiAgent, true);
  assert.equal(store.setMultiAgent(session.id, "u", false), true);
  assert.equal(store.getSession(session.id, "u").multiAgent, false);
  const meta = store.listSessions("u").find((s) => s.id === session.id);
  assert.equal(meta?.multiAgent, false);
});
