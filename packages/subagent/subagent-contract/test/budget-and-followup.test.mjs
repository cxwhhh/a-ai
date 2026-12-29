import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { data, load, overrides } from "../../../../tests/fixtures/agent-runtime.mjs";

const { budgetLimits, MAX_TASK_STEPS, MAX_TASK_TOOL_CALLS, MAX_TASK_TIMEOUT_MS, MIN_TASK_TIMEOUT_MS } = load("packages/subagent/subagent-contract/src/role-budget.ts");
const { parseTaskContract, DELEGATE_SPEC, MANAGE_SPEC } = load("packages/subagent/subagent-contract/src/task-contract.ts");
const { capabilityScope } = load("packages/subagent/subagent-guardrails/src/capability-scope.ts");
const { readFile, writeFile, editFile } = load("packages/tools/src/files.ts");
const { webSearch } = load("packages/tools/src/web-search.ts");
const { runCommand } = load("packages/tools/src/run-command.ts");
const { runPython } = load("packages/tools/src/run-python.ts");
const { createArtifact } = load("packages/tools/src/create-artifact.ts");
const { deployApp } = load("packages/tools/src/deploy-app.ts");
const { todoWrite } = load("packages/tools/src/todo.ts");
const sandbox = load("packages/sandbox/src/sandbox.ts");

test("budgetLimits 与 parseTaskContract 支持 V2 极简契约、legacy role 归一化与最小安全约束", () => {
  const ro = budgetLimits("readonly", {}, 128_000);
  assert.equal(ro.steps, 64);
  assert.equal(ro.toolCalls, 192);
  assert.equal(ro.timeoutMs, MIN_TASK_TIMEOUT_MS);
  assert.equal(ro.unlimitedTokens, true);

  const ws = budgetLimits("workspace", { steps: 999, toolCalls: 999, timeoutMs: 999_999_999 }, 128_000);
  assert.equal(ws.steps, MAX_TASK_STEPS);
  assert.equal(ws.toolCalls, MAX_TASK_TOOL_CALLS);
  assert.equal(ws.timeoutMs, MAX_TASK_TIMEOUT_MS);

  const parsed = parseTaskContract({
    task: "实现交互待办网页",
    role: "implementation",
    modelTier: "strong",
    writeScope: ["output/"],
    readScope: ["src/"],
    context: "使用纯 HTML/CSS/JS",
  });
  assert.equal(parsed.access, "workspace");
  assert.equal(parsed.modelTier, "strong");
  assert.deepEqual(parsed.writeScope, ["output/"]);
  assert.deepEqual(parsed.readScope, ["src/"]);
  assert.equal(parsed.context, "使用纯 HTML/CSS/JS");

  assert.throws(
    () => parseTaskContract({ task: "非法写", access: "readonly", writeScope: ["a.txt"] }),
    /readonly/,
  );

  // 确认对外暴露的是极简 V2 工具面
  assert.deepEqual(DELEGATE_SPEC.parameters.required, ["purpose", "objective", "tasks"]);
  assert.deepEqual(MANAGE_SPEC.parameters.properties.action.enum, ["status", "wait", "cancel", "send"]);
});

test("capabilityScope 自动继承同类工具、开放 todo_write，并在 readonly 与 readOnlyFollowup 下屏蔽写/执行工具", () => {
  const workspace = mkdtempSync(path.join(data, "cap-scope-"));
  const allTools = [readFile, writeFile, editFile, webSearch, runCommand, runPython, createArtifact, deployApp, todoWrite];
  const builtins = overrides["packages/tool-runtime/src/index.ts"];
  const saved = { ...builtins };
  const realMode = sandbox.sandboxInfo;
  try {
    builtins.findTool = (name) => allTools.find((t) => t.spec.name === name);
    builtins.toolSpecs = () => allTools.map((t) => t.spec);
    sandbox.sandboxInfo = () => ({ ...realMode(), mode: "seatbelt" });

    const ro = capabilityScope({ task: "调研与审阅", access: "readonly" }, { workspace, disabled: {}, canEmitArtifact: true });
    const roNames = ro.specs.map((s) => s.name);
    assert.ok(roNames.includes("read_file"));
    assert.ok(roNames.includes("web_search"));
    assert.ok(roNames.includes("todo_write"));
    for (const blocked of ["write_file", "edit_file", "run_command", "run_python", "create_artifact", "deploy_app"]) {
      assert.ok(!roNames.includes(blocked), `readonly should not include ${blocked}`);
    }

    const ws = capabilityScope({ task: "实现网页", access: "workspace" }, { workspace, disabled: {}, canEmitArtifact: true });
    const wsNames = ws.specs.map((s) => s.name);
    for (const allowed of ["read_file", "web_search", "write_file", "edit_file", "run_command", "run_python", "create_artifact", "deploy_app", "todo_write"]) {
      assert.ok(wsNames.includes(allowed), `workspace should include ${allowed}`);
    }

    const wsNoArtifact = capabilityScope({ task: "写本地文件", access: "workspace" }, { workspace, disabled: {}, canEmitArtifact: false });
    assert.ok(!wsNoArtifact.specs.some((s) => s.name === "create_artifact"));
    assert.ok(!wsNoArtifact.specs.some((s) => s.name === "deploy_app"));

    const followup = capabilityScope({ task: "继续解释", access: "workspace" }, { workspace, disabled: {}, readOnlyFollowup: true, canEmitArtifact: true });
    const followNames = followup.specs.map((s) => s.name);
    assert.ok(followNames.includes("read_file"));
    assert.ok(followNames.includes("todo_write"));
    for (const blocked of ["write_file", "edit_file", "run_command", "run_python", "create_artifact", "deploy_app"]) {
      assert.ok(!followNames.includes(blocked), `readOnlyFollowup should not include ${blocked}`);
    }
  } finally {
    Object.assign(builtins, saved);
    sandbox.sandboxInfo = realMode;
  }
});

const { readTerminal, listTerminals, listTerminalLogs, writeStdin, stopTerminal } = load("packages/tools/src/terminals.ts");
const { readSavedToolResult } = load("packages/tools/src/read-tool-result.ts");
const { makeLoadTools } = load("packages/tool-runtime/src/load-tools.ts");
const { writeDocument } = load("packages/tools/src/write-document.ts");
const { admitDelegation } = load("packages/subagent/subagent-orchestration/src/delegation-policy.ts");

test("项目工作线程默认 workspace、工具平权并按需加载，且支持极克制的 depth=1 二级派生", () => {
  const defaultNonProject = parseTaskContract({ task: "普通任务" });
  assert.equal(defaultNonProject.access, "readonly");
  const defaultProject = parseTaskContract({ task: "项目模块任务" }, { defaultAccess: "workspace" });
  assert.equal(defaultProject.access, "workspace");

  // 递归深度门禁：非项目 maxDepth=0 拦截 depth=1；项目 maxDepth=1 放行 depth=1 并拦截 depth=2
  assert.throws(() => admitDelegation(defaultNonProject, {}, 128_000, 1, 0), /无权再次委派/);
  assert.equal(admitDelegation(defaultProject, {}, 128_000, 1, 1).access, "workspace");
  assert.throws(() => admitDelegation(defaultProject, {}, 128_000, 2, 1), /无权再次委派/);

  const workspace = mkdtempSync(path.join(data, "proj-worker-scope-"));
  const loadTools = makeLoadTools(() => [writeDocument]);
  const allTools = [
    readFile, writeFile, editFile, runCommand, runPython, createArtifact, deployApp, todoWrite,
    readTerminal, listTerminals, listTerminalLogs, writeStdin, stopTerminal, readSavedToolResult,
    writeDocument, loadTools,
  ];
  const builtins = overrides["packages/tool-runtime/src/index.ts"];
  const saved = { ...builtins };
  const realMode = sandbox.sandboxInfo;
  try {
    builtins.findTool = (name) => allTools.find((t) => t.spec.name === name);
    builtins.toolSpecs = () => allTools.map((t) => t.spec);
    sandbox.sandboxInfo = () => ({ ...realMode(), mode: "seatbelt" });

    const worker = capabilityScope(
      { task: "开发模块", access: "workspace" },
      { workspace, disabled: {}, canEmitArtifact: true, projectWorker: true, canDelegate: true },
    );
    const allNames = worker.specs.map((s) => s.name);
    for (const parity of ["read_terminal", "list_terminals", "list_terminal_logs", "write_stdin", "stop_terminal", "read_tool_result", "load_tools", "delegate_tasks", "manage_agents"]) {
      assert.ok(allNames.includes(parity), `projectWorker should include ${parity}`);
    }
    // 初始工具面按需延迟：write_document 未触发关键词时不在初始列表，但出现在 deferredCatalog 中
    const initialNames = worker.toolsFor([]).map((s) => s.name);
    assert.ok(!initialNames.includes("write_document"));
    assert.match(worker.deferredCatalog, /write_document/);
    // 调用 load_tools 后，下一步自动出现完整说明书
    const afterLoadNames = worker.toolsFor([
      { toolCalls: [{ id: "lt1", name: "load_tools", arguments: JSON.stringify({ names: ["write_document"] }) }] },
    ]).map((s) => s.name);
    assert.ok(afterLoadNames.includes("write_document"));

    // 只读工作线程不得放通交互式终端写控制工具
    const roWorker = capabilityScope(
      { task: "纯调研", access: "readonly" },
      { workspace, disabled: {}, canEmitArtifact: true, projectWorker: true, canDelegate: false },
    );
    const roNames = roWorker.specs.map((s) => s.name);
    assert.ok(roNames.includes("read_terminal"));
    assert.ok(!roNames.includes("write_stdin"));
    assert.ok(!roNames.includes("stop_terminal"));
    assert.ok(!roNames.includes("delegate_tasks"));
  } finally {
    Object.assign(builtins, saved);
    sandbox.sandboxInfo = realMode;
  }
});

const { WorkflowEngine } = load("packages/subagent/subagent-orchestration/src/workflow-engine.ts");
const { listSubagentThreads } = load("packages/subagent/subagent-recovery/src/ownership-claim.ts");
const { runSubagentTask } = load("packages/subagent/subagent-child/src/child-runner.ts");
const { TaskWatchdog } = load("packages/subagent/subagent-contract/src/progress-blockers.ts");
const { store } = await import("../../../../tests/fixtures/agent-runtime.mjs");

test("项目线程续聊保留 workspace 可写权限，且 listSubagentThreads 透出二级 depth", async () => {
  const workspace = mkdtempSync(path.join(data, "proj-followup-"));
  const session = store.createSession("u", "续聊权限", undefined);
  const engine = new WorkflowEngine();
  const provider = { id: "mock", async *stream() { yield { type: "text", delta: "已完成" }; yield { type: "done" }; } };
  const baseCtx = { userId: "u", sessionId: session.id, workspace, provider, disabled: {}, session };

  // 项目线程初始创建 + 续聊 → 均保持 workspace
  const first = engine.start({ task: "初始开发" }, { ...baseCtx, projectWorker: true, depth: 0 }, { runId: "r-p1", inputId: "i-p1" });
  const settledFirst = await first.finished;
  assert.equal(settledFirst.contract.access, "workspace");

  const next = engine.continueTask("再加一个按钮", undefined, { ...baseCtx, projectWorker: true, depth: 0 }, { runId: "r-p2", inputId: "i-p2", retryOf: settledFirst.id });
  const settledNext = await next.finished;
  assert.equal(settledNext.contract.access, "workspace");

  // 非项目子 Agent 续聊仍收敛为 readonly
  const nonProj = engine.start({ task: "普通写文件", access: "workspace" }, { ...baseCtx, projectWorker: false, depth: 0 }, { runId: "r-n1", inputId: "i-n1" });
  const settledNonProj = await nonProj.finished;
  const nonProjFollow = engine.continueTask("解释刚才的改动", undefined, { ...baseCtx, projectWorker: false, depth: 0 }, { runId: "r-n2", inputId: "i-n2", retryOf: settledNonProj.id });
  const settledNonProjFollow = await nonProjFollow.finished;
  assert.equal(settledNonProjFollow.contract.access, "readonly");

  // 二级任务 depth=1 透出到 listSubagentThreads
  const nested = engine.start({ task: "二级任务" }, { ...baseCtx, projectWorker: true, depth: 1 }, { runId: "r-d1", inputId: "i-d1" });
  const settledNested = await nested.finished;
  const threads = listSubagentThreads({ userId: "u", sessionId: session.id });
  const foundNested = threads.find((t) => t.id === settledNested.id);
  assert.equal(foundNested?.depth, 1);
  const foundTop = threads.find((t) => t.id === settledNext.id);
  assert.equal(foundTop?.depth, undefined);

  await engine.close();
});

const { registerTask } = load("packages/subagent/subagent-recovery/src/ownership-claim.ts");

test("runSubagentTask 在结束前调用 drainDelegations 并合并二级产物与写入路径", async () => {
  const workspace = mkdtempSync(path.join(data, "proj-drain-"));
  const session = store.createSession("u", "drain测试");
  const provider = { id: "mock", async *stream() { yield { type: "text", delta: "主流程结束" }; yield { type: "done" }; } };
  const { record } = registerTask(
    { userId: "u", sessionId: session.id, workspace, provider, disabled: {}, session },
    { runId: "r-dr", inputId: "i-dr" },
    { task: "一级线程", access: "workspace" },
    "workspace",
    { steps: 8, tokens: 32_000, timeoutMs: 600_000, firstTokenTimeoutMs: 90_000, idleTimeoutMs: 45_000, toolCalls: 32 },
    "drain-test-key",
    "drain-fp",
  );

  let drained = false;
  const stop = new AbortController();
  const watchdog = new TaskWatchdog(10_000, stop);
  try {
    const scope = capabilityScope({ task: "一级线程", access: "workspace" }, { workspace, disabled: {}, projectWorker: true });
    const result = await runSubagentTask({
      record,
      ctx: {
        userId: "u", sessionId: session.id, workspace, provider, disabled: {}, session, projectWorker: true,
        drainDelegations: async () => {
          drained = true;
          return [{ taskId: "sub-2", status: "completed", writtenPaths: ["src/sub.ts"], artifactIds: ["art-sub"] }];
        },
      },
      scope,
      inherited: { evidence: [], excerpts: new Map(), text: "" },
      extraRules: "",
      signal: stop.signal,
      watchdog,
      chat: { messages: [{ id: record.id, role: "user", content: "一级线程", createdAt: Date.now() }], pending: [] },
      pendingApprovals: new Map(),
    });
    assert.equal(drained, true);
    assert.deepEqual(result.result?.writtenPaths, ["src/sub.ts"]);
    assert.deepEqual(result.result?.artifactIds, ["art-sub"]);
  } finally {
    watchdog.close();
  }
});

test("二级派生：静态写锁豁免直系祖先不自死锁，且权限/writeScope/readScope/hosts 严格收窄", async () => {
  const { WriteLockCoordinator } = load("packages/subagent/subagent-orchestration/src/write-lock.ts");
  const locks = new WriteLockCoordinator();
  const running = new Map();
  const owner = { userId: "u", sessionId: "s-lock" };
  running.set("p1", { userId: "u", sessionId: "s-lock", name: "一级线程", stop: new AbortController(), finished: Promise.resolve({}), writePaths: ["src/a.ts"] });
  running.set("c2", { userId: "u", sessionId: "s-lock", name: "二级子任务", parentTaskId: "p1", stop: new AbortController(), finished: Promise.resolve({}), writePaths: [] });
  running.set("peer", { userId: "u", sessionId: "s-lock", name: "平级线程", stop: new AbortController(), finished: Promise.resolve({}), writePaths: ["src/b.ts"] });

  // 二级子任务动态申请直系父任务 p1 静态声明的 src/a.ts 不自死锁，但仍受平级 peer 互斥约束
  const releaseA = locks.acquireChildWrite(running, owner, "c2", "二级子任务", "src/a.ts", false);
  releaseA();
  assert.throws(() => locks.acquireChildWrite(running, owner, "c2", "二级子任务", "src/b.ts", false), /已分配给/);
  // checkBatchWrites 同样豁免 parentTaskId=p1 的静态声明
  assert.doesNotThrow(() => locks.checkBatchWrites(running, owner, [{ created: true, record: { id: "c3" }, scope: { writablePaths: ["src/a.ts"] } }], undefined, "p1"));
  assert.throws(() => locks.checkBatchWrites(running, owner, [{ created: true, record: { id: "c3" }, scope: { writablePaths: ["src/b.ts"] } }], undefined, "p1"), /已分配给/);

  // 权限边界收窄
  const workspace = mkdtempSync(path.join(data, "scope-narrow-"));
  const session = store.createSession("u", "作用域收窄");
  const engine = new WorkflowEngine();
  const provider = { id: "mock", async *stream() { yield { type: "text", delta: "ok" }; yield { type: "done" }; } };
  const baseCtx = { userId: "u", sessionId: session.id, workspace, provider, disabled: {}, session, projectWorker: true, depth: 1 };

  // readonly 父任务禁止派生 workspace 二级子任务
  assert.throws(
    () => engine.start({ task: "写文件", access: "workspace" }, { ...baseCtx, parentScope: { access: "readonly" } }, { runId: "r-ro-esc", inputId: "i-ro-esc" }),
    /无权派生/,
  );

  // 限定 writeScope 的父任务禁止子任务越权扩大到工作区外目录
  assert.throws(
    () => engine.start({ task: "写后端", access: "workspace", writeScope: ["src/api"] }, { ...baseCtx, parentScope: { access: "workspace", writeScope: ["src/ui"] } }, { runId: "r-ws-esc", inputId: "i-ws-esc" }),
    /超出父任务 writeScope/,
  );

  // 限定 writeScope 的父任务派生省略 writeScope 的子任务时自动继承父 writeScope
  const inherited = engine.start({ task: "改按钮", access: "workspace" }, { ...baseCtx, parentScope: { access: "workspace", writeScope: ["src/ui"], readScope: ["src/ui", "docs"], hosts: ["example.com"] } }, { runId: "r-inh", inputId: "i-inh" });
  const settledInherited = await inherited.finished;
  assert.deepEqual(settledInherited.contract.writeScope, ["src/ui"]);
  assert.deepEqual(settledInherited.contract.readScope, ["src/ui", "docs"]);
  assert.deepEqual(settledInherited.contract.hosts, ["example.com"]);

  // 越权 hosts 拒绝
  assert.throws(
    () => engine.start({ task: "抓数据", hosts: ["evil.com"] }, { ...baseCtx, parentScope: { access: "workspace", hosts: ["example.com"] } }, { runId: "r-host-esc", inputId: "i-host-esc" }),
    /超出父任务 hosts/,
  );

  await engine.close();
});

test("runSubagentTask 的 drainDelegations 在二级异步失败时降级为 partial 并记录 unresolved，且在步数耗尽路径也会补收", async () => {
  const workspace = mkdtempSync(path.join(data, "proj-drain-fail-"));
  const session = store.createSession("u", "drain失败降级");
  const provider = { id: "mock", async *stream() { yield { type: "text", delta: "主流程完成" }; yield { type: "done" }; } };
  const { record } = registerTask(
    { userId: "u", sessionId: session.id, workspace, provider, disabled: {}, session },
    { runId: "r-df", inputId: "i-df" },
    { task: "一级线程", access: "workspace" },
    "workspace",
    { steps: 4, tokens: 32_000, timeoutMs: 600_000, firstTokenTimeoutMs: 90_000, idleTimeoutMs: 45_000, toolCalls: 8 },
    "drain-fail-key",
    "drain-fail-fp",
  );
  const stop = new AbortController();
  const watchdog = new TaskWatchdog(10_000, stop);
  try {
    const scope = capabilityScope({ task: "一级线程", access: "workspace" }, { workspace, disabled: {}, projectWorker: true });
    const res = await runSubagentTask({
      record,
      ctx: {
        userId: "u", sessionId: session.id, workspace, provider, disabled: {}, session, projectWorker: true,
        drainDelegations: async () => [{ taskId: "sub-fail", status: "failed", summary: "构建报错" }],
      },
      scope,
      inherited: { evidence: [], excerpts: new Map(), text: "" },
      extraRules: "",
      signal: stop.signal,
      watchdog,
      chat: { messages: [{ id: record.id, role: "user", content: "一级线程", createdAt: Date.now() }], pending: [] },
      pendingApprovals: new Map(),
    });
    assert.equal(res.status, "partial");
    assert.ok(res.result?.unresolved.some((line) => line.includes("sub-fail") && line.includes("failed")));
  } finally {
    watchdog.close();
  }

  // 异常退出路径（budget 耗尽 / blocked）也触发 drainDelegations
  const { record: record2 } = registerTask(
    { userId: "u", sessionId: session.id, workspace, provider, disabled: {}, session },
    { runId: "r-df2", inputId: "i-df2" },
    { task: "预算耗尽线程", access: "workspace" },
    "workspace",
    { steps: 4, tokens: 1, timeoutMs: 600_000, firstTokenTimeoutMs: 90_000, idleTimeoutMs: 45_000, toolCalls: 8 },
    "drain-blocked-key",
    "drain-blocked-fp",
  );
  let drainedOnBlocked = false;
  const stop2 = new AbortController();
  const watchdog2 = new TaskWatchdog(10_000, stop2);
  try {
    const scope = capabilityScope({ task: "预算耗尽线程", access: "workspace" }, { workspace, disabled: {}, projectWorker: true });
    const res2 = await runSubagentTask({
      record: record2,
      ctx: {
        userId: "u", sessionId: session.id, workspace, provider, disabled: {}, session, projectWorker: true,
        drainDelegations: async () => {
          drainedOnBlocked = true;
          return [{ taskId: "sub-orphan", status: "completed", writtenPaths: ["output/saved.txt"] }];
        },
      },
      scope,
      inherited: { evidence: [], excerpts: new Map(), text: "" },
      extraRules: "",
      signal: stop2.signal,
      watchdog: watchdog2,
      chat: { messages: [{ id: record2.id, role: "user", content: "预算耗尽线程", createdAt: Date.now() }], pending: [] },
      pendingApprovals: new Map(),
    });
    assert.equal(drainedOnBlocked, true);
    assert.deepEqual(res2.result?.writtenPaths, ["output/saved.txt"]);
  } finally {
    watchdog2.close();
  }
});

test("parseTaskContract 默认拒绝 commandApproval 防模型越权，仅 allowCommandApproval 时放行并校验", () => {
  assert.throws(
    () => parseTaskContract({ task: "试图自我提权", commandApproval: "auto" }),
    /不支持的子任务字段：commandApproval/,
  );
  const allowed = parseTaskContract({ task: "控制台指定", commandApproval: "auto" }, { allowCommandApproval: true });
  assert.equal(allowed.commandApproval, "auto");
  assert.throws(
    () => parseTaskContract({ task: "非法值", commandApproval: "turbo" }, { allowCommandApproval: true }),
    /commandApproval/,
  );
});
