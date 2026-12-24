import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, rm, writeFile as saveFile } from "node:fs/promises";
import path from "node:path";
import { agents, load, overrides, routeFixture, routeState, store } from "../../../tests/fixtures/agent-runtime.mjs";

const { SubagentOrchestrator, runSubagentTool } = load("packages/subagent/src/subagent.ts");
const { ParentDelegation } = load("packages/subagent/subagent-orchestration/src/delegation-policy.ts");
const {
  checkpointTask,
  getInterruptedWrite,
  getInterruptedWrites,
  getSubagentTask,
  listSubagentTasks,
  registerTask,
  settleTask,
} = load("packages/subagent/subagent-recovery/src/ownership-claim.ts");
const { emptyProgress } = load("packages/subagent/subagent-contract/src/progress-blockers.ts");
const { db } = load("packages/storage/src/db.ts");
const { budgetLimits } = load("packages/subagent/subagent-contract/src/role-budget.ts");
const { agentSessions } = load("packages/session/src/agent-session.ts");
const { openSessionWorkspace } = load("packages/workspace/src/session-workspace.ts");
const { hashFileBytes } = load("packages/workspace/src/file-fingerprint.ts");
const sandbox = load("packages/sandbox/src/sandbox.ts");
const { checkCommand, seatbeltProfile } = sandbox;
const { readFile: readTextTool, writeFile: writeTextTool, editFile: editTextTool } = load("packages/tools/src/files.ts");

const done = { type: "done", finishReason: "stop" };
const toolsDone = { type: "done", finishReason: "tool_calls" };
const call = (name, args, id = name) => ({ type: "tool_call", call: { id, name, arguments: JSON.stringify(args) } });
const jsonFence = (content) => {
  const m = content.match(/```json\n([\s\S]+?)\n```/);
  if (!m) throw new Error(`返回不含 JSON 围栏，实际内容：${content}`);
  return JSON.parse(m[1]);
};

function useTools(extra) {
  const registry = overrides["packages/tool-runtime/src/index.ts"];
  const saved = { ...registry };
  const byName = new Map(extra.map((t) => [t.spec.name, t]));
  registry.findTool = (name) => byName.get(name) ?? saved.findTool(name);
  registry.toolSpecs = () => [...saved.toolSpecs().filter(({ name }) => !byName.has(name)), ...extra.map(({ spec }) => spec)];
  return () => Object.assign(registry, saved);
}

const mkProvider = (turns) => {
  let i = 0;
  return {
    id: "round5-mock",
    async *stream() {
      for (const ev of turns[i++] ?? [{ type: "text", delta: "ok" }, done]) yield ev;
    },
  };
};

test("五轮回归 1：implementation 恢复后必须保留待验证状态，不能跳过测试直接 completed", async () => {
  let nextExitCode = 1;
  const terminal = {
    spec: {
      name: "run_command",
      description: "mock command runner",
      parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
    },
    async run() {
      return { content: JSON.stringify({ exitCode: nextExitCode, timedOut: false, output: nextExitCode === 0 ? "PASS" : "FAIL" }) };
    },
  };
  const savedSandbox = sandbox.sandboxInfo;
  sandbox.sandboxInfo = () => ({ ...savedSandbox(), mode: "seatbelt" });
  const restoreTools = useTools([readTextTool, writeTextTool, editTextTool, terminal]);
  const service = new SubagentOrchestrator();

  try {
    // 1a) T1 写文件且测试失败 -> T2 不跑测试直接收尾必须仍是 partial -> T3 跑通测试才 completed
    const s1 = store.createSession("u", undefined, undefined, true);
    const { workspace: ws1 } = openSessionWorkspace("u", s1.id);
    const ctx1 = { sessionId: s1.id, userId: "u", workspace: ws1, disabled: {}, confirm: async () => true };
    const parent1 = new ParentDelegation();
    const res1 = await runSubagentTool(
      call("delegate_tasks", {
        objective: "写代码并验证",
        reason: "执行验证",
        synthesis: "汇总",
        assignments: [{
          role: "implementation",
          task: "编写 out/code.js 并运行测试",
          plan: ["写入文件", "运行测试"],
          acceptance: ["代码已写入并验证"],
          writePaths: ["out/code.js"],
          tools: ["read_file", "write_file", "edit_file", "run_command"],
        }],
      }).call,
      {
        ...ctx1,
        provider: mkProvider([
          [call("write_file", { path: "out/code.js", content: "broken();" }, "w1"), toolsDone],
          [call("run_command", { command: "npm test" }, "cmd1"), toolsDone],
          [{ type: "text", delta: JSON.stringify({ summary: "测试失败", checks: [{ index: 1, met: true, evidenceIds: ["E1.1"] }], unresolved: [] }) }, done],
          [{ type: "text", delta: JSON.stringify({ summary: "测试失败", checks: [{ index: 1, met: true, evidenceIds: ["E1.1"] }], unresolved: ["测试挂了"] }) }, done],
        ]),
        orchestrator: service,
        origin: { runId: "r1", inputId: "in1", parentCallId: "p1" },
        parent: parent1,
      },
    );
    const t1 = jsonFence(res1.content).results[0];
    assert.equal(t1.status, "partial");
    assert.deepEqual(t1.writtenPaths, ["out/code.js"]);

    const parent2 = new ParentDelegation();
    const res2 = await runSubagentTool(
      call("recover_subagent_tasks", { taskIds: [t1.taskId] }).call,
      {
        ...ctx1,
        provider: mkProvider([
          [{ type: "text", delta: JSON.stringify({ summary: "未测直接宣称完成", checks: [{ index: 1, met: true, evidenceIds: ["E1.1"] }], unresolved: [] }) }, done],
        ]),
        orchestrator: service,
        origin: { runId: "r2", inputId: "in2", parentCallId: "p2" },
        interruptedInputId: "in1",
        parent: parent2,
      },
    );
    const t2 = jsonFence(res2.content).results[0];
    assert.equal(t2.status, "partial", "前次测试失败的恢复分支未重测绝不能直接 completed");
    assert.equal(t2.verification, undefined);

    nextExitCode = 0;
    const parent3 = new ParentDelegation();
    const res3 = await runSubagentTool(
      call("recover_subagent_tasks", { taskIds: [t1.taskId] }).call,
      {
        ...ctx1,
        provider: mkProvider([
          [call("run_command", { command: "npm test" }, "cmd2"), toolsDone],
          [{ type: "text", delta: JSON.stringify({ summary: "测试通过", checks: [{ index: 1, met: true, evidenceIds: ["E1.1"] }], unresolved: [] }) }, done],
        ]),
        orchestrator: service,
        origin: { runId: "r3", inputId: "in3", parentCallId: "p3" },
        interruptedInputId: "in1",
        parent: parent3,
      },
    );
    const t3 = jsonFence(res3.content).results[0];
    assert.equal(t3.status, "completed");
    assert.equal(t3.verification?.[0]?.exitCode, 0);

    // 1b) 写入后未运行任何测试便中断 -> 恢复后不跑测试同样必须停在 partial
    const s2 = store.createSession("u", undefined, undefined, true);
    const { workspace: ws2 } = openSessionWorkspace("u", s2.id);
    const owner2 = { sessionId: s2.id, userId: "u" };
    const origin2 = { runId: "r2-old", inputId: "in2-old", parentCallId: "p2-old" };
    store.beginTurn(s2, { id: origin2.inputId, role: "user", content: "写文件", createdAt: 1 }, undefined, origin2.runId);
    const diskBytes = Buffer.from("console.log(1);\n");
    await mkdir(path.join(ws2, "out"), { recursive: true });
    await saveFile(path.join(ws2, "out/untested.js"), diskBytes);
    const { record: untested } = registerTask(
      owner2,
      origin2,
      { role: "implementation", task: "写 out/untested.js 并测试", writePaths: ["out/untested.js"], tools: ["write_file", "run_command"], plan: ["写", "测"], acceptance: ["已验证"] },
      "implementation",
      budgetLimits("implementation", {}, 128_000),
      "k-untested",
      "fp-untested",
    );
    assert.ok(checkpointTask(owner2, untested.id, {
      progress: { ...emptyProgress(), steps: 1, toolCalls: 1 },
      evidence: [{ id: "E1.1", kind: "tool", source: "out/untested.js", tool: "write_file" }],
      messages: [
        { id: untested.id, role: "user", content: "写 out/untested.js 并测试", createdAt: 1 },
        { id: "m-tool", role: "tool", toolCallId: "w", content: "[E1.1]\n{\"path\":\"out/untested.js\"}", status: "ok", createdAt: 2 },
      ],
      writtenPaths: ["out/untested.js"],
      fileWrites: [{ path: "out/untested.js", beforeHash: null, expectedHash: hashFileBytes(diskBytes) }],
    }));
    db().prepare("UPDATE subagent_tasks SET executor='dead-worker' WHERE id=?").run(untested.id);
    const p2b = new ParentDelegation();
    const r2b = await runSubagentTool(
      call("recover_subagent_tasks", { taskIds: [untested.id] }).call,
      {
        ...owner2,
        workspace: ws2,
        disabled: {},
        confirm: async () => true,
        provider: mkProvider([
          [{ type: "text", delta: JSON.stringify({ summary: "直接完成", checks: [{ index: 1, met: true, evidenceIds: ["E1.1"] }], unresolved: [] }) }, done],
          [{ type: "text", delta: JSON.stringify({ summary: "直接完成", checks: [{ index: 1, met: true, evidenceIds: ["E1.1"] }], unresolved: [] }) }, done],
          [{ type: "text", delta: JSON.stringify({ summary: "直接完成", checks: [{ index: 1, met: true, evidenceIds: ["E1.1"] }], unresolved: [] }) }, done],
        ]),
        orchestrator: service,
        origin: { runId: "r2-new", inputId: "in2-new", parentCallId: "p2-new" },
        interruptedInputId: origin2.inputId,
        parent: p2b,
      },
    );
    const rec2b = jsonFence(r2b.content).results[0];
    assert.equal(rec2b.status, "partial");
    assert.match(rec2b.blockers?.[0]?.detail ?? "", /尚未运行可用的测试或验证/);

    // 1c) 测试通过后再次编辑文件并中断 -> 恢复后未复测必须仍是 partial
    const s3 = store.createSession("u", undefined, undefined, true);
    const { workspace: ws3 } = openSessionWorkspace("u", s3.id);
    const ctx3 = { sessionId: s3.id, userId: "u", workspace: ws3, disabled: {}, confirm: async () => true };
    const p3a = new ParentDelegation();
    nextExitCode = 0;
    const res3a = await runSubagentTool(
      call("delegate_tasks", {
        objective: "写、测、再改",
        reason: "执行",
        synthesis: "汇总",
        assignments: [{
          role: "implementation",
          task: "写 out/reedit.js，先测过再改动",
          plan: ["写", "测", "再改"],
          acceptance: ["已验证"],
          writePaths: ["out/reedit.js"],
          tools: ["read_file", "write_file", "edit_file", "run_command"],
        }],
      }).call,
      {
        ...ctx3,
        provider: mkProvider([
          [call("write_file", { path: "out/reedit.js", content: "v1();" }, "w1"), toolsDone],
          [call("run_command", { command: "npm test" }, "cmd1"), toolsDone],
          [call("edit_file", { path: "out/reedit.js", old_string: "v1();", new_string: "v2();" }, "e1"), toolsDone],
          [{ type: "text", delta: JSON.stringify({ summary: "未复测", checks: [{ index: 1, met: true, evidenceIds: ["E1.1"] }], unresolved: ["待复测"] }) }, done],
        ]),
        orchestrator: service,
        origin: { runId: "r3a", inputId: "in3a", parentCallId: "p3a" },
        parent: p3a,
      },
    );
    const t3a = jsonFence(res3a.content).results[0];
    assert.equal(t3a.status, "partial");
    const p3b = new ParentDelegation();
    const res3b = await runSubagentTool(
      call("recover_subagent_tasks", { taskIds: [t3a.taskId] }).call,
      {
        ...ctx3,
        provider: mkProvider([[{ type: "text", delta: JSON.stringify({ summary: "跳过复测", checks: [{ index: 1, met: true, evidenceIds: ["E1.1"] }], unresolved: [] }) }, done]]),
        orchestrator: service,
        origin: { runId: "r3b", inputId: "in3b", parentCallId: "p3b" },
        interruptedInputId: "in3a",
        parent: p3b,
      },
    );
    assert.equal(jsonFence(res3b.content).results[0].status, "partial");

    await Promise.all([parent1.close(), parent2.close(), parent3.close(), p2b.close(), p3a.close(), p3b.close()]);
  } finally {
    sandbox.sandboxInfo = savedSandbox;
    restoreTools();
    await service.close();
  }
});

test("五轮回归 2：同一父轮内上游恢复再次失败后，预检与实际恢复入口口径一致且拒绝启动注定阻塞的下游", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u", undefined, undefined, true);
  const { workspace } = openSessionWorkspace("u", session.id);
  const owner = { sessionId: session.id, userId: "u" };
  const ctx = { ...owner, workspace, disabled: {}, confirm: async () => true };
  const parent1 = new ParentDelegation();
  const parent2 = new ParentDelegation();
  try {
    const planRes = await runSubagentTool(
      call("delegate_tasks", {
        objective: "A 后 B",
        reason: "DAG",
        synthesis: "汇总",
        assignments: [
          { taskKey: "a", role: "research", task: "调研 A", plan: ["查"], acceptance: ["有结果"], factKeys: ["k:a"] },
          { taskKey: "b", dependsOn: ["a"], role: "research", task: "调研 B", plan: ["查"], acceptance: ["有结果"], factKeys: ["k:b"] },
        ],
      }).call,
      {
        ...ctx,
        provider: mkProvider([[{ type: "text", delta: "" }, done]]),
        orchestrator: service,
        origin: { runId: "r1", inputId: "ib1", parentCallId: "p1" },
        parent: parent1,
      },
    );
    const items = jsonFence(planRes.content).results;
    const a1Id = items.find((x) => x.taskKey === "a").taskId;
    const b1Id = items.find((x) => x.taskKey === "b").taskId;

    // 新父轮 ib2 先恢复 A -> 再次失败
    const recA = await runSubagentTool(
      call("recover_subagent_tasks", { taskIds: [a1Id] }).call,
      {
        ...ctx,
        provider: mkProvider([[{ type: "text", delta: "" }, done]]),
        orchestrator: service,
        origin: { runId: "r2", inputId: "ib2", parentCallId: "p2" },
        interruptedInputId: "ib1",
        parent: parent2,
      },
    );
    assert.equal(jsonFence(recA.content).results[0].status, "failed");

    // 同轮无参预检：A 和 B 都必须报告 canRecover=false
    const precheck = await runSubagentTool(
      call("recover_subagent_tasks", {}).call,
      {
        ...ctx,
        provider: mkProvider([]),
        orchestrator: service,
        origin: { runId: "r2", inputId: "ib2", parentCallId: "p3" },
        interruptedInputId: "ib1",
        parent: parent2,
      },
    );
    const preRows = jsonFence(precheck.content).results;
    assert.equal(preRows.find((x) => x.taskKey === "a").canRecover, false);
    assert.equal(preRows.find((x) => x.taskKey === "b").canRecover, false);

    // 同轮再调 recover_subagent_tasks([a1Id]) 或 [b1Id] 都应直接被 409 拦截，且不会落库新的 B2 blocked 行
    const countBefore = listSubagentTasks(owner).length;
    const retryA = await runSubagentTool(
      call("recover_subagent_tasks", { taskIds: [a1Id] }).call,
      {
        ...ctx,
        provider: mkProvider([]),
        orchestrator: service,
        origin: { runId: "r2", inputId: "ib2", parentCallId: "p4" },
        interruptedInputId: "ib1",
        parent: parent2,
      },
    );
    assert.equal(retryA.isError, true);
    assert.match(retryA.content, /同一父轮重复恢复/);

    const retryB = await runSubagentTool(
      call("recover_subagent_tasks", { taskIds: [b1Id] }).call,
      {
        ...ctx,
        provider: mkProvider([[{ type: "text", delta: "不应执行" }, done]]),
        orchestrator: service,
        origin: { runId: "r2", inputId: "ib2", parentCallId: "p5" },
        interruptedInputId: "ib1",
        parent: parent2,
      },
    );
    assert.equal(retryB.isError, true);
    assert.match(retryB.content, /同一父轮重复恢复/);
    assert.equal(listSubagentTasks(owner).length, countBefore);
  } finally {
    await parent1.close();
    await parent2.close();
    await service.close();
  }
});

test("五轮回归 3：续聊 readPath 读取尚未创建的 readOnlyFiles 返回相对路径缺失提示且不泄露宿主机路径", async () => {
  const restoreTools = useTools([readTextTool, writeTextTool, editTextTool]);
  const service = new SubagentOrchestrator();
  const session = store.createSession("u", undefined, undefined, true);
  const { workspace } = openSessionWorkspace("u", session.id);
  const ctx = { sessionId: session.id, userId: "u", workspace, disabled: {}, confirm: async () => true };
  const parent = new ParentDelegation();
  try {
    const planRes = await runSubagentTool(
      call("delegate_tasks", {
        objective: "写文件",
        reason: "测试缺省文件续聊",
        synthesis: "汇总",
        assignments: [{
          role: "implementation",
          task: "创建 out/not-created.txt",
          plan: ["写入"],
          acceptance: ["写入完成"],
          writePaths: ["out/not-created.txt", "out/dir-entry"],
          tools: ["read_file", "write_file"],
        }],
      }).call,
      {
        ...ctx,
        provider: mkProvider([[{ type: "text", delta: "" }, done]]),
        orchestrator: service,
        origin: { runId: "r1", inputId: "i1", parentCallId: "p1" },
        parent,
      },
    );
    const t1Id = jsonFence(planRes.content).results[0].taskId;
    await mkdir(path.join(workspace, "out/dir-entry"), { recursive: true });

    const followup = await service.continueTask(
      "尝试读取这两个目标",
      undefined,
      {
        ...ctx,
        provider: mkProvider([
          [call("read_file", { path: "out/not-created.txt" }, "r1"), call("read_file", { path: "out/dir-entry" }, "r2"), toolsDone],
          [{ type: "text", delta: "已检查" }, done],
        ]),
      },
      { runId: "r2", inputId: "i2", retryOf: t1Id },
    ).finished;

    const toolMsgs = (followup.messages ?? []).filter((m) => m.role === "tool");
    const missingMsg = toolMsgs.find((m) => m.toolCallId === "r1");
    assert.ok(missingMsg);
    assert.notEqual(missingMsg.status, "denied", "尚未创建的可写文件不应误报为权限越权");
    assert.notEqual(missingMsg.errorKind, "blocked");
    assert.match(missingMsg.content, /文件不存在：out\/not-created\.txt/);
    assert.equal(missingMsg.content.includes(workspace), false, "错误信息不能泄露宿主机绝对路径");

    const dirMsg = toolMsgs.find((m) => m.toolCallId === "r2");
    assert.ok(dirMsg);
    assert.equal(dirMsg.status, "denied");
    assert.match(dirMsg.content, /超出此子任务的读取范围/);
  } finally {
    await parent.close();
    restoreTools();
    await service.close();
  }
});

test("五轮回归 4：微调以 failed / blocked 结算时 getInterruptedWrite 与详情接口 revisionVerification 保持一致", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u", undefined, undefined, true);
  const owner = { sessionId: session.id, userId: "u" };
  const { workspace } = openSessionWorkspace("u", session.id);
  const runtime = { agents, agentSessions, subagents: service, models: () => routeState.provider };
  routeFixture(runtime);
  const { GET } = load("apps/server/src/routes/api/sessions/[id]/agent/subagents/route.ts");
  const routeCtx = { runtime, params: Promise.resolve({ id: session.id }) };

  try {
    for (const terminalStatus of ["failed", "blocked"]) {
      const content = Buffer.from(`expected-${terminalStatus}`);
      const filePath = `rev-${terminalStatus}.txt`;
      await saveFile(path.join(workspace, filePath), content);
      const { record } = registerTask(
        owner,
        { runId: `r-${terminalStatus}`, inputId: `i-${terminalStatus}` },
        { task: "微调文件", role: "research" },
        "research",
        budgetLimits("research", {}, 128_000),
        `rev-${terminalStatus}`,
        `fp-${terminalStatus}`,
        undefined,
        { mode: "revision", revisionPath: filePath },
      );
      const write = { path: filePath, beforeHash: null, expectedHash: hashFileBytes(content) };
      assert.ok(settleTask(owner, record.id, {
        status: terminalStatus,
        summary: "结算失败",
        evidence: [],
        acceptance: [],
        unresolved: [],
        facts: [],
        progress: emptyProgress(),
      }, [], { fileWrite: write, fileWrites: [write] }));

      assert.deepEqual(getInterruptedWrite(owner, record.id), write);
      assert.deepEqual(getInterruptedWrites(owner, record.id), [write]);
      const res = await GET(new Request(`http://localhost/subagents?taskId=${record.id}`), routeCtx);
      assert.equal(res.status, 200);
      const { task } = await res.json();
      assert.deepEqual(task.revisionVerification, { path: filePath, status: "matches-expected" });
      assert.deepEqual(task.writeVerifications, [{ path: filePath, status: "matches-expected" }]);
    }
  } finally {
    await service.close();
  }
});

test("五轮回归 5：sandbox checkCommand 与 seatbeltProfile 同步拦截至四轮新增的敏感凭据路径", () => {
  for (const cmd of [
    "cat .npmrc",
    "cat sub/.npmrc",
    "head .pypirc",
    "cat .git-credentials",
    "cat .netrc",
    "cat id_ed25519",
    "cat .git/config",
  ]) {
    assert.ok(checkCommand(cmd, "/tmp/ws", "/tmp/ws"), `命令 "${cmd}" 应被敏感路径检查拦截`);
  }
  assert.equal(checkCommand("git status", "/tmp/ws", "/tmp/ws"), null);
  assert.equal(checkCommand("cat .env.example", "/tmp/ws", "/tmp/ws"), null);
  assert.equal(checkCommand("cat .gitignore", "/tmp/ws", "/tmp/ws"), null);

  const profile = seatbeltProfile("/tmp/ws", { mode: "seatbelt", isolated: true, network: false, dirs: [], warnings: [] }, false);
  for (const name of ["npmrc", "pypirc", "git-credentials", "netrc"]) {
    assert.ok(profile.includes(name), `seatbeltProfile 应包含 ${name} 拦截规则`);
  }
  assert.equal(profile.includes("/\\.git(/|$)"), false, "seatbeltProfile 不应整体封锁 .git 影响正常 git 命令");
});

test("五轮回归 6：implementation 经历单文件微调后再发起普通续聊，保留原 paths、contextFiles 与全部 writePaths 只读权限", async () => {
  const restoreTools = useTools([readTextTool, writeTextTool, editTextTool]);
  const service = new SubagentOrchestrator();
  const session = store.createSession("u", undefined, undefined, true);
  const { workspace } = openSessionWorkspace("u", session.id);
  const ctx = { sessionId: session.id, userId: "u", workspace, disabled: {}, confirm: async () => true };
  const parent = new ParentDelegation();

  try {
    await mkdir(path.join(workspace, "src"), { recursive: true });
    await mkdir(path.join(workspace, "other"), { recursive: true });
    await saveFile(path.join(workspace, "src/spec.md"), "SPEC-OK");
    await saveFile(path.join(workspace, "other/secret.txt"), "OUT-OF-SCOPE");

    const planRes = await runSubagentTool(
      call("delegate_tasks", {
        objective: "写两份文件",
        reason: "测试微调后还原只读范围",
        synthesis: "汇总",
        assignments: [{
          role: "implementation",
          task: "写入 out/a.txt 和 out/b.txt",
          plan: ["写入两文件"],
          acceptance: ["写入完成"],
          paths: ["src"],
          contextFiles: ["src/spec.md"],
          writePaths: ["out/a.txt", "out/b.txt"],
          tools: ["read_file", "write_file", "edit_file"],
        }],
      }).call,
      {
        ...ctx,
        provider: mkProvider([
          [call("write_file", { path: "out/a.txt", content: "AAA" }, "w1"), call("write_file", { path: "out/b.txt", content: "BBB" }, "w2"), toolsDone],
          [{ type: "text", delta: JSON.stringify({ summary: "写完", checks: [{ index: 1, met: true, evidenceIds: ["E1.1"] }], unresolved: [] }) }, done],
        ]),
        orchestrator: service,
        origin: { runId: "r1", inputId: "i1", parentCallId: "p1" },
        parent,
      },
    );
    const t1Id = jsonFence(planRes.content).results[0].taskId;

    // 1) 微调 out/a.txt（T2）：仍须严格单文件隔离，不可读取 src/spec.md 或 out/b.txt
    const t2 = await service.continueTask(
      "微调 a 并尝试越界读 b 和 spec",
      "out/a.txt",
      {
        ...ctx,
        provider: mkProvider([
          [
            call("read_file", { path: "src/spec.md" }, "rev-spec"),
            call("read_file", { path: "out/b.txt" }, "rev-b"),
            call("edit_file", { path: "out/a.txt", old_string: "AAA", new_string: "AAA-V2" }, "rev-edit"),
            toolsDone,
          ],
          [{ type: "text", delta: "已微调 a" }, done],
        ]),
      },
      { runId: "r2", inputId: "i2", retryOf: t1Id },
    ).finished;
    assert.equal(t2.status, "partial");
    const t2Msgs = (t2.messages ?? []).filter((m) => m.role === "tool");
    assert.equal(t2Msgs.find((m) => m.toolCallId === "rev-spec")?.status, "denied");
    assert.equal(t2Msgs.find((m) => m.toolCallId === "rev-b")?.status, "denied");
    assert.equal(t2Msgs.find((m) => m.toolCallId === "rev-edit")?.status, "ok");

    // 2) 从 T2 发起普通只读续聊（T3）：还原原 paths、contextFiles 与所有 writePaths 只读权限，仍拒绝写操作与范围外读取
    const t3 = await service.continueTask(
      "复查 spec、a、b，并尝试越界读和写入",
      undefined,
      {
        ...ctx,
        provider: mkProvider([
          [
            call("read_file", { path: "src/spec.md" }, "fol-spec"),
            call("read_file", { path: "out/a.txt" }, "fol-a"),
            call("read_file", { path: "out/b.txt" }, "fol-b"),
            call("read_file", { path: "other/secret.txt" }, "fol-secret"),
            call("write_file", { path: "out/a.txt", content: "HACK" }, "fol-write"),
            toolsDone,
          ],
          [{ type: "text", delta: "复查完成" }, done],
        ]),
      },
      { runId: "r3", inputId: "i3", retryOf: t2.id },
    ).finished;
    assert.equal(t3.status, "partial");
    const t3Msgs = (t3.messages ?? []).filter((m) => m.role === "tool");
    assert.equal(t3Msgs.find((m) => m.toolCallId === "fol-spec")?.status, "ok");
    assert.equal(t3Msgs.find((m) => m.toolCallId === "fol-a")?.status, "ok");
    assert.equal(t3Msgs.find((m) => m.toolCallId === "fol-b")?.status, "ok");
    assert.equal(t3Msgs.find((m) => m.toolCallId === "fol-secret")?.status, "denied");
    assert.equal(t3Msgs.find((m) => m.toolCallId === "fol-write")?.status, "denied");

    // 只做合法读取时可以完整结算，并确认上一轮被拒绝的写入没有改变文件。
    const t4 = await service.continueTask("仅复查微调内容", undefined, {
      ...ctx, provider: mkProvider([
        [call("read_file", { path: "out/a.txt" }, "check-a"), toolsDone],
        [{ type: "text", delta: "已复查" }, done],
      ]),
    }, { runId: "r4", inputId: "i4", retryOf: t3.id }).finished;
    assert.equal(t4.status, "completed");
    assert.match(t4.messages.find((m) => m.toolCallId === "check-a").content, /AAA-V2/);

    // 验证 T1 原始记录仍可读且未被破坏
    assert.equal(getSubagentTask({ sessionId: session.id, userId: "u" }, t1Id)?.status, "completed");
  } finally {
    await parent.close();
    restoreTools();
    await service.close();
  }
});
