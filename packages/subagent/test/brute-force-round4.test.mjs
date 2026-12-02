import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile as saveFile } from "node:fs/promises";
import path from "node:path";
import { load, overrides, store } from "../../../tests/fixtures/agent-runtime.mjs";

const { SubagentOrchestrator, runSubagentTool } = load("packages/subagent/src/subagent.ts");
const { ParentDelegation } = load("packages/subagent/subagent-orchestration/src/delegation-policy.ts");
const { WriteLockCoordinator } = load("packages/subagent/subagent-orchestration/src/write-lock.ts");
const {
  checkpointTask,
  getInterruptedWrites,
  getSubagentTask,
  listSubagentThreads,
  registerTask,
  setSubagentChatActive,
  settleTask,
} = load("packages/subagent/subagent-recovery/src/ownership-claim.ts");
const { verifyTaskWrites } = load("packages/subagent/subagent-recovery/src/write-verification.ts");
const { capabilityScope, resolveRevisionFile } = load("packages/subagent/subagent-guardrails/src/capability-scope.ts");
const { budgetLimits, ROLES } = load("packages/subagent/subagent-contract/src/role-budget.ts");
const { emptyProgress } = load("packages/subagent/subagent-contract/src/progress-blockers.ts");
const { db } = load("packages/storage/src/db.ts");
const { openSessionWorkspace } = load("packages/workspace/src/session-workspace.ts");
const { readFileHash } = load("packages/workspace/src/file-fingerprint.ts");
const { readFile: readTextTool, writeFile: writeTextTool, editFile: editTextTool } = load("packages/tools/src/files.ts");

function useTools(extra) {
  const registry = overrides["packages/tool-runtime/src/index.ts"];
  const saved = { ...registry };
  const byName = new Map(extra.map((t) => [t.spec.name, t]));
  registry.findTool = (name) => byName.get(name) ?? saved.findTool(name);
  registry.toolSpecs = () => [...saved.toolSpecs().filter(({ name }) => !byName.has(name)), ...extra.map(({ spec }) => spec)];
  return () => Object.assign(registry, saved);
}

useTools([readTextTool, writeTextTool, editTextTool]);

const done = { type: "done", finishReason: "stop" };
const call = (name, args, id = name) => ({ type: "tool_call", call: { id, name, arguments: JSON.stringify(args) } });
const parseJsonFence = (content) => {
  const m = content.match(/```json\n([\s\S]+?)\n```/);
  if (!m) throw new Error(`返回不含 JSON 围栏，实际内容：${content}`);
  return JSON.parse(m[1]);
};

test("四轮暴力测试 1：父子尝试落在同一毫秒且随机 UUID 满足父 > 子时，listSubagentThreads 与 threadHead 不应倒挂选回旧父节点", () => {
  const session = store.createSession("u", undefined, undefined, true);
  const owner = { sessionId: session.id, userId: "u" };
  const limits = budgetLimits("research", {}, 32_000);
  const now = Date.now();
  const baseContract = JSON.stringify({ task: "同毫秒线程测试" });
  const baseLimits = JSON.stringify(limits);
  const baseSnapshot = JSON.stringify({ progress: emptyProgress(), evidence: [] });
  const parentId = "ffffffff-0000-4000-8000-000000000001";
  const childId = "00000000-0000-4000-8000-000000000002";

  // 模拟同一毫秒内 T1（失败）立刻派生出 T2（已完成），且随机 UUID 恰好满足 parentId > childId
  db().prepare(`INSERT INTO subagent_tasks (
    id, session_id, run_id, input_id, parent_call_id, retry_of, dedupe_key, fingerprint, executor,
    role, status, contract, limits, snapshot, created_at, updated_at)
    VALUES (?, ?, 'r1', 'i1', 'c1', NULL, 'k-r4-1', 'fp1', 'w1', 'research', 'failed', ?, ?, ?, ?, ?)`).run(
    parentId, session.id, baseContract, baseLimits, baseSnapshot, now, now,
  );
  db().prepare(`INSERT INTO subagent_tasks (
    id, session_id, run_id, input_id, parent_call_id, retry_of, dedupe_key, fingerprint, executor,
    role, status, contract, limits, snapshot, created_at, updated_at)
    VALUES (?, ?, 'r2', 'i2', NULL, ?, 'k-r4-2', 'fp1', 'w1', 'research', 'completed', ?, ?, ?, ?, ?)`).run(
    childId, session.id, parentId, baseContract, baseLimits, baseSnapshot, now, now,
  );

  const threads = listSubagentThreads(owner);
  assert.equal(threads.length, 1);
  assert.equal(threads[0].id, childId,
    `BUG: 同毫秒且随机 UUID 父 > 子时，listSubagentThreads 倒挂选回了旧父节点 ${threads[0].id} 而非新子节点 ${childId}！`);

  const paused = setSubagentChatActive(owner, childId, false);
  assert.equal(paused?.chatActive, false,
    "BUG: 同毫秒且随机 UUID 父 > 子时，threadHead 误把旧父节点当成代表头，导致新子节点无法暂停！");
  assert.equal(setSubagentChatActive(owner, parentId, true), undefined);
  assert.equal(listSubagentThreads(owner)[0].chatActive, false);
});

test("四轮暴力测试 2：线程在续聊代表节点 T2 被暂停后，旧标签页拿着祖先 T1 发起 continueTask 不应绕过暂停", async () => {
  const service = new SubagentOrchestrator();
  try {
    const session = store.createSession("u", undefined, undefined, true);
    const owner = { sessionId: session.id, userId: "u" };
    const scope = openSessionWorkspace("u", session.id);

    // T1 失败（chat_active=NULL → T1.chatActive=true? 见 ownership-claim read: failed 且 NULL 时 chatActive=true）
    const failProvider = {
      id: "mock-r4-pause-bypass",
      async *stream() { throw new Error("network down"); },
    };
    const r1 = service.start(
      { name: "查资料", role: "research", task: "查一下版本", paths: [] },
      { ...owner, session, provider: failProvider, workspace: scope.workspace, disabled: {} },
      { runId: "r-pb-1", inputId: "i-pb-1" },
    );
    const t1 = await r1.finished;
    assert.equal(t1.status, "failed");
    assert.equal(t1.chatActive, true);

    // T1 续聊产生 T2（completed）
    const okProvider = {
      id: "mock-r4-pause-bypass",
      async *stream() {
        yield { type: "text", delta: "续聊完成" };
        yield done;
      },
    };
    const r2 = service.continueTask(
      "补充说明一下",
      undefined,
      { ...owner, session, provider: okProvider, workspace: scope.workspace, disabled: {} },
      { runId: "r-pb-2", inputId: "i-pb-2", retryOf: t1.id },
    );
    const t2 = await r2.finished;
    assert.equal(t2.status, "completed");

    // 用户在当前代表节点 T2 上显式暂停整条线程
    assert.ok(setSubagentChatActive(owner, t2.id, false));

    // 旧标签页拿着 T1.id 尝试 continueTask，必须被暂停态拦截（409）
    assert.throws(
      () => service.continueTask(
        "试图绕过暂停继续聊天",
        undefined,
        { ...owner, session, provider: okProvider, workspace: scope.workspace, disabled: {} },
        { runId: "r-pb-3", inputId: "i-pb-3", retryOf: t1.id },
      ),
      (err) => err?.status === 409 && /暂停/.test(err.message),
      "BUG: 线程已在代表节点 T2 暂停，拿祖先 T1 调 continueTask 竟然绕过暂停启动了新任务！",
    );
  } finally {
    await service.close();
  }
});

test("四轮暴力测试 3：含写入检查点的 implementation 任务若落入 blocked 终态，getInterruptedWrites 与 verifyTaskWrites 不应漏检导致永久不可恢复", async () => {
  const session = store.createSession("u", undefined, undefined, true);
  const owner = { sessionId: session.id, userId: "u" };
  const scope = openSessionWorkspace("u", session.id);
  const target = path.join(scope.workspace, "src", "blocked-target.ts");
  await mkdir(path.dirname(target), { recursive: true });
  await saveFile(target, "export const x = 1;\n", "utf8");
  const hash = await readFileHash(target);

  const limits = budgetLimits("implementation", {}, 32_000);
  const { record } = registerTask(
    owner,
    { runId: "r-blk-1", inputId: "i-blk-1", parentCallId: "c-blk-1" },
    { name: "阻塞写任务", role: "implementation", task: "写入 src/blocked-target.ts", writePaths: ["src/blocked-target.ts"], plan: ["写文件"], acceptance: ["完成"] },
    "implementation",
    limits,
    "k-blk-1",
    "fp-blk-1",
    undefined,
    { key: "impl-blk", objective: "测试 blocked 恢复" },
  );
  const writeInfo = { path: "src/blocked-target.ts", beforeHash: null, expectedHash: hash };
  checkpointTask(owner, record.id, {
    progress: emptyProgress(),
    evidence: [],
    fileWrites: [writeInfo],
    writtenPaths: ["src/blocked-target.ts"],
  });
  settleTask(owner, record.id, {
    status: "blocked",
    summary: "",
    evidence: [],
    acceptance: [{ criterion: "完成", met: false, evidenceIds: [] }],
    unresolved: ["预算不足"],
    progress: { ...emptyProgress(), blockers: [{ code: "budget", detail: "预算不足" }] },
    facts: [],
    writtenPaths: ["src/blocked-target.ts"],
  }, undefined, { fileWrites: [writeInfo], writtenPaths: ["src/blocked-target.ts"] });

  const saved = getSubagentTask(owner, record.id);
  const interruptedWrites = getInterruptedWrites(owner, record.id);
  assert.equal(interruptedWrites.length, 1,
    "BUG: getInterruptedWrites 漏掉了 blocked 终态，未返回写入检查点！");

  const verifications = await verifyTaskWrites(scope.workspace, saved, interruptedWrites);
  assert.deepEqual(verifications, [{ path: "src/blocked-target.ts", status: "matches-expected" }],
    "BUG: verifyTaskWrites 的 VERIFIABLE_STATUS 漏掉了 blocked 终态，返回了空数组！");
});

test("四轮暴力测试 4：已写入工作区文件的子任务在下一步预算耗尽或模型异常时，应保底为 partial 而非 blocked/failed", async () => {
  const service = new SubagentOrchestrator();
  try {
    const session = store.createSession("u", undefined, undefined, true);
    const owner = { sessionId: session.id, userId: "u" };
    const scope = openSessionWorkspace("u", session.id);
    const target = path.join(scope.workspace, "src", "written-before-err.ts");
    await mkdir(path.dirname(target), { recursive: true });
    await saveFile(target, "export const v = 1;\n", "utf8");
    const expectedHash = await readFileHash(target);

    // 模拟一轮刚写完文件后被中断，下一轮恢复携带 verifiedWrites=[matches-expected]（此时 writtenPaths.size === 1，但本轮尚无新 evidence/summary）
    const limits = budgetLimits("implementation", {}, 32_000);
    const { record: prior } = registerTask(
      owner,
      { runId: "r-wp-1", inputId: "i-wp-1", parentCallId: "c-wp-1" },
      { name: "写完后中断", role: "implementation", task: "修改 src/written-before-err.ts", writePaths: ["src/written-before-err.ts"], plan: ["改代码"], acceptance: ["完成"] },
      "implementation",
      limits,
      "k-wp-1",
      "fp-wp-1",
      undefined,
      { key: "wp-1", objective: "写后恢复异常" },
    );
    const writeInfo = { path: "src/written-before-err.ts", beforeHash: null, expectedHash };
    settleTask(owner, prior.id, {
      status: "interrupted",
      summary: "",
      evidence: [],
      acceptance: [{ criterion: "完成", met: false, evidenceIds: [] }],
      unresolved: [],
      progress: emptyProgress(),
      facts: [],
      writtenPaths: ["src/written-before-err.ts"],
    }, undefined, { fileWrites: [writeInfo], writtenPaths: ["src/written-before-err.ts"] });

    // 恢复后的第 1 步模型直接返回 refusal，此时 writtenPaths 已含 src/written-before-err.ts
    const refusalProvider = {
      id: "mock-r4-refusal",
      async *stream() {
        yield { type: "done", finishReason: "refusal" };
      },
    };
    const recovered = service.start(
      {},
      { ...owner, session, provider: refusalProvider, workspace: scope.workspace, disabled: {} },
      { runId: "r-wp-2", inputId: "i-wp-2", retryOf: prior.id },
      undefined,
      [{ path: "src/written-before-err.ts", status: "matches-expected" }],
    );
    const finalTask = await recovered.finished;
    assert.equal(finalTask.status, "partial",
      `BUG: 子任务已持有已落盘文件 writtenPaths=${JSON.stringify(finalTask.result?.writtenPaths)}，遇 refusal 却被错判为 ${finalTask.status} 而非 partial！`);
  } finally {
    await service.close();
  }
});

test("四轮暴力测试 5：implementation 仅声明 writePaths（省略 paths/contextFiles）完成后，用户普通只读续聊不应 403 且仍应能读取自己写过的文件", async () => {
  const service = new SubagentOrchestrator();
  try {
    const session = store.createSession("u", undefined, undefined, true);
    const owner = { sessionId: session.id, userId: "u" };
    const scope = openSessionWorkspace("u", session.id);

    let step1 = 0;
    const createProvider = {
      id: "mock-r4-impl-followup",
      async *stream() {
        step1++;
        if (step1 === 1) {
          yield call("write_file", { path: "src/new-feature.ts", content: "export const greeting = 'hello';\n" }, "c-w1");
          yield done;
        } else {
          yield { type: "text", delta: JSON.stringify({ summary: "已创建 src/new-feature.ts", checks: [{ index: 1, met: true, evidenceIds: ["E1.1"] }], facts: [], unresolved: [] }) };
          yield done;
        }
      },
    };

    const origin1 = { runId: "r-if-1", inputId: "i-if-1", parentCallId: "c-if-1" };
    store.beginTurn(session, { id: origin1.inputId, role: "user", content: "创建新文件", createdAt: 1 }, undefined, origin1.runId);
    const res1 = await runSubagentTool(
      {
        id: origin1.parentCallId,
        name: "delegate_tasks",
        arguments: JSON.stringify({
          objective: "创建新功能文件",
          reason: "单文件交付",
          synthesis: "返回结果",
          assignments: [{
            taskKey: "create",
            name: "创建文件",
            role: "implementation",
            task: "创建 src/new-feature.ts",
            writePaths: ["src/new-feature.ts"],
            tools: ["read_file", "write_file"],
            plan: ["写入文件"],
            acceptance: ["成功写入"],
          }],
        }),
      },
      {
        ...owner, session, provider: createProvider, workspace: scope.workspace, disabled: {},
        orchestrator: service, origin: origin1, parent: new ParentDelegation(), confirm: async () => true,
      },
    );
    const t1Id = parseJsonFence(res1.content).results[0].taskId;
    await saveFile(path.join(scope.workspace, "src", "neighbor.ts"), "export const outsideScope = true;\n", "utf8");

    // 用户在子线程发起普通只读续聊，希望子 Agent 读取并解释刚才写的 src/new-feature.ts
    let step2 = 0;
    let readSucceeded = false;
    let checkNeighbor = false;
    const followupProvider = {
      id: "mock-r4-impl-followup",
      async *stream({ messages, tools }) {
        step2++;
        if (step2 === 1) {
          assert.ok(tools.some(({ name }) => name === "read_file"));
          assert.ok(!tools.some(({ name }) => ["write_file", "edit_file", "run_command", "run_python"].includes(name)));
          yield call("read_file", { path: "src/new-feature.ts" }, "c-r1");
          if (checkNeighbor) yield call("read_file", { path: "src/neighbor.ts" }, "c-denied");
          yield done;
        } else {
          readSucceeded = messages.some((m) => m.role === "tool" && m.content.includes("greeting = 'hello'"));
          yield { type: "text", delta: "已读回 src/new-feature.ts 并解释完毕" };
          yield done;
        }
      },
    };
    let started;
    assert.doesNotThrow(() => {
      started = service.continueTask(
        "解释一下你刚才写的 src/new-feature.ts",
        undefined,
        { ...owner, session, provider: followupProvider, workspace: scope.workspace, disabled: {} },
        { runId: "r-if-2", inputId: "i-if-2", retryOf: t1Id },
      );
    }, "BUG: 仅声明 writePaths 的 implementation 任务发起普通只读续聊直接抛 403！");
    const t2 = await started.finished;
    assert.equal(t2.status, "completed");
    assert.equal(readSucceeded, true, "BUG: 普通只读续聊丢失了对原 writePaths 文件的只读权限！");
    step2 = 0;
    readSucceeded = false;
    checkNeighbor = true;
    const t3 = await service.continueTask("再读一次该文件", undefined,
      { ...owner, session, provider: followupProvider, workspace: scope.workspace, disabled: {} },
      { runId: "r-if-3", inputId: "i-if-3", retryOf: t2.id }).finished;
    assert.equal(readSucceeded, true);
    assert.match(t3.messages.find(({ toolCallId }) => toolCallId === "c-denied")?.content ?? "", /读取范围/);
  } finally {
    await service.close();
  }
});

test("四轮暴力测试 6：所有子 Agent 均不应读取 .npmrc / .pypirc / .git-credentials / .git/config，单文件微调也不应修改保留目录文件", async () => {
  const session = store.createSession("u", undefined, undefined, true);
  const scope = openSessionWorkspace("u", session.id);
  await mkdir(path.join(scope.workspace, ".git"), { recursive: true });
  await saveFile(path.join(scope.workspace, ".npmrc"), "//registry.npmjs.org/:_authToken=SECRET_NPM_TOKEN\n", "utf8");
  await saveFile(path.join(scope.workspace, ".pypirc"), "[pypi]\npassword = SECRET_PYPI\n", "utf8");
  await saveFile(path.join(scope.workspace, ".git-credentials"), "https://user:ghp_SECRET@github.com\n", "utf8");
  await saveFile(path.join(scope.workspace, ".git", "config"), "[remote \"origin\"]\nurl = https://token@github.com/a/b\n", "utf8");

  const cap = capabilityScope(
    { task: "检查仓库", role: "research", paths: ["."] },
    ROLES.research.tools,
    { workspace: scope.workspace, disabled: {} },
  );

  for (const secretPath of [".npmrc", ".pypirc", ".git-credentials", ".git/config"]) {
    assert.throws(
      () => cap.readPath(secretPath),
      /敏感|保留|不能读取/,
      `BUG: 子 Agent 竟然通过 readPath 读出了工作区凭据/保留文件 ${secretPath}！`,
    );
    assert.throws(
      () => resolveRevisionFile(scope.workspace, secretPath),
      /微调|普通文本|敏感|保留/,
      `BUG: resolveRevisionFile 竟然允许单文件微调修改 ${secretPath}！`,
    );
  }
});

test("四轮暴力测试 7：WriteLockCoordinator 应对 ././、//、sub/.. 与尾斜杠规范化，防止路径别名绕过主/子双向写锁", () => {
  const locks = new WriteLockCoordinator();
  const owner = { userId: "u", sessionId: "s1" };
  const running = new Map([
    ["t1", {
      userId: "u",
      sessionId: "s1",
      name: "写任务",
      stop: new AbortController(),
      finished: Promise.resolve({}),
      writePaths: ["src/owned.ts"],
    }],
  ]);

  // 1. 主检查子：使用非规范路径写法必须命中 src/owned.ts 冲突
  for (const alias of ["././src/owned.ts", "src//owned.ts", "src/sub/../owned.ts", "src/owned.ts/"]) {
    const conflict = locks.activeWriteOwner(running, owner, alias, false);
    assert.ok(conflict, `BUG: 路径别名 ${alias} 绕过了 activeWriteOwner 写冲突检查！`);
  }

  // 2. 子检查主：主对话用非规范目录写法占位 ././src/ 时，子任务写 src/app.ts 必须被拦截
  const release = locks.trackParentWrite(new Map(), owner, "././src/", true);
  try {
    assert.equal(locks.hasParentWriteConflict(owner, "src/app.ts"), true,
      "BUG: 主对话持 ././src/ 目录占位时，hasParentWriteConflict 未命中 src/app.ts！");
    assert.equal(locks.hasParentWriteConflict(owner, "src/sub/../app.ts"), true,
      "BUG: 子任务使用 src/sub/../app.ts 绕过了主对话目录占位！");
  } finally {
    release();
  }
});

test("四轮暴力测试 8：逻辑线程已有新尝试 T2 正在运行时，旧标签页拿祖先 T1 发起 continueTask 不应导致同一线程并发跑出两个 running 尝试", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u", undefined, undefined, true);
  const owner = { sessionId: session.id, userId: "u" };
  const scope = openSessionWorkspace("u", session.id);

  // T1 失败
  const failProvider = {
    id: "mock-r4-concurrent-thread",
    async *stream() { throw new Error("fail once"); },
  };
  const t1 = await service.start(
    { name: "单线程互斥", role: "research", task: "先失败一次", paths: [] },
    { ...owner, session, provider: failProvider, workspace: scope.workspace, disabled: {} },
    { runId: "r-ct-1", inputId: "i-ct-1" },
  ).finished;
  assert.equal(t1.status, "failed");

  // 启动重试 T2，并让 T2 挂起保持 running
  let releaseT2;
  const gate = new Promise((resolve) => { releaseT2 = resolve; });
  const slowProvider = {
    id: "mock-r4-concurrent-thread",
    async *stream() {
      await gate;
      yield { type: "text", delta: "T2 完成" };
      yield done;
    },
  };
  const r2 = service.start(
    {},
    { ...owner, session, provider: slowProvider, workspace: scope.workspace, disabled: {} },
    { runId: "r-ct-2", inputId: "i-ct-2", retryOf: t1.id },
  );

  try {
    // 此时线程内 T2 正在 running；旧标签页拿着已结束的 T1.id 调 continueTask，必须被 409 拦截！
    assert.throws(
      () => service.continueTask(
        "并发续聊闯入",
        undefined,
        { ...owner, session, provider: slowProvider, workspace: scope.workspace, disabled: {} },
        { runId: "r-ct-3", inputId: "i-ct-3", retryOf: t1.id },
      ),
      (err) => err?.status === 409 && /运行/.test(err.message),
      "BUG: 逻辑线程已有 T2 正在运行，旧标签页拿 T1 发起 continueTask 竟然同时跑出了第二个并发 running 任务！",
    );
    assert.throws(
      () => service.start({},
        { ...owner, session, provider: slowProvider, workspace: scope.workspace, disabled: {} },
        { runId: "r-ct-retry", inputId: "i-ct-retry", retryOf: t1.id }),
      (err) => err?.status === 409 && /运行/.test(err.message),
    );
  } finally {
    releaseT2();
    await r2.finished;
    await service.close();
  }
});
