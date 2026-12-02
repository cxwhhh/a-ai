import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile as saveFile } from "node:fs/promises";
import path from "node:path";
import JSZip from "jszip";
import { data as workspace, load, overrides, runAgent, store } from "../../../tests/fixtures/agent-runtime.mjs";

const { SubagentOrchestrator, runSubagentTool } = load("packages/subagent/src/subagent.ts");
const { ParentDelegation } = load("packages/subagent/subagent-orchestration/src/delegation-policy.ts");
const { listSubagentThreads, setSubagentChatActive } = load("packages/subagent/subagent-recovery/src/ownership-claim.ts");
const { capabilityScope } = load("packages/subagent/subagent-guardrails/src/capability-scope.ts");
const { ROLES } = load("packages/subagent/subagent-contract/src/role-budget.ts");
const { openSessionWorkspace } = load("packages/workspace/src/session-workspace.ts");
const { answerApproval } = load("packages/permissions/src/approvals.ts");
const { readFile: readTextTool, writeFile: writeTextTool, editFile: editTextTool } = load("packages/tools/src/files.ts");
const { archive: archiveTool } = load("packages/tools/src/archive.ts");

function useTools(extra) {
  const registry = overrides["packages/tool-runtime/src/index.ts"];
  const saved = { ...registry };
  const byName = new Map(extra.map((t) => [t.spec.name, t]));
  registry.findTool = (name) => byName.get(name) ?? saved.findTool(name);
  registry.toolSpecs = () => [...saved.toolSpecs().filter(({ name }) => !byName.has(name)), ...extra.map(({ spec }) => spec)];
  return () => Object.assign(registry, saved);
}

useTools([readTextTool, writeTextTool, editTextTool, archiveTool]);

const done = { type: "done", finishReason: "stop" };
const call = (name, args, id = name) => ({ type: "tool_call", call: { id, name, arguments: JSON.stringify(args) } });
const parseJsonFence = (content) => {
  const m = content.match(/```json\n([\s\S]+?)\n```/);
  if (!m) throw new Error(`返回不含 JSON 围栏，实际内容：${content}`);
  return JSON.parse(m[1]);
};

test("三轮暴力测试 1：父轮委派子任务等待审批时，pendingApproval.approvalId 必须是可被 answerApproval 放行的真实审批 ID", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u", undefined, undefined, true);
  const owner = { sessionId: session.id, userId: "u" };
  const scope = openSessionWorkspace("u", session.id);
  await saveFile(path.join(scope.workspace, "real-approve.txt"), "old\n", "utf8");

  store.beginTurn(session, { id: "u-real-app", role: "user", content: "委派修改文件", createdAt: 1 }, undefined, "run-real-app");
  let mainStep = 0;
  let childStep = 0;
  const provider = {
    id: "mock-real-approval-id",
    async *stream({ messages }) {
      if (messages[0].content.startsWith("你是 A.ai 的执行子 Agent")) {
        childStep++;
        if (childStep === 1) {
          yield call("write_file", { path: "real-approve.txt", content: "approved-new\n" }, "c-w-real");
          yield done;
        } else {
          yield {
            type: "text",
            delta: JSON.stringify({
              summary: "已修改完成",
              checks: [{ index: 1, met: true, evidenceIds: ["E1.1"] }],
              facts: [],
              unresolved: [],
            }),
          };
          yield done;
        }
        return;
      }
      mainStep++;
      if (mainStep === 1) {
        yield call("delegate_tasks", {
          objective: "更新文件",
          reason: "测试真实审批 ID",
          synthesis: "汇总",
          assignments: [{
            taskKey: "w",
            name: "审批写入",
            role: "implementation",
            task: "更新 real-approve.txt",
            plan: ["修改文件"],
            acceptance: ["文件已修改"],
            paths: ["real-approve.txt"],
            writePaths: ["real-approve.txt"],
            tools: ["write_file"],
          }],
        }, "c-del-real");
        yield done;
      } else {
        yield { type: "text", delta: "全部完成" };
        yield done;
      }
    },
  };

  let answeredByThreadCard = false;
  let realEventApprovalId = "";
  const tools = overrides["packages/tool-runtime/src/index.ts"];
  for await (const ev of runAgent({
    session,
    provider,
    userId: "u",
    workspace: scope.workspace,
    tools,
    subagents: service,
    commandApproval: "ask",
    execution: { runId: "run-real-app", inputId: "u-real-app" },
    disabledTools: { run_python: "fixture", run_command: "fixture" },
    maxSteps: 4,
  })) {
    if (ev.type === "approval") {
      realEventApprovalId = ev.approvalId;
      // 模拟用户在子线程页面（SubagentConversation）读取 task.pendingApproval 并点击“允许”
      const [activeThread] = listSubagentThreads(owner, undefined, true);
      const pending = activeThread && service.pendingApproval(owner, activeThread.id);
      assert.ok(pending, "应能查到待审批对象");
      answeredByThreadCard = answerApproval(owner.userId, pending.approvalId, "allow");
      // 若子线程卡片的假 ID 失败，用主 SSE 的真实 ID 兜底解锁避免测试卡死 5 分钟
      if (!answeredByThreadCard) answerApproval(owner.userId, realEventApprovalId, "allow");
    }
  }

  assert.equal(answeredByThreadCard, true,
    "BUG: 父轮委派子任务的 pendingApproval.approvalId 是假 ID，用户在子线程里点允许调用 answerApproval 返回 false（HTTP 404）！");
  assert.equal(await readFile(path.join(scope.workspace, "real-approve.txt"), "utf8"), "approved-new\n");
});

test("三轮暴力测试 2：失败任务续聊后用户在界面暂停该线程（T2），recover_subagent_tasks 应识别为已暂停并拒绝自动恢复", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u", undefined, undefined, true);
  const owner = { sessionId: session.id, userId: "u" };
  const origin1 = { runId: "r-p-1", inputId: "i-p-1", parentCallId: "c-p-1" };
  store.beginTurn(session, { id: origin1.inputId, role: "user", content: "调研任务", createdAt: 1 }, undefined, origin1.runId);

  const failProvider = { id: "mock-pause-fork", async *stream() { throw new Error("网络异常"); } };
  const r1 = await runSubagentTool(
    {
      id: origin1.parentCallId,
      name: "research",
      arguments: JSON.stringify({ name: "价格调研", task: "查询价格", acceptance: ["有价格"], factKeys: ["p:1"], tools: [] }),
    },
    { ...owner, session, provider: failProvider, workspace, disabled: {}, orchestrator: service, origin: origin1, parent: new ParentDelegation() },
  );
  const t1Id = parseJsonFence(r1.content).taskId;

  // 用户在线程内发一句续聊产生 T2
  const okProvider = { id: "mock-pause-fork", async *stream() { yield { type: "text", delta: "刚断网了" }; yield done; } };
  const t2 = await service.continueTask("怎么挂了？", undefined,
    { ...owner, session, provider: okProvider, workspace, disabled: {} },
    { runId: "r-p-fup", inputId: "i-p-fup", retryOf: t1Id },
  ).finished;

  // 用户在前端线程列表打开代表节点 T2 并点击“暂停对话”
  const paused = setSubagentChatActive(owner, t2.id, false);
  assert.ok(paused && paused.chatActive === false);

  // 主对话检查可恢复任务：线程已被用户暂停，canRecover 必须为 false！
  const origin2 = { runId: "r-p-2", inputId: "i-p-2", parentCallId: "c-p-2" };
  store.beginTurn(session, { id: origin2.inputId, role: "user", content: "检查恢复", createdAt: 2 }, undefined, origin2.runId);
  const inspect = await runSubagentTool(
    { id: origin2.parentCallId, name: "recover_subagent_tasks", arguments: "{}" },
    {
      ...owner, session, provider: okProvider, workspace, disabled: {}, orchestrator: service,
      origin: origin2, interruptedInputId: origin1.inputId, parent: new ParentDelegation(),
    },
  );
  const entry = parseJsonFence(inspect.content).results[0];
  assert.equal(entry.canRecover, false,
    "BUG: 用户已在子线程（T2）点暂停对话，但 listRecoverableDelegations 只查了 T1.chat_active，仍报告 canRecover=true 并放行自动恢复！");
});

test("三轮暴力测试 3：任务已暂停（chatActive=false）时，独立重试（retryOf / POST retryTaskId）不应绕过暂停直接启动", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u", undefined, undefined, true);
  const owner = { sessionId: session.id, userId: "u" };

  const failProvider = { id: "mock-retry-paused", async *stream() { throw new Error("失败"); } };
  const t1 = await service.start(
    { name: "暂停后重试", role: "research", task: "核对资料", tools: [] },
    { ...owner, session, provider: failProvider, workspace, disabled: {} },
    { runId: "r-rp-1", inputId: "i-rp-1" },
  ).finished;
  assert.equal(t1.status, "failed");

  // 用户显式暂停该子线程
  const paused = setSubagentChatActive(owner, t1.id, false);
  assert.equal(paused.chatActive, false);

  const okProvider = { id: "mock-retry-paused", async *stream() { yield { type: "text", delta: "重跑了" }; yield done; } };
  assert.throws(
    () => service.start({}, { ...owner, session, provider: okProvider, workspace, disabled: {} },
      { runId: "r-rp-2", inputId: "i-rp-2", retryOf: t1.id }),
    /已暂停/,
    "BUG: 对话已暂停（chatActive=false），但独立重试 service.start({ retryOf }) 绕过了暂停校验直接启动了新任务！",
  );
});

test("三轮暴力测试 4：research / review / analysis 只读子 Agent 也不应读取工作区内的 .env 与私钥等敏感文件", async () => {
  const session = store.createSession("u", undefined, undefined, true);
  const scopeDir = openSessionWorkspace("u", session.id);
  await mkdir(path.join(scopeDir.workspace, "keys"), { recursive: true });
  await saveFile(path.join(scopeDir.workspace, ".env"), "DB_PASSWORD=top-secret-password\n", "utf8");
  await saveFile(path.join(scopeDir.workspace, "keys", "id_rsa"), "-----BEGIN OPENSSH PRIVATE KEY-----\n", "utf8");

  for (const role of ["research", "review", "analysis"]) {
    const scope = capabilityScope(
      { role, task: "核对项目目录", paths: ["."], tools: ["read_file"] },
      ROLES[role].tools,
      { workspace: scopeDir.workspace, disabled: {} },
    );
    assert.throws(() => scope.readPath(".env"), /敏感文件/,
      `BUG: ${role} 子 Agent 在 paths=["."] 下可直接读取工作区 .env 敏感文件！`);
    assert.throws(() => scope.readPath("keys/id_rsa"), /敏感文件/,
      `BUG: ${role} 子 Agent 在 paths=["."] 下可直接读取工作区私钥 keys/id_rsa！`);
  }
});

test("三轮暴力测试 5：DAG 上游 A 因外部改盘不可恢复时，recover_subagent_tasks 检查应同步将依赖 A 的下游 B 标为 canRecover=false", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u", undefined, undefined, true);
  const owner = { sessionId: session.id, userId: "u" };
  const scope = openSessionWorkspace("u", session.id);
  const fileA = path.join(scope.workspace, "src", "upstream.ts");
  await mkdir(path.dirname(fileA), { recursive: true });
  await saveFile(fileA, "export const a = 1;\n", "utf8");

  const abort1 = new AbortController();
  let stepA = 0;
  const provider1 = {
    id: "mock-dag-unrec",
    async *stream() {
      stepA++;
      if (stepA === 1) {
        yield call("write_file", { path: "src/upstream.ts", content: "export const a = 2;\n" }, "c-up-w");
        yield done;
      } else {
        abort1.abort();
        yield { type: "text", delta: "上游中断" };
        yield done;
      }
    },
  };
  const origin1 = { runId: "r-du-1", inputId: "i-du-1", parentCallId: "c-du-1" };
  store.beginTurn(session, { id: origin1.inputId, role: "user", content: "先改代码再审阅", createdAt: 1 }, undefined, origin1.runId);
  await runSubagentTool(
    {
      id: origin1.parentCallId,
      name: "delegate_tasks",
      arguments: JSON.stringify({
        objective: "改代码并审阅",
        reason: "上下游分工",
        synthesis: "汇总",
        assignments: [
          {
            taskKey: "up",
            name: "改上游",
            role: "implementation",
            task: "更新 src/upstream.ts",
            plan: ["写文件"],
            acceptance: ["已写入"],
            paths: ["src/upstream.ts"],
            writePaths: ["src/upstream.ts"],
            tools: ["write_file"],
          },
          {
            taskKey: "down",
            name: "审下游",
            role: "review",
            task: "审阅上游改动",
            plan: ["读取并审阅"],
            acceptance: ["已审阅"],
            factKeys: ["review:ok"],
            paths: ["src/upstream.ts"],
            tools: ["read_file"],
            dependsOn: ["up"],
          },
        ],
      }),
    },
    {
      ...owner, session, provider: provider1, workspace: scope.workspace, disabled: {},
      orchestrator: service, origin: origin1, parent: new ParentDelegation(), signal: abort1.signal, confirm: async () => true,
    },
  );

  // 外部手动修改了上游文件 src/upstream.ts
  await saveFile(fileA, "export const a = 999; // user edited\n", "utf8");

  const origin2 = { runId: "r-du-2", inputId: "i-du-2", parentCallId: "c-du-2" };
  store.beginTurn(session, { id: origin2.inputId, role: "user", content: "查恢复状态", createdAt: 2 }, undefined, origin2.runId);
  const inspect = await runSubagentTool(
    { id: origin2.parentCallId, name: "recover_subagent_tasks", arguments: "{}" },
    {
      ...owner, session, provider: provider1, workspace: scope.workspace, disabled: {},
      orchestrator: service, origin: origin2, interruptedInputId: origin1.inputId, parent: new ParentDelegation(),
    },
  );
  const byKey = new Map(parseJsonFence(inspect.content).results.map((r) => [r.taskKey, r]));
  assert.equal(byKey.get("up").canRecover, false);
  assert.equal(byKey.get("down").canRecover, false,
    "BUG: 上游 up 因外部改盘已不可恢复（canRecover=false），但依赖它的下游 down 仍误报 canRecover=true，导致主 Agent 选它恢复必撞 409！");
});

test("三轮暴力测试 6：主对话持有父目录 src 写占位期间，子任务不应获准启动并写入 src/app.ts", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u", undefined, undefined, true);
  const owner = { sessionId: session.id, userId: "u" };
  const scope = openSessionWorkspace("u", session.id);
  await mkdir(path.join(scope.workspace, "src"), { recursive: true });
  await saveFile(path.join(scope.workspace, "src", "app.ts"), "export const x = 1;\n", "utf8");

  // 主对话正在对整个 src 目录执行 move/delete（includeDescendants=true）
  const release = service.trackParentWrite(owner, "src", true);
  try {
    const provider = { id: "mock-dir-lock", async *stream() { yield { type: "text", delta: "ok" }; yield done; } };
    assert.throws(
      () => service.start(
        { name: "写子文件", role: "implementation", task: "改 src/app.ts", paths: ["src/app.ts"], writePaths: ["src/app.ts"], tools: ["write_file"] },
        { ...owner, session, provider, workspace: scope.workspace, disabled: {}, commandApproval: "auto" },
        { runId: "r-dir-lock", inputId: "i-dir-lock" },
      ),
      /正由主对话写入/,
      "BUG: 主对话已锁定整个 src 目录，但 checkWrites 只做精确键匹配，放行了子任务写入 src/app.ts！",
    );
  } finally {
    release();
  }
});

test("三轮暴力测试 7：子任务独占 src/owned.ts 时，主对话解压无冲突目录 uploads/pack.zip（省略 to）不应被误拦", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u", undefined, undefined, true);
  const owner = { sessionId: session.id, userId: "u" };
  const scope = openSessionWorkspace("u", session.id);
  await mkdir(path.join(scope.workspace, "src"), { recursive: true });
  await mkdir(path.join(scope.workspace, "uploads"), { recursive: true });
  await saveFile(path.join(scope.workspace, "src", "owned.ts"), "export const x = 1;\n", "utf8");

  const zip = new JSZip();
  zip.file("hello.txt", "from zip\n");
  await saveFile(path.join(scope.workspace, "uploads", "pack.zip"), await zip.generateAsync({ type: "nodebuffer" }));

  let releaseSub;
  const hold = new Promise((r) => { releaseSub = r; });
  const sub = service.start(
    { name: "独占 src", role: "implementation", task: "改 src/owned.ts", paths: ["src/owned.ts"], writePaths: ["src/owned.ts"], tools: ["write_file"] },
    { ...owner, session, provider: { id: "mock-hold", async *stream() { await hold; yield { type: "text", delta: "ok" }; yield done; } },
      workspace: scope.workspace, disabled: {}, commandApproval: "auto" },
    { runId: "r-zip-hold", inputId: "i-zip-hold" },
  );

  try {
    store.beginTurn(session, { id: "u-unzip", role: "user", content: "解压 uploads/pack.zip", createdAt: 1 }, undefined, "run-unzip");
    let step = 0;
    const mainProvider = {
      id: "mock-unzip",
      async *stream() {
        step++;
        if (step === 1) {
          yield call("archive", { action: "unzip", path: "uploads/pack.zip" }, "c-unzip");
          yield done;
        } else {
          yield { type: "text", delta: "解压完成" };
          yield done;
        }
      },
    };
    for await (const _ev of runAgent({
      session, provider: mainProvider, userId: "u", workspace: scope.workspace,
      tools: overrides["packages/tool-runtime/src/index.ts"], subagents: service,
      execution: { runId: "run-unzip", inputId: "u-unzip" },
      disabledTools: { run_python: "fixture", run_command: "fixture" }, maxSteps: 3,
    })) { /* consume */ }

    const reply = session.messages.find((m) => m.toolCallId === "c-unzip");
    assert.equal(reply?.isError, undefined,
      `BUG: 解压 uploads/pack.zip（实际目标 uploads/pack）与 src/owned.ts 毫无交集，却因 run.ts 退回锁整个 "." 而被误拦！回执：${reply?.content}`);
    assert.equal(await readFile(path.join(scope.workspace, "uploads", "pack", "hello.txt"), "utf8"), "from zip\n");
  } finally {
    releaseSub();
    await sub.finished;
  }
});

test("三轮暴力测试 8：线程分叉产生新代表尝试 T3 后，旧标签页持有的过期分叉节点 T2 不应能通过 setSubagentChatActive 篡改状态", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u", undefined, undefined, true);
  const owner = { sessionId: session.id, userId: "u" };
  const origin1 = { runId: "r-st-1", inputId: "i-st-1", parentCallId: "c-st-1" };
  store.beginTurn(session, { id: origin1.inputId, role: "user", content: "调研", createdAt: 1 }, undefined, origin1.runId);

  const failProvider = { id: "mock-stale-branch", async *stream() { throw new Error("失败"); } };
  const r1 = await runSubagentTool(
    {
      id: origin1.parentCallId,
      name: "research",
      arguments: JSON.stringify({ name: "分叉线程", task: "查数据", acceptance: ["有数据"], factKeys: ["d:1"], tools: [] }),
    },
    { ...owner, session, provider: failProvider, workspace, disabled: {}, orchestrator: service, origin: origin1, parent: new ParentDelegation() },
  );
  const t1Id = parseJsonFence(r1.content).taskId;

  const okProvider = { id: "mock-stale-branch", async *stream() { yield { type: "text", delta: "ok" }; yield done; } };
  // 先续聊产生 T2
  const t2 = await service.continueTask("问一下", undefined,
    { ...owner, session, provider: okProvider, workspace, disabled: {} },
    { runId: "r-st-fup", inputId: "i-st-fup", retryOf: t1Id },
  ).finished;

  // 确保时间戳递增，再恢复 T1 产生最新代表尝试 T3
  await new Promise((r) => setTimeout(r, 10));
  const origin2 = { runId: "r-st-2", inputId: "i-st-2", parentCallId: "c-st-2" };
  store.beginTurn(session, { id: origin2.inputId, role: "user", content: "恢复", createdAt: 2 }, undefined, origin2.runId);
  await runSubagentTool(
    { id: origin2.parentCallId, name: "recover_subagent_tasks", arguments: JSON.stringify({ taskIds: [t1Id] }) },
    {
      ...owner, session, provider: okProvider, workspace, disabled: {}, orchestrator: service,
      origin: origin2, interruptedInputId: origin1.inputId, parent: new ParentDelegation(),
    },
  );

  const [head] = listSubagentThreads(owner);
  assert.notEqual(head.id, t2.id, "最新代表尝试应为 T3 而非旧续聊 T2");
  // 旧标签页仍拿着 T2.id 尝试暂停，应被拒绝（返回 undefined -> API 409）
  const staleResult = setSubagentChatActive(owner, t2.id, false);
  assert.equal(staleResult, undefined,
    "BUG: 线程已演进到新代表尝试 T3，但 setSubagentChatActive 仍允许对过期分叉节点 T2 修改 chat_active！");
});
