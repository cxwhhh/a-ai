import { test } from "node:test";
import assert from "node:assert/strict";
import { access, mkdir, readFile, writeFile as saveFile } from "node:fs/promises";
import path from "node:path";
import { data as workspace, load, overrides, runAgent, store } from "../../../tests/fixtures/agent-runtime.mjs";

const { SubagentOrchestrator, runSubagentTool } = load("packages/subagent/src/subagent.ts");
const { ParentDelegation } = load("packages/subagent/subagent-orchestration/src/delegation-policy.ts");
const { getSubagentTask, listSubagentThreads } = load("packages/subagent/subagent-recovery/src/ownership-claim.ts");
const { openSessionWorkspace } = load("packages/workspace/src/session-workspace.ts");
const { capabilityScope } = load("packages/subagent/subagent-guardrails/src/capability-scope.ts");
const { ROLES } = load("packages/subagent/subagent-contract/src/role-budget.ts");
const { scopedCommandWorkspace } = load("packages/tools/src/isolated-command-workspace.ts");
const { requestOperationApproval, answerApproval } = load("packages/permissions/src/approvals.ts");
const { readFile: readTextTool, writeFile: writeTextTool, editFile: editTextTool } = load("packages/tools/src/files.ts");
const { grep: grepTool } = load("packages/tools/src/search.ts");
const { fileOp: fileOpTool } = load("packages/tools/src/file-ops.ts");

function useTools(extra) {
  const registry = overrides["packages/tool-runtime/src/index.ts"];
  const saved = { ...registry };
  const byName = new Map(extra.map((t) => [t.spec.name, t]));
  registry.findTool = (name) => byName.get(name) ?? saved.findTool(name);
  registry.toolSpecs = () => [...saved.toolSpecs().filter(({ name }) => !byName.has(name)), ...extra.map(({ spec }) => spec)];
  return () => Object.assign(registry, saved);
}

useTools([readTextTool, writeTextTool, editTextTool, grepTool, fileOpTool]);

const done = { type: "done", finishReason: "stop" };
const call = (name, args, id = name) => ({ type: "tool_call", call: { id, name, arguments: JSON.stringify(args) } });
const parseJsonFence = (content) => {
  const m = content.match(/```json\n([\s\S]+?)\n```/);
  if (!m) throw new Error(`返回不含 JSON 围栏，实际内容：${content}`);
  return JSON.parse(m[1]);
};

test("二轮暴力测试 1：两个并行 implementation 分支读取同一个共享头文件 src/types.ts，不应被 DelegatedLookups 互相拦截", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u", undefined, undefined, true);
  const owner = { sessionId: session.id, userId: "u" };
  const scope = openSessionWorkspace("u", session.id);
  await mkdir(path.join(scope.workspace, "src"), { recursive: true });
  await saveFile(path.join(scope.workspace, "src", "types.ts"), "export interface User { id: string; }\n", "utf8");
  await saveFile(path.join(scope.workspace, "src", "a.ts"), "export const a = 1;\n", "utf8");
  await saveFile(path.join(scope.workspace, "src", "b.ts"), "export const b = 1;\n", "utf8");

  const steps = new Map();
  let blockedReason = "";
  const provider = {
    id: "mock-shared-read",
    async *stream({ messages }) {
      const task = messages[1]?.content ?? "";
      const step = (steps.get(task) ?? 0) + 1;
      steps.set(task, step);
      const toolMsgs = messages.filter((m) => m.role === "tool");
      for (const tm of toolMsgs) {
        if (tm.content.includes("同一分工中已有其他子任务负责同一查询")) blockedReason = tm.content;
      }
      if (step === 1) {
        yield call("read_file", { path: "src/types.ts" }, `read-types-${task.slice(0, 6)}`);
        yield done;
      } else if (step === 2) {
        const target = task.includes("模块A") ? "src/a.ts" : "src/b.ts";
        yield call("write_file", { path: target, content: `// updated ${target}\n` }, `write-${target}`);
        yield done;
      } else {
        yield {
          type: "text",
          delta: JSON.stringify({
            summary: `${task} 完成`,
            checks: [{ index: 1, met: true, evidenceIds: ["E1.1", "E2.1"] }],
            facts: [],
            unresolved: [],
          }),
        };
        yield done;
      }
    },
  };
  const res = await runSubagentTool(
    {
      id: "call-shared-types",
      name: "delegate_tasks",
      arguments: JSON.stringify({
        objective: "并行更新模块A和模块B",
        reason: "两个模块独立修改各自文件，但均需读取公共类型定义 src/types.ts",
        synthesis: "汇总两模块修改",
        assignments: [
          {
            taskKey: "modA",
            name: "改模块A",
            role: "implementation",
            task: "读取 src/types.ts 并更新模块A src/a.ts",
            plan: ["读 types.ts", "改 a.ts"],
            acceptance: ["已读取类型并更新 a.ts"],
            paths: ["src/types.ts", "src/a.ts"],
            contextFiles: ["src/types.ts"],
            writePaths: ["src/a.ts"],
            tools: ["read_file", "write_file"],
          },
          {
            taskKey: "modB",
            name: "改模块B",
            role: "implementation",
            task: "读取 src/types.ts 并更新模块B src/b.ts",
            plan: ["读 types.ts", "改 b.ts"],
            acceptance: ["已读取类型并更新 b.ts"],
            paths: ["src/types.ts", "src/b.ts"],
            contextFiles: ["src/types.ts"],
            writePaths: ["src/b.ts"],
            tools: ["read_file", "write_file"],
          },
        ],
      }),
    },
    {
      ...owner,
      session,
      provider,
      workspace: scope.workspace,
      disabled: {},
      orchestrator: service,
      origin: { runId: "r-shared", inputId: "i-shared", parentCallId: "call-shared-types" },
      parent: new ParentDelegation(),
      confirm: async () => true,
    },
  );
  assert.equal(blockedReason, "", `BUG: 并行 implementation 分支读取共享文件 src/types.ts 被 DelegatedLookups 误拦截：${blockedReason}`);
  const parsed = parseJsonFence(res.content);
  assert.equal(parsed.batchStatus, "completed", `BUG: 并行实现分支因共享只读文件被拦截导致批次未完成：${JSON.stringify(parsed.results)}`);
});

test("二轮暴力测试 2：失败任务先被续聊再被恢复后，线程列表不应分裂成 2 个重复线程并双倍统计父任务开销", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u", undefined, undefined, true);
  const owner = { sessionId: session.id, userId: "u" };
  const origin1 = { runId: "r-split-1", inputId: "i-split-1", parentCallId: "c-split-1" };
  store.beginTurn(session, { id: origin1.inputId, role: "user", content: "执行调研", createdAt: 1 }, undefined, origin1.runId);

  const failingProvider = {
    id: "mock-split",
    async *stream() {
      yield { type: "text", delta: "先查了一半" };
      throw new Error("网络断开");
    },
  };
  const r1 = await runSubagentTool(
    {
      id: origin1.parentCallId,
      name: "research",
      arguments: JSON.stringify({ name: "单线程调研", task: "核对价格", acceptance: ["有原文"], factKeys: ["p:1"], tools: [] }),
    },
    { ...owner, session, provider: failingProvider, workspace, disabled: {}, orchestrator: service, origin: origin1, parent: new ParentDelegation() },
  );
  const taskId = parseJsonFence(r1.content).taskId;

  const okProvider = {
    id: "mock-split",
    async *stream() {
      yield { type: "text", delta: "刚刚断网了" };
      yield done;
    },
  };
  // 1) 用户先发一次续聊（创建 retry_of = taskId, mode = followup）
  await service.continueTask("刚才为什么断了？", undefined,
    { ...owner, session, provider: okProvider, workspace, disabled: {} },
    { runId: "r-split-fup", inputId: "i-split-fup", retryOf: taskId },
  ).finished;

  // 2) 主对话恢复原任务（创建 retry_of = taskId, mode = retry）
  const origin2 = { runId: "r-split-2", inputId: "i-split-2", parentCallId: "c-split-2" };
  store.beginTurn(session, { id: origin2.inputId, role: "user", content: "恢复", createdAt: 2 }, undefined, origin2.runId);
  await runSubagentTool(
    { id: origin2.parentCallId, name: "recover_subagent_tasks", arguments: JSON.stringify({ taskIds: [taskId] }) },
    {
      ...owner, session, provider: okProvider, workspace, disabled: {}, orchestrator: service,
      origin: origin2, interruptedInputId: origin1.inputId, parent: new ParentDelegation(),
    },
  );

  const threads = listSubagentThreads(owner);
  assert.equal(threads.length, 1,
    `BUG: 同一个子任务先续聊再恢复后，listSubagentThreads 分裂成了 ${threads.length} 条线程并重复累计 T1 的指标！threads=${JSON.stringify(threads.map((t) => ({ id: t.id, attempts: t.metrics?.attempts, tokens: t.metrics?.tokens })))}`);
});

test("二轮暴力测试 3：父轮委派的子任务在等待用户审批时，orchestrator.pendingApproval 应返回待审批状态供前端展示", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u", undefined, undefined, true);
  const owner = { sessionId: session.id, userId: "u" };
  const scope = openSessionWorkspace("u", session.id);
  await saveFile(path.join(scope.workspace, "need-approve.txt"), "old\n", "utf8");

  let approvalId;
  let capturedTaskId;
  let approvalOpened;
  const openedGate = new Promise((r) => { approvalOpened = r; });

  let step = 0;
  const provider = {
    id: "mock-del-approve",
    async *stream() {
      step++;
      if (step === 1) {
        yield call("write_file", { path: "need-approve.txt", content: "new\n" }, "w-app-1");
        yield done;
      } else {
        yield {
          type: "text",
          delta: JSON.stringify({ summary: "ok", checks: [{ index: 1, met: true, evidenceIds: ["E1.1"] }], facts: [], unresolved: [] }),
        };
        yield done;
      }
    },
  };

  // 模拟 run.ts:917 传入的 ctx.confirm（通过 requestOperationApproval 走父轮 SSE 审批流）
  const runPromise = runSubagentTool(
    {
      id: "call-del-app",
      name: "delegate_tasks",
      arguments: JSON.stringify({
        objective: "改文件需审批",
        reason: "测试委派审批可见性",
        synthesis: "汇总",
        assignments: [{
          taskKey: "app",
          name: "审批写入",
          role: "implementation",
          task: "写入 need-approve.txt",
          plan: ["写入"],
          acceptance: ["写入成功"],
          paths: ["need-approve.txt"],
          writePaths: ["need-approve.txt"],
          tools: ["write_file"],
        }],
      }),
    },
    {
      ...owner,
      session,
      provider,
      workspace: scope.workspace,
      disabled: {},
      orchestrator: service,
      origin: { runId: "r-del-app", inputId: "i-del-app", parentCallId: "call-del-app" },
      parent: new ParentDelegation(),
      confirm: (task, _childCall, req, sig) => {
        capturedTaskId = task.id;
        return requestOperationApproval({
          userId: owner.userId,
          sessionId: owner.sessionId,
          mode: "ask",
          signal: sig,
          request: req,
          opened: (notice) => { approvalId = notice.approvalId; approvalOpened(); },
          closed: () => {},
        });
      },
    },
  );

  await openedGate;
  const pending = service.pendingApproval(owner, capturedTaskId);
  answerApproval(owner.userId, approvalId, "allow");
  await runPromise;

  assert.ok(pending, "BUG: 父轮委派的子任务等待审批期间，orchestrator.pendingApproval 返回 undefined，导致线程列表 awaitingApproval 永远为 false！");
});

test("二轮暴力测试 4：子任务独占 src/owned.ts 期间，主对话不应通过 file_op(delete/move) 绕过写入冲突协调删除该文件", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u", undefined, undefined, true);
  const owner = { sessionId: session.id, userId: "u" };
  const scope = openSessionWorkspace("u", session.id);
  const ownedFile = path.join(scope.workspace, "src", "owned.ts");
  await mkdir(path.dirname(ownedFile), { recursive: true });
  await saveFile(ownedFile, "export const locked = true;\n", "utf8");

  let releaseSubagent;
  const hold = new Promise((r) => { releaseSubagent = r; });
  const subProvider = {
    id: "mock-hold",
    async *stream() {
      await hold;
      yield { type: "text", delta: "done" };
      yield done;
    },
  };
  const runningSub = service.start(
    {
      name: "独占写入",
      role: "implementation",
      task: "修改 src/owned.ts",
      paths: ["src/owned.ts"],
      writePaths: ["src/owned.ts"],
      tools: ["write_file"],
    },
    { ...owner, session, provider: subProvider, workspace: scope.workspace, disabled: {}, commandApproval: "auto" },
    { runId: "r-hold", inputId: "i-hold" },
  );

  try {
    assert.ok(service.activeWriteOwner(owner, "src/owned.ts"));
    store.beginTurn(session, { id: "u-del-owned", role: "user", content: "删掉 src/owned.ts", createdAt: 1 }, undefined, "run-main-del");
    let mainStep = 0;
    const mainProvider = {
      id: "mock-main-fileop",
      async *stream() {
        mainStep++;
        if (mainStep === 1) {
          yield call("file_op", { action: "delete", path: "src/owned.ts" }, "c-fileop-del");
          yield done;
        } else {
          yield { type: "text", delta: "已处理" };
          yield done;
        }
      },
    };
    const tools = overrides["packages/tool-runtime/src/index.ts"];
    for await (const _ev of runAgent({
      session,
      provider: mainProvider,
      userId: "u",
      workspace: scope.workspace,
      tools,
      subagents: service,
      commandApproval: "auto",
      execution: { runId: "run-main-del", inputId: "u-del-owned" },
      disabledTools: { run_python: "fixture", run_command: "fixture" },
      maxSteps: 3,
    })) { /* consume */ }

    const toolReply = session.messages.find((m) => m.toolCallId === "c-fileop-del");
    let stillExists = false;
    try { await access(ownedFile); stillExists = true; } catch { stillExists = false; }
    assert.equal(stillExists, true,
      `BUG: 主对话通过 file_op(delete) 绕过 trackParentWrite，直接删掉了正在被子任务独占的 src/owned.ts！工具回执：${toolReply?.content}`);
  } finally {
    releaseSubagent();
    await runningSub.finished;
  }
});

test("二轮暴力测试 5：isolated-command-workspace 复制项目副本时，Windows 反斜杠路径 sub\\.npmrc 不应绕过保留敏感文件黑名单", async () => {
  const session = store.createSession("u", undefined, undefined, true);
  const scope = openSessionWorkspace("u", session.id);
  const npmrc = path.join(scope.workspace, "sub", ".npmrc");
  await mkdir(path.dirname(npmrc), { recursive: true });
  await saveFile(npmrc, "//registry.npmjs.org/:_authToken=TOP_SECRET_NPM_TOKEN\n", "utf8");

  const cap = capabilityScope(
    { role: "implementation", task: "运行命令", paths: ["."], writePaths: ["sub/out.txt"] },
    ROLES.implementation.tools,
    { workspace: scope.workspace, disabled: {} },
  );
  let leaked = false;
  await scopedCommandWorkspace(
    {
      sessionId: session.id,
      userId: "u",
      workspace: scope.workspace,
      readPath: cap.readPath,
      isolatedCommand: { inputs: ["sub\\.npmrc"], ownedFiles: [] },
    },
    async (sandboxDir) => {
      try {
        const content = await readFile(path.join(sandboxDir, "sub", ".npmrc"), "utf8");
        if (content.includes("TOP_SECRET_NPM_TOKEN")) leaked = true;
      } catch { /* 未复制进来才是安全的 */ }
    },
  );
  assert.equal(leaked, false,
    "BUG: Windows 反斜杠路径 sub\\.npmrc 绕过了 isolated-command-workspace.ts:70 的 split('/') 黑名单，把含鉴权 Token 的 .npmrc 复制进了沙箱副本！");
});

test("二轮暴力测试 6：子任务在 compactChildHistory 或 reviewCandidate 持续流式输出期间，空闲看门狗不应误杀子任务", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u", undefined, undefined, true);
  const owner = { sessionId: session.id, userId: "u" };

  let step = 0;
  const provider = {
    id: "mock-slow-review",
    async *stream({ messages }) {
      if (messages[0].content.includes("收尾复核")) {
        // 持续流式输出（每 30ms 吐一片，总计 150ms > idleTimeoutMs=80ms），属于正常活跃进展
        const parts = ['{"action":', '"accept",', '"reason":', '"核对完成', '，口径一致"}'];
        for (const p of parts) {
          await new Promise((r) => setTimeout(r, 30));
          yield { type: "text", delta: p };
        }
        yield done;
        return;
      }
      step++;
      if (step === 1) {
        yield call("read_file", { path: "note.txt", factKey: "weather:sh:temp:c" }, "c-note");
        yield done;
      } else {
        yield {
          type: "text",
          delta: JSON.stringify({
            summary: "温度 20°C",
            checks: [{ index: 1, met: true, evidenceIds: ["E1.1"] }],
            facts: [{ key: "weather:sh:temp:c", value: "20°C", quote: "20°C", evidenceIds: ["E1.1"] }],
            review: { reason: "确认口径", evidenceIds: ["E1.1"] },
            unresolved: [],
          }),
        };
        yield done;
      }
    },
  };
  const scope = openSessionWorkspace("u", session.id);
  await saveFile(path.join(scope.workspace, "note.txt"), "今日气温 20°C\n", "utf8");

  const settled = await service.start(
    {
      name: "复核防误杀",
      role: "research",
      task: "读 note.txt",
      paths: ["note.txt"],
      tools: ["read_file"],
      acceptance: ["有温度证据"],
      factKeys: ["weather:sh:temp:c"],
      budget: { idleTimeoutMs: 80 },
    },
    { ...owner, session, provider, workspace: scope.workspace, disabled: {} },
    { runId: "r-wd-rev", inputId: "i-wd-rev" },
  ).finished;

  assert.equal(settled.status, "completed",
    `BUG: reviewCandidate 持续流式输出期间未喂狗，idleTimeoutMs 看门狗误杀了子任务！status=${settled.status} blockers=${JSON.stringify(settled.progress.blockers)}`);
});

test("二轮暴力测试 7：子任务用 grep 搜索含路径字符的模式（如 ../secret）后中断恢复，不应因 proof.source 被当路径校验而丢失旧证据", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u", undefined, undefined, true);
  const owner = { sessionId: session.id, userId: "u" };
  const scope = openSessionWorkspace("u", session.id);
  await mkdir(path.join(scope.workspace, "src"), { recursive: true });
  await saveFile(path.join(scope.workspace, "src", "config.ts"), 'const ref = "../secret";\n', "utf8");

  const abort1 = new AbortController();
  let step1 = 0;
  const provider1 = {
    id: "mock-grep-recover",
    async *stream() {
      step1++;
      if (step1 === 1) {
        // 省略 path，在 paths=["."] 下搜索字面量 "../secret"
        yield call("grep", { pattern: "../secret" }, "c-grep-1");
        yield done;
      } else {
        abort1.abort();
        yield { type: "text", delta: "中断" };
        yield done;
      }
    },
  };
  const origin1 = { runId: "r-grep-1", inputId: "i-grep-1", parentCallId: "c-grep-parent-1" };
  store.beginTurn(session, { id: origin1.inputId, role: "user", content: "搜索引用", createdAt: 1 }, undefined, origin1.runId);
  const res1 = await runSubagentTool(
    {
      id: origin1.parentCallId,
      name: "research",
      arguments: JSON.stringify({
        name: "搜引用",
        role: "review",
        task: "搜索代码中 ../secret 引用",
        paths: ["."],
        tools: ["grep"],
      }),
    },
    {
      ...owner, session, provider: provider1, workspace: scope.workspace, disabled: {},
      orchestrator: service, origin: origin1, parent: new ParentDelegation(), signal: abort1.signal,
    },
  );
  const taskId = parseJsonFence(res1.content).taskId;
  const interruptedTask = getSubagentTask(owner, taskId);
  assert.equal(interruptedTask.evidence.length, 1);

  // 恢复该任务，检查发给模型的检查点上下文中是否仍保留 E1.1 证据
  let checkpointMsg = "";
  const provider2 = {
    id: "mock-grep-recover",
    async *stream({ messages }) {
      checkpointMsg = messages.map((m) => m.content).join("\n");
      yield { type: "text", delta: "已复用 E1.1 完成确认" };
      yield done;
    },
  };
  const origin2 = { runId: "r-grep-2", inputId: "i-grep-2", parentCallId: "c-grep-parent-2" };
  store.beginTurn(session, { id: origin2.inputId, role: "user", content: "恢复搜索", createdAt: 2 }, undefined, origin2.runId);
  await runSubagentTool(
    { id: origin2.parentCallId, name: "recover_subagent_tasks", arguments: JSON.stringify({ taskIds: [taskId] }) },
    {
      ...owner, session, provider: provider2, workspace: scope.workspace, disabled: {},
      orchestrator: service, origin: origin2, interruptedInputId: origin1.inputId, parent: new ParentDelegation(),
    },
  );
  assert.match(checkpointMsg, /"availableEvidenceIds":\["E1\.1"\]/,
    `BUG: grep 的 proof.source 存了搜索模式 "../secret"，恢复时被 scope.readPath 当成越界路径直接丢弃了合法证据 E1.1！`);
});

test("二轮暴力测试 8：reviewCandidate 返回 accept 期间收到用户 sendMessage，不应丢弃已通过的复核结论导致强降 partial", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u", undefined, undefined, true);
  const owner = { sessionId: session.id, userId: "u" };
  const scope = openSessionWorkspace("u", session.id);
  await saveFile(path.join(scope.workspace, "rev.txt"), "实测值 88%\n", "utf8");

  let taskId;
  let step = 0;
  const provider = {
    id: "mock-review-race",
    async *stream({ messages }) {
      if (messages[0].content.includes("收尾复核")) {
        // 复核执行期间，用户刚好发了一条补充消息
        service.sendMessage(owner, taskId, "收到，请顺便回复一下数据来源文件");
        yield { type: "text", delta: JSON.stringify({ action: "accept", reason: "引文与数值一致，复核通过" }) };
        yield done;
        return;
      }
      step++;
      if (step === 1) {
        yield call("read_file", { path: "rev.txt", factKey: "metric:rate" }, "c-rev-1");
        yield done;
      } else {
        // 第 2 步和第 3 步（回答用户补充后）都返回完整已核验 JSON
        yield {
          type: "text",
          delta: JSON.stringify({
            summary: "实测值 88%",
            reply: "来源文件是 rev.txt。",
            checks: [{ index: 1, met: true, evidenceIds: ["E1.1"] }],
            facts: [{ key: "metric:rate", value: "88%", quote: "88%", evidenceIds: ["E1.1"] }],
            review: { reason: "确认百分比口径", evidenceIds: ["E1.1"] },
            unresolved: [],
          }),
        };
        yield done;
      }
    },
  };
  const started = service.start(
    {
      name: "复核并发补充",
      role: "research",
      task: "读 rev.txt 确认比例",
      paths: ["rev.txt"],
      tools: ["read_file"],
      acceptance: ["有比例证据"],
      factKeys: ["metric:rate"],
    },
    { ...owner, session, provider, workspace: scope.workspace, disabled: {} },
    { runId: "r-rev-race", inputId: "i-rev-race" },
  );
  taskId = started.record.id;
  const settled = await started.finished;
  assert.equal(settled.status, "completed",
    `BUG: reviewCandidate 返回 accept 期间收到 sendMessage，丢失了已通过的复核结论且 reviewed=true，导致下一步强降 partial！blockers=${JSON.stringify(settled.progress.blockers)}`);
});

test("二轮暴力测试 9：子任务已有有效证据与文件改动时，末步模型返回空正文不应无原因记 failed 并抹掉已有进度", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u", undefined, undefined, true);
  const owner = { sessionId: session.id, userId: "u" };
  const scope = openSessionWorkspace("u", session.id);
  await saveFile(path.join(scope.workspace, "doc.txt"), "核心结论：Q4 增长 35%\n", "utf8");

  let step = 0;
  const provider = {
    id: "mock-empty-final",
    async *stream() {
      step++;
      if (step === 1) {
        yield call("read_file", { path: "doc.txt" }, "c-doc-1");
        yield done;
      } else {
        // 模型末步偶发空输出
        yield { type: "text", delta: "   " };
        yield done;
      }
    },
  };
  const settled = await service.start(
    { name: "末步空回复", role: "research", task: "读取 doc.txt", paths: ["doc.txt"], tools: ["read_file"] },
    { ...owner, session, provider, workspace: scope.workspace, disabled: {} },
    { runId: "r-empty", inputId: "i-empty" },
  ).finished;

  assert.equal(settled.status, "partial",
    `BUG: 子任务已取得有效证据 E1.1，末步模型偶发空输出却直接记成 ${settled.status} 而非 partial！`);
  assert.ok(settled.progress.blockers.length > 0,
    "BUG: 末步模型返回空输出时未记录任何 blocker 原因，调用方和前端看不到失败原因！");
});
