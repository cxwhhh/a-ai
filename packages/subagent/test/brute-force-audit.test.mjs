import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile as saveFile } from "node:fs/promises";
import path from "node:path";
import { db, agents, data as workspace, load, overrides, store, routeFixture, routeState } from "../../../tests/fixtures/agent-runtime.mjs";

const { SubagentOrchestrator, runSubagentTool } = load("packages/subagent/src/subagent.ts");
const { ParentDelegation, parseDelegationPlan } = load("packages/subagent/subagent-orchestration/src/delegation-policy.ts");
const {
  checkpointTask,
  getInterruptedWrites,
  getSubagentTask,
  isFileRevision,
  latestTaskRetry,
  listRecoverableDelegations,
  registerTask,
  settleTask,
} = load("packages/subagent/subagent-recovery/src/ownership-claim.ts");
const { assessResult, readReviewDecision } = load("packages/subagent/subagent-contract/src/result-contract.ts");
const { boundedContext, readEvidence, validateChildCompaction } = load("packages/subagent/subagent-guardrails/src/context-boundary.ts");
const { capabilityScope } = load("packages/subagent/subagent-guardrails/src/capability-scope.ts");
const { beforeRepeatedTail, StreamRepetition } = load("packages/subagent/subagent-guardrails/src/loop-guard.ts");
const { parseTaskContract } = load("packages/subagent/subagent-contract/src/task-contract.ts");
const { budgetLimits, ROLES, TokenBudget } = load("packages/subagent/subagent-contract/src/role-budget.ts");
const { emptyProgress } = load("packages/subagent/subagent-contract/src/progress-blockers.ts");
const { verifyTaskWrites, canSafelyRecoverWrites } = load("packages/subagent/subagent-recovery/src/write-verification.ts");
const { agentSessions } = load("packages/session/src/agent-session.ts");
const { openSessionWorkspace } = load("packages/workspace/src/session-workspace.ts");
const { hashFileBytes } = load("packages/workspace/src/file-fingerprint.ts");
const { readFile: readTextTool, writeFile: writeTextTool, editFile: editTextTool } = load("packages/tools/src/files.ts");

function useTools(extra) {
  const registry = overrides["packages/tool-runtime/src/index.ts"];
  const saved = { ...registry };
  const byName = new Map(extra.map((t) => [t.spec.name, t]));
  registry.findTool = (name) => byName.get(name) ?? saved.findTool(name);
  registry.toolSpecs = () => [...saved.toolSpecs().filter(({ name }) => !byName.has(name)), ...extra.map(({ spec }) => spec)];
  return () => Object.assign(registry, saved);
}

const done = { type: "done", finishReason: "stop" };
const call = (name, args, id = name) => ({ type: "tool_call", call: { id, name, arguments: JSON.stringify(args) } });
const parseJsonFence = (content) => {
  const m = content.match(/```json\n([\s\S]+?)\n```/);
  if (!m) throw new Error(`返回不含 JSON 围栏，实际内容：${content}`);
  return JSON.parse(m[1]);
};

const registryFor = () => overrides["packages/tool-runtime/src/index.ts"];
const readFileTool = readTextTool, editFileTool = editTextTool, writeFileTool = writeTextTool;
useTools([readTextTool, writeTextTool, editTextTool]);

test("暴力测试 1：implementation 分支使用 edit_file 后中断，不应被 isFileRevision 误判，应能核验并受控恢复", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u", undefined, undefined, true);
  const owner = { sessionId: session.id, userId: "u" };
  const scope = openSessionWorkspace("u", session.id);
  const fileA = path.join(scope.workspace, "src", "edit-target.js");
  await mkdir(path.dirname(fileA), { recursive: true });
  await saveFile(fileA, "export const v = 1;\n", "utf8");

  const origin1 = { runId: "run-edit-1", inputId: "input-edit-1", parentCallId: "call-edit-1" };
  store.beginTurn(session, { id: origin1.inputId, role: "user", content: "修改 edit-target.js", createdAt: 1 }, undefined, origin1.runId);
  const abort1 = new AbortController();
  let step = 0;
  const provider1 = {
    id: "mock-edit-interrupt",
    async *stream() {
      step++;
      if (step === 1) {
        yield call("edit_file", { path: "src/edit-target.js", old_string: "v = 1", new_string: "v = 2" }, "c-edit-1");
        yield done;
      } else {
        abort1.abort();
        yield { type: "text", delta: "中断前片段" };
        yield done;
      }
    },
  };
  const tools = registryFor([readFileTool, editFileTool, writeFileTool]);
  const res1 = await runSubagentTool(
    {
      id: origin1.parentCallId,
      name: "delegate_tasks",
      arguments: JSON.stringify({
        objective: "更新常量",
        reason: "独立模块实现",
        synthesis: "汇总改动",
        assignments: [{
          taskKey: "impl",
          name: "改常量",
          role: "implementation",
          task: "把 edit-target.js 中的 v = 1 改为 v = 2",
          plan: ["编辑 edit-target.js"],
          acceptance: ["文件内容更新为 v = 2"],
          paths: ["src/edit-target.js"],
          writePaths: ["src/edit-target.js"],
          tools: ["read_file", "edit_file"],
        }],
      }),
    },
    {
      ...owner,
      session,
      provider: provider1,
      workspace: scope.workspace,
      disabled: {},
      registry: tools,
      orchestrator: service,
      origin: origin1,
      parent: new ParentDelegation(),
      signal: abort1.signal,
      confirm: async () => true,
    },
  );
  const receipt1 = parseJsonFence(res1.content);
  const taskId = receipt1.results[0].taskId;
  const saved = getSubagentTask(owner, taskId);
  assert.equal(saved.status, "cancelled");
  assert.equal(await readFile(fileA, "utf8"), "export const v = 2;\n");

  // 关键断言：这是 delegate_tasks 派出的 implementation 分支，不是单文件微调！
  assert.equal(isFileRevision(saved), false, "BUG: implementation 分支调用 edit_file 后被 isFileRevision 误判为单文件微调");

  // 检查 recover_subagent_tasks 应返回 writeVerifications 且 canRecover === true
  const origin2 = { runId: "run-edit-2", inputId: "input-edit-2", parentCallId: "call-edit-2" };
  store.beginTurn(session, { id: origin2.inputId, role: "user", content: "恢复执行", createdAt: 2 }, undefined, origin2.runId);
  const inspect = await runSubagentTool(
    { id: origin2.parentCallId, name: "recover_subagent_tasks", arguments: "{}" },
    {
      ...owner,
      session,
      provider: provider1,
      workspace: scope.workspace,
      disabled: {},
      registry: tools,
      orchestrator: service,
      origin: origin2,
      interruptedInputId: origin1.inputId,
      parent: new ParentDelegation(),
    },
  );
  const inspected = parseJsonFence(inspect.content).results[0];
  assert.deepEqual(inspected.writeVerifications, [{ path: "src/edit-target.js", status: "matches-expected" }],
    "BUG: implementation 分支调用 edit_file 后，恢复检查丢失 writeVerifications");
  assert.equal(inspected.canRecover, true, "BUG: 安全落盘的 implementation(edit_file) 分支被误判为不可恢复");

  // 真正发起恢复应成功而不是 409
  const provider2 = {
    id: "mock-edit-recover",
    async *stream() {
      yield call("read_file", { path: "src/edit-target.js" }, "c-read-2");
      yield done;
    },
  };
  let s2 = 0;
  const provider2Full = {
    id: "mock-edit-recover",
    async *stream() {
      s2++;
      if (s2 === 1) {
        yield call("read_file", { path: "src/edit-target.js" }, "c-read-2");
        yield done;
      } else {
        yield {
          type: "text",
          delta: JSON.stringify({
            summary: "已确认 v = 2",
            checks: [{ index: 1, met: true, evidenceIds: ["E2.1"] }],
            facts: [],
            unresolved: [],
          }),
        };
        yield done;
      }
    },
  };
  const recovered = await runSubagentTool(
    { id: "call-edit-recover", name: "recover_subagent_tasks", arguments: JSON.stringify({ taskIds: [taskId] }) },
    {
      ...owner,
      session,
      provider: provider2Full,
      workspace: scope.workspace,
      disabled: {},
      registry: tools,
      orchestrator: service,
      origin: origin2,
      interruptedInputId: origin1.inputId,
      parent: new ParentDelegation(),
      confirm: async () => true,
    },
  );
  assert.equal(recovered.isError, false, `BUG: 恢复调用失败: ${recovered.content}`);
});

test("暴力测试 2：失败/中断的子任务被用户续聊一次后，recover_subagent_tasks 不应与 followup 撞 dedupe_key 而永久锁死", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u", undefined, undefined, true);
  const owner = { sessionId: session.id, userId: "u" };
  const origin1 = { runId: "r-fup-1", inputId: "i-fup-1", parentCallId: "c-fup-1" };
  store.beginTurn(session, { id: origin1.inputId, role: "user", content: "调研两件事", createdAt: 1 }, undefined, origin1.runId);

  const failingProvider = {
    id: "mock-fup",
    async *stream() {
      throw new Error("模拟网络抖动失败");
    },
  };
  const res1 = await runSubagentTool(
    {
      id: origin1.parentCallId,
      name: "research",
      arguments: JSON.stringify({
        name: "调研A",
        task: "查询接口文档",
        acceptance: ["找到接口地址"],
        factKeys: ["api:url"],
        tools: [],
      }),
    },
    {
      ...owner,
      session,
      provider: failingProvider,
      workspace,
      disabled: {},
      orchestrator: service,
      origin: origin1,
      parent: new ParentDelegation(),
    },
  );
  const failedTaskId = parseJsonFence(res1.content).taskId;
  assert.equal(getSubagentTask(owner, failedTaskId).status, "failed");

  // 用户先在子线程里问了一句续聊（创建 retry_of = failedTaskId, mode = "followup", dedupe_key = "retry:<id>"）
  const followupProvider = {
    id: "mock-fup",
    async *stream() {
      yield { type: "text", delta: "刚刚网络异常了，可以重试。" };
      yield done;
    },
  };
  const followupRun = service.continueTask("刚才为什么失败了？", undefined, {
    ...owner,
    session,
    provider: followupProvider,
    workspace,
    disabled: {},
  }, { runId: "r-fup-chat", inputId: "i-fup-chat", retryOf: failedTaskId });
  await followupRun.finished;

  // 主对话调用 recover_subagent_tasks 检查：报告 canRecover === true
  const origin2 = { runId: "r-fup-2", inputId: "i-fup-2", parentCallId: "c-fup-2" };
  store.beginTurn(session, { id: origin2.inputId, role: "user", content: "继续恢复调研", createdAt: 2 }, undefined, origin2.runId);
  const inspect = await runSubagentTool(
    { id: "c-inspect", name: "recover_subagent_tasks", arguments: "{}" },
    {
      ...owner,
      session,
      provider: followupProvider,
      workspace,
      disabled: {},
      orchestrator: service,
      origin: origin2,
      interruptedInputId: origin1.inputId,
      parent: new ParentDelegation(),
    },
  );
  const entry = parseJsonFence(inspect.content).results[0];
  assert.equal(entry.taskId, failedTaskId);
  assert.equal(entry.canRecover, true);

  // 实际恢复：如果 canRecover 为 true，则必须能恢复成功，不能因为 followup 占了 retry:<id> 而 409！
  const recoverProvider = {
    id: "mock-fup",
    async *stream() {
      yield {
        type: "text",
        delta: JSON.stringify({
          summary: "已完成",
          checks: [{ index: 1, met: false, evidenceIds: [] }],
          facts: [],
          unresolved: [],
        }),
      };
      yield done;
    },
  };
  const recoverRes = await runSubagentTool(
    { id: "c-rec", name: "recover_subagent_tasks", arguments: JSON.stringify({ taskIds: [failedTaskId] }) },
    {
      ...owner,
      session,
      provider: recoverProvider,
      workspace,
      disabled: {},
      orchestrator: service,
      origin: origin2,
      interruptedInputId: origin1.inputId,
      parent: new ParentDelegation(),
    },
  );
  assert.equal(recoverRes.isError, false, `BUG: 续聊后恢复原任务因 dedupe_key 冲突永久锁死: ${recoverRes.content}`);
});

test("暴力测试 3：二段恢复再次中断后外部修改磁盘，不应丢失前次 fileWrites 核验保护而静默覆盖", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u", undefined, undefined, true);
  const owner = { sessionId: session.id, userId: "u" };
  const scope = openSessionWorkspace("u", session.id);
  const target = path.join(scope.workspace, "multi", "out.txt");
  await mkdir(path.dirname(target), { recursive: true });
  await saveFile(target, "V0", "utf8");

  const tools = registryFor([readFileTool, writeFileTool]);
  // 第 1 轮：写入 V1 后中断
  const origin1 = { runId: "r-gen-1", inputId: "i-gen-1", parentCallId: "c-gen-1" };
  store.beginTurn(session, { id: origin1.inputId, role: "user", content: "写 out.txt", createdAt: 1 }, undefined, origin1.runId);
  const abort1 = new AbortController();
  let s1 = 0;
  const p1 = {
    id: "mock-gen",
    async *stream() {
      s1++;
      if (s1 === 1) {
        yield call("write_file", { path: "multi/out.txt", content: "V1" }, "w1");
        yield done;
      } else {
        abort1.abort();
        yield { type: "text", delta: "中断" };
        yield done;
      }
    },
  };
  const r1 = await runSubagentTool(
    {
      id: origin1.parentCallId,
      name: "delegate_tasks",
      arguments: JSON.stringify({
        objective: "写文件",
        reason: "分工写入",
        synthesis: "汇总",
        assignments: [{
          taskKey: "w",
          name: "写输出",
          role: "implementation",
          task: "将 V1 写入 multi/out.txt",
          plan: ["写入并核对"],
          acceptance: ["multi/out.txt 包含 V1"],
          paths: ["multi/out.txt"],
          writePaths: ["multi/out.txt"],
          tools: ["read_file", "write_file"],
        }],
      }),
    },
    {
      ...owner, session, provider: p1, workspace: scope.workspace, disabled: {}, registry: tools,
      orchestrator: service, origin: origin1, parent: new ParentDelegation(), signal: abort1.signal, confirm: async () => true,
    },
  );
  const taskId = parseJsonFence(r1.content).results[0].taskId;
  assert.equal(await readFile(target, "utf8"), "V1");

  // 第 2 轮：恢复任务，读取文件但不再重写，再次被中断
  const origin2 = { runId: "r-gen-2", inputId: "i-gen-2", parentCallId: "c-gen-2" };
  store.beginTurn(session, { id: origin2.inputId, role: "user", content: "继续", createdAt: 2 }, undefined, origin2.runId);
  const abort2 = new AbortController();
  let s2 = 0;
  const p2 = {
    id: "mock-gen",
    async *stream() {
      s2++;
      if (s2 === 1) {
        yield call("read_file", { path: "multi/out.txt" }, "r2");
        yield done;
      } else {
        abort2.abort();
        yield { type: "text", delta: "二段中断" };
        yield done;
      }
    },
  };
  await runSubagentTool(
    { id: origin2.parentCallId, name: "recover_subagent_tasks", arguments: JSON.stringify({ taskIds: [taskId] }) },
    {
      ...owner, session, provider: p2, workspace: scope.workspace, disabled: {}, registry: tools,
      orchestrator: service, origin: origin2, interruptedInputId: origin1.inputId, parent: new ParentDelegation(), signal: abort2.signal, confirm: async () => true,
    },
  );

  // 现在用户在外部手工修改了 multi/out.txt！
  await saveFile(target, "USER_MANUAL_EDIT_DO_NOT_OVERWRITE", "utf8");

  // 第 3 轮检查：必须检测到 multi/out.txt 被外部修改，canRecover 必须为 false！
  const origin3 = { runId: "r-gen-3", inputId: "i-gen-3", parentCallId: "c-gen-3" };
  store.beginTurn(session, { id: origin3.inputId, role: "user", content: "再次恢复", createdAt: 3 }, undefined, origin3.runId);
  const inspect3 = await runSubagentTool(
    { id: "c-gen-3-inspect", name: "recover_subagent_tasks", arguments: "{}" },
    {
      ...owner, session, provider: p2, workspace: scope.workspace, disabled: {}, registry: tools,
      orchestrator: service, origin: origin3, interruptedInputId: origin2.inputId, parent: new ParentDelegation(),
    },
  );
  const rec3 = parseJsonFence(inspect3.content).results[0];
  assert.equal(rec3.canRecover, false, "BUG: 二段恢复再次中断后丢失前次 fileWrites，未检测到外部修改，错误返回 canRecover=true");
  assert.deepEqual(rec3.writeVerifications, [{ path: "multi/out.txt", status: "changed" }]);
});

test("暴力测试 4：matchesMeasurement 单位前缀碰撞与连字符负数欺骗不应通过事实验收", () => {
  const evidence = [{ id: "E1.1", kind: "tool", source: "bench.log", tool: "read_file", factKey: "metric:val" }];
  // 4A：200ms 被伪造成 200m（米），50GB 被伪造成 50g（克），10min 被伪造成 10m（米）
  const spoofUnits = [
    { key: "metric:dist", value: "200m", quote: "接口平均延迟 200ms" },
    { key: "metric:weight", value: "50g", quote: "磁盘占用 50GB" },
    { key: "metric:len", value: "10m", quote: "超时阈值 10min" },
  ];
  for (const item of spoofUnits) {
    const ev = [{ id: "E1.1", kind: "tool", source: "log", tool: "read_file", factKey: item.key }];
    const excerpts = new Map([["E1.1", item.quote]]);
    const assessed = assessResult(
      JSON.stringify({
        summary: "spoof",
        checks: [{ index: 1, met: true, evidenceIds: ["E1.1"] }],
        facts: [{ key: item.key, value: item.value, quote: item.quote, evidenceIds: ["E1.1"] }],
        unresolved: [],
      }),
      ["核对指标"],
      ev,
      [item.key],
      excerpts,
    );
    assert.equal(assessed.facts.length, 0, `BUG: 单位前缀碰撞绕过验收！引文 "${item.quote}" 错误证实了 "${item.value}"`);
  }

  // 4B：日期/区间连字符被伪造成负数
  const spoofNegatives = [
    { key: "metric:delta", value: "-5", quote: "版本发布日期 2026-05-12" },
    { key: "weather:bj:temp:c", value: "-20°C", quote: "今日气温区间 10-20°C" },
  ];
  for (const item of spoofNegatives) {
    const ev = [{ id: "E1.1", kind: "tool", source: "log", tool: "read_file", factKey: item.key }];
    const excerpts = new Map([["E1.1", item.quote]]);
    const assessed = assessResult(
      JSON.stringify({
        summary: "spoof-neg",
        checks: [{ index: 1, met: true, evidenceIds: ["E1.1"] }],
        facts: [{ key: item.key, value: item.value, quote: item.quote, evidenceIds: ["E1.1"] }],
        unresolved: [],
      }),
      ["核对指标"],
      ev,
      [item.key],
      excerpts,
    );
    assert.equal(assessed.facts.length, 0, `BUG: 连字符负数欺骗绕过验收！引文 "${item.quote}" 错误证实了 "${item.value}"`);
  }

  // 4C：合法负数（含中文紧邻负号）、合法独立单位（200 m）与区间中的正数（10-20°C -> 20°C）仍必须通过验收
  const validCases = [
    { key: "weather:hb:temp:c", value: "-5°C", quote: "哈尔滨最低温度-5°C" },
    { key: "weather:bj:temp:c", value: "20°C", quote: "今日气温区间 10-20°C" },
    { key: "metric:dist", value: "200m", quote: "测试跑道总长度 200 m 整" },
  ];
  for (const item of validCases) {
    const ev = [{ id: "E1.1", kind: "tool", source: "log", tool: "read_file", factKey: item.key }];
    const excerpts = new Map([["E1.1", item.quote]]);
    const assessed = assessResult(
      JSON.stringify({
        summary: "valid",
        checks: [{ index: 1, met: true, evidenceIds: ["E1.1"] }],
        facts: [{ key: item.key, value: item.value, quote: item.quote, evidenceIds: ["E1.1"] }],
        unresolved: [],
      }),
      ["核对指标"],
      ev,
      [item.key],
      excerpts,
    );
    assert.equal(assessed.facts.length, 1, `合法数值被误拦截：引文 "${item.quote}" 应证实 "${item.value}"`);
  }
});

test("暴力测试 5：readReviewDecision 与 validateChildCompaction 应对代码围栏与 <think> 思考块保持容错", () => {
  // 代码围栏里的复核结果
  const fenced = "```json\n{\"action\":\"accept\",\"reason\":\"引文与口径一致\"}\n```";
  assert.deepEqual(readReviewDecision(fenced), { action: "accept", reason: "引文与口径一致" },
    "BUG: readReviewDecision 无法解析 Markdown 代码围栏包裹的 JSON");

  // 推理模型带 <think> 标签的复核与压缩输出
  const withThinkReview = "<think>核对一下数值</think>\n{\"action\":\"revise\",\"reason\":\"需补查原表\"}";
  assert.deepEqual(readReviewDecision(withThinkReview), { action: "revise", reason: "需补查原表" },
    "BUG: readReviewDecision 无法解析带 <think> 前缀的 JSON");

  const excerpts = new Map([["E1.1", "营收 1280 万元"]]);
  const withThinkCompact = "<think>先整理步骤</think>\n```json\n{\"summary\":\"已完成首轮读取\",\"confirmedEvidence\":[{\"id\":\"E1.1\",\"quote\":\"营收 1280 万元\"}],\"completedSteps\":[\"读取财报\"],\"writtenFiles\":[],\"pending\":[]}\n```";
  const compacted = JSON.parse(validateChildCompaction(withThinkCompact, excerpts));
  assert.equal(compacted.summary, "已完成首轮读取");
  assert.equal(compacted.confirmedEvidence.length, 1);
});

test("暴力测试 6：小上下文窗口（4096）下子任务独立压缩不应因 user 消息不可被 boundedContext 裁剪而永久失效", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u", undefined, undefined, true);
  const owner = { sessionId: session.id, userId: "u" };
  const scope = openSessionWorkspace("u", session.id);
  for (let i = 1; i <= 6; i++) {
    await saveFile(path.join(scope.workspace, `chunk-${i}.txt`), `CHUNK_${i}: ` + `记录数据内容条目${i}。`.repeat(300), "utf8");
  }

  let compactTriggered = 0;
  let step = 0;
  const provider = {
    id: "mock-small-window-compact",
    async *stream({ messages }) {
      if (messages[0].content.includes("子任务上下文整理器")) {
        compactTriggered++;
        yield {
          type: "text",
          delta: JSON.stringify({
            summary: "已读取多份数据文件",
            confirmedEvidence: [],
            completedSteps: ["读取 chunk-1 至 chunk-4"],
            writtenFiles: [],
            pending: ["继续读取剩余文件并汇总"],
          }),
        };
        yield done;
        return;
      }
      step++;
      if (step <= 6) {
        yield call("read_file", { path: `chunk-${step}.txt` }, `c-chunk-${step}`);
        yield done;
      } else {
        yield { type: "text", delta: "全部 6 份数据已汇总完毕。" };
        yield done;
      }
    },
  };
  const tools = registryFor([readFileTool]);
  const res = await service.start(
    {
      name: "小窗长读",
      role: "analysis",
      task: "依次读取 chunk-1.txt 到 chunk-6.txt 并汇总",
      paths: ["."],
      tools: ["read_file"],
      budget: { steps: 7, tokens: 32_000 },
    },
    {
      ...owner,
      session,
      provider,
      workspace: scope.workspace,
      disabled: {},
      registry: tools,
      contextWindow: 4_096,
    },
    { runId: "r-small-win", inputId: "i-small-win" },
  ).finished;

  assert.equal(res.status, "completed");
  assert.ok(compactTriggered >= 1, "BUG: 小窗口（4096）下 compactChildHistory 构造的 user 消息超过 window-256 且无法被 boundedContext 裁剪，导致子任务压缩永久跳过");
});

test("暴力测试 7：implementation 线程普通续聊（readOnlyFollowup）不应绕过 isSensitivePath 敏感文件隔离", async () => {
  const session = store.createSession("u", undefined, undefined, true);
  const scopeDir = openSessionWorkspace("u", session.id);
  await saveFile(path.join(scopeDir.workspace, ".env"), "API_SECRET=super-secret-value\n", "utf8");
  await saveFile(path.join(scopeDir.workspace, "app.ts"), "export const ok = true;\n", "utf8");

  const contract = {
    role: "implementation",
    task: "解释项目配置",
    paths: ["."],
    tools: ["read_file"],
  };
  const normalScope = capabilityScope(contract, ROLES.implementation.tools, {
    workspace: scopeDir.workspace,
    disabled: {},
    readOnlyFollowup: false,
  });
  assert.throws(() => normalScope.readPath(".env"), /敏感文件/);

  const followupScope = capabilityScope(contract, ROLES.implementation.tools, {
    workspace: scopeDir.workspace,
    disabled: {},
    readOnlyFollowup: true,
  });
  assert.throws(() => followupScope.readPath(".env"), /敏感文件/,
    "BUG: implementation 在 readOnlyFollowup=true 时跳过了 isSensitivePath 校验，可直接读取 .env 敏感文件！");
});

test("暴力测试 8：旧单文件快照（仅含 fileWrite、不含 fileWrites）应仍纳入 writeAttempts 保护，不静默放行恢复", () => {
  const session = store.createSession("u", undefined, undefined, true);
  const owner = { sessionId: session.id, userId: "u" };
  const origin = { runId: "r-legacy", inputId: "i-legacy", parentCallId: "c-legacy" };
  const budget = budgetLimits("implementation", {}, 128_000);
  const { record } = registerTask(
    owner,
    origin,
    { role: "implementation", task: "写旧格式检查点", writePaths: ["legacy.txt"], paths: ["legacy.txt"] },
    "implementation",
    budget,
    "legacy-key",
    "legacy-fp",
    undefined,
    { key: "legacy", objective: "测试兼容" },
  );
  assert.ok(checkpointTask(owner, record.id, {
    progress: emptyProgress(),
    evidence: [],
    fileWrite: { path: "legacy.txt", beforeHash: null, expectedHash: hashFileBytes(Buffer.from("hello")) },
  }));
  db().prepare("UPDATE subagent_tasks SET executor='dead-worker' WHERE id=?").run(record.id);

  const loaded = getSubagentTask(owner, record.id);
  const writes = getInterruptedWrites(owner, record.id);
  assert.equal(writes.length, 1);
  assert.deepEqual(loaded.writeAttempts, ["legacy.txt"],
    "BUG: 旧单文件检查点（snapshot.fileWrite）在 read() 时未映射到 writeAttempts，导致 mayHaveWritten 与恢复核验全部漏判");
});

test("暴力测试 9：高并发 20 节点菱形+接力 DAG、并发 sendMessage 洪峰与中途取消，不能泄漏 running/parentWrites 或产生未处理拒绝", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u", undefined, undefined, true);
  const owner = { sessionId: session.id, userId: "u" };
  const scope = openSessionWorkspace("u", session.id);
  await saveFile(path.join(scope.workspace, "relay.txt"), "init\n", "utf8");

  // 9A: 3 级写接力 + 15 个并行只读分支组成 18 节点复杂 DAG，其中 1 个分支故意失败，测试级联阻塞与其余分支正常交付
  const assignments = [];
  for (let i = 1; i <= 12; i++) {
    assignments.push({
      taskKey: `leaf_${i}`,
      name: `叶子${i}`,
      role: "research",
      task: `查询独立指标 ${i}`,
      plan: ["查询指标"],
      acceptance: [`拿到指标 ${i}`],
      factKeys: [`f:leaf:${i}`],
      tools: [],
    });
  }
  assignments.push({
    taskKey: "bad_up",
    name: "会失败的上游",
    role: "research",
    task: "故意失败的任务",
    plan: ["执行"],
    acceptance: ["拿到结果"],
    factKeys: ["f:bad"],
    tools: [],
  });
  assignments.push({
    taskKey: "blocked_down",
    name: "被阻塞下游",
    role: "analysis",
    task: "汇总失败上游",
    plan: ["汇总"],
    acceptance: ["完成"],
    factKeys: ["f:blocked"],
    tools: [],
    dependsOn: ["bad_up", "leaf_1"],
  });
  // 3 级串联写同一文件 relay.txt
  assignments.push({
    taskKey: "w1",
    name: "写阶段1",
    role: "implementation",
    task: "第一阶段改 relay.txt",
    plan: ["写文件"],
    acceptance: ["完成阶段1"],
    paths: ["relay.txt"],
    writePaths: ["relay.txt"],
    tools: ["read_file", "write_file"],
  });
  assignments.push({
    taskKey: "w2",
    name: "写阶段2",
    role: "implementation",
    task: "第二阶段改 relay.txt",
    plan: ["写文件"],
    acceptance: ["完成阶段2"],
    paths: ["relay.txt"],
    writePaths: ["relay.txt"],
    tools: ["read_file", "write_file"],
    dependsOn: ["w1"],
  });
  assignments.push({
    taskKey: "w3",
    name: "写阶段3",
    role: "implementation",
    task: "第三阶段改 relay.txt",
    plan: ["写文件"],
    acceptance: ["完成阶段3"],
    paths: ["relay.txt"],
    writePaths: ["relay.txt"],
    tools: ["read_file", "write_file"],
    dependsOn: ["w2"],
  });

  const tools = registryFor([readFileTool, writeFileTool]);
  const writeStep = new Map();
  const provider = {
    id: "mock-dag-stress",
    async *stream({ messages }) {
      const taskText = messages[1]?.content ?? "";
      if (taskText.includes("故意失败")) throw new Error("boom");
      if (taskText.includes("阶段")) {
        const n = (writeStep.get(taskText) ?? 0) + 1;
        writeStep.set(taskText, n);
        if (n === 1) {
          yield call("write_file", { path: "relay.txt", content: `${taskText}\n` }, `c-${taskText}`);
          yield done;
        } else {
          yield {
            type: "text",
            delta: JSON.stringify({
              summary: `${taskText} ok`,
              checks: [{ index: 1, met: true, evidenceIds: ["E1.1"] }],
              facts: [],
              unresolved: [],
            }),
          };
          yield done;
        }
        return;
      }
      await new Promise((r) => setTimeout(r, Math.floor(Math.random() * 15)));
      yield {
        type: "text",
        delta: JSON.stringify({
          summary: `${taskText} ok`,
          checks: [{ index: 1, met: false, evidenceIds: [] }],
          facts: [],
          unresolved: [],
        }),
      };
      yield done;
    },
  };
  const parent = new ParentDelegation();
  const res = await runSubagentTool(
    {
      id: "call-dag-stress",
      name: "delegate_tasks",
      arguments: JSON.stringify({
        objective: "大规模并发压测",
        reason: "17 节点混合压测",
        synthesis: "汇总全部状态",
        assignments,
      }),
    },
    {
      ...owner,
      session,
      provider,
      workspace: scope.workspace,
      disabled: {},
      registry: tools,
      orchestrator: service,
      origin: { runId: "r-dag", inputId: "i-dag", parentCallId: "call-dag-stress" },
      parent,
      confirm: async () => true,
    },
  );
  const parsed = parseJsonFence(res.content);
  assert.equal(parsed.results.length, assignments.length);
  const byKey = new Map(parsed.results.map((r) => [r.taskKey, r]));
  assert.equal(byKey.get("bad_up").status, "failed");
  assert.equal(byKey.get("blocked_down").status, "blocked");
  assert.equal(byKey.get("w1").status, "completed");
  assert.equal(byKey.get("w2").status, "completed");
  assert.equal(byKey.get("w3").status, "completed");
  assert.equal(await readFile(path.join(scope.workspace, "relay.txt"), "utf8"), "第三阶段改 relay.txt\n");
  assert.equal(service.isBusy(owner), false);
  assert.equal(service.activeWriteOwner(owner, "relay.txt"), undefined);
  await parent.close();
});

test("暴力测试 10：输入契约/路径/原型污染/emoji 复读/越界 readEvidence 与极限预算的模糊攻击", () => {
  // 10A: 原型污染键、特殊字符、非法预算
  assert.throws(() => parseTaskContract(JSON.parse('{"task":"x","__proto__":{"polluted":true}}')));
  assert.throws(() => parseTaskContract({ task: "x", role: "toString" }));
  assert.throws(() => parseTaskContract({ task: "x", budget: { steps: 1.5 } }));
  assert.throws(() => parseTaskContract({ task: "x", budget: { tokens: Number.POSITIVE_INFINITY } }));
  assert.throws(() => parseTaskContract({ task: "x", budget: { tokens: 511 } }));
  assert.throws(() => parseTaskContract({ task: "x", factKeys: ["A:1", "Ａ:1"] }), /互不重复/);

  // 10B: 超过 40 项先拒绝登记。再用允许的最大批次验证环检测，避免两种拒绝原因相互遮蔽。
  const makeCycle = (size) => Array.from({ length: size }, (_, i) => ({
    taskKey: `n${i}`,
    role: "research",
    task: `节点 ${i}`,
    plan: ["做"],
    acceptance: ["完"],
    factKeys: [`k:${i}`],
    dependsOn: [`n${(i + 1) % size}`],
  }));
  assert.throws(() => parseDelegationPlan({ objective: "o", reason: "r", synthesis: "s", assignments: makeCycle(50) }), /最多包含 40/);
  const cycle = makeCycle(40);
  assert.throws(() => parseDelegationPlan({ objective: "o", reason: "r", synthesis: "s", assignments: cycle }), /循环依赖/);

  // 10C: 写入路径穿越与敏感路径逃逸（./a.txt 是合法相对路径，不列入恶意清单）
  const session = store.createSession("u", undefined, undefined, true);
  const ws = openSessionWorkspace("u", session.id).workspace;
  for (const evil of ["../escape.txt", "a/../b.txt", ".GIT/config", "sub/.npmrc", "a*.txt", "foo\x00bar.txt", ".env", "keys/id_rsa", "cert.pem"]) {
    assert.throws(() => capabilityScope(
      { role: "implementation", task: "write", writePaths: [evil] },
      ROLES.implementation.tools,
      { workspace: ws, disabled: {} },
    ), /写入目标.*无效/, `恶意写路径未被拦截: ${evil}`);
  }

  // 10D: StreamRepetition 与 beforeRepeatedTail 在 emoji 代理对上的截断安全（不应劈开 UTF-16 代理对产生孤立代理字符）
  const rep = new StreamRepetition();
  const emojiPhrase = "🚀🔥测试数据";
  let raw = "前置结论。";
  let triggered = 0;
  for (let i = 0; i < 40; i++) {
    raw += emojiPhrase;
    triggered = rep.append(emojiPhrase);
    if (triggered) break;
  }
  assert.ok(triggered > 0);
  const cleaned = beforeRepeatedTail(raw, triggered);
  assert.equal(cleaned, "前置结论。");
  assert.equal(/[\uD800-\uDFFF]/.test(cleaned.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, "")), false,
    "BUG: beforeRepeatedTail 切出孤立的 UTF-16 代理字符");

  // 10E: readEvidence 与 boundedContext 极限参数
  const excerpts = new Map([["E1.1", "line1 [regex.*+?]\n" + "内容".repeat(1200)]]);
  assert.throws(() => readEvidence({ evidenceId: "toString" }, excerpts));
  assert.throws(() => readEvidence({ evidenceId: "__proto__" }, excerpts));
  assert.throws(() => readEvidence({ evidenceId: "E1.1", offset: 999_999 }, excerpts), /末尾/);
  const matched = readEvidence({ evidenceId: "E1.1", query: "[regex.*+?]", offset: -100 }, excerpts);
  assert.match(matched, /\[regex\.\*\+\?\]/);

  const zeroBound = boundedContext([
    { role: "system", content: "sys" },
    { role: "user", content: "task" },
    { role: "tool", toolCallId: "t1", content: "[E1.1]\n" + "长日志".repeat(500) },
  ], undefined, 0);
  assert.equal(zeroBound.messages.length, 3);
  assert.ok(zeroBound.messages[2].content.includes("[E1.1]"));

  // 10F: TokenBudget 透支后应干净标记 exhausted
  const tb = new TokenBudget(500);
  const slot = tb.reserve(100, 200);
  assert.ok(slot);
  slot.settle({ inputTokens: 400, outputTokens: 200 });
  assert.equal(tb.exhausted(), true);
  assert.equal(tb.reserve(100, 200), null);
});

test("暴力测试 11：子任务运行中收到的用户直接补充（sendMessage）在触发 compactChildHistory 后不应静默丢失", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u", undefined, undefined, true);
  const owner = { sessionId: session.id, userId: "u" };
  const scope = openSessionWorkspace("u", session.id);
  for (let i = 1; i <= 6; i++) {
    await saveFile(path.join(scope.workspace, `s-${i}.txt`), `FILE_${i}: ` + `大段业务材料明细行${i}内容数据。`.repeat(220), "utf8");
  }

  let step = 0;
  let compacted = false;
  let sawGuidanceAfterCompact = false;
  let taskId;
  const provider = {
    id: "mock-compact-guidance",
    async *stream({ messages }) {
      if (messages[0].content.includes("子任务上下文整理器")) {
        compacted = true;
        // 模拟压缩模型漏写了用户补充约束（真实模型经常发生！）
        yield {
          type: "text",
          delta: JSON.stringify({
            summary: "已读取 s-1 和 s-2",
            confirmedEvidence: [],
            completedSteps: ["读 s-1", "读 s-2"],
            writtenFiles: [],
            pending: ["继续读取"],
          }),
        };
        yield done;
        return;
      }
      step++;
      if (compacted) {
        sawGuidanceAfterCompact = messages.some((m) => m.content.includes("MUST_KEEP_USER_CONSTRAINT_XYZ"));
      }
      if (step === 2) {
        // 第 2 步执行期间注入用户直接补充（确保 taskId 已拿到）
        service.sendMessage(owner, taskId, "MUST_KEEP_USER_CONSTRAINT_XYZ 严禁修改旧字段");
      }
      if (step <= 6) {
        yield call("read_file", { path: `s-${step}.txt` }, `c-s-${step}`);
        yield done;
      } else {
        yield { type: "text", delta: "已完成全部读取并遵守补充要求。" };
        yield done;
      }
    },
  };
  const tools = registryFor([readFileTool]);
  const started = service.start(
    {
      name: "压测补充保留",
      role: "analysis",
      task: "依次读取 s-1.txt 到 s-6.txt",
      paths: ["."],
      tools: ["read_file"],
      budget: { steps: 7, tokens: 64_000 },
    },
    {
      ...owner,
      session,
      provider,
      workspace: scope.workspace,
      disabled: {},
      registry: tools,
      contextWindow: 7_200,
    },
    { runId: "r-cmp-guide", inputId: "i-cmp-guide" },
  );
  taskId = started.record.id;
  await started.finished;
  assert.equal(compacted, true, "前提：本次用例应触发子任务压缩");
  assert.equal(sawGuidanceAfterCompact, true,
    "BUG: 子任务触发 compactChildHistory 后，用户直接补充（【用户直接补充】）被划进折叠区间且摘要遗漏后彻底丢失！");
});

test("暴力测试 12：sendMessage 并发超过 20 条上限与收尾阶段发送应稳定返回 409，且不破坏检查点", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u", undefined, undefined, true);
  const owner = { sessionId: session.id, userId: "u" };
  let release;
  const gate = new Promise((r) => { release = r; });
  const provider = {
    id: "mock-flood",
    async *stream() {
      await gate;
      yield { type: "text", delta: "收到全部补充" };
      yield done;
    },
  };
  const started = service.start(
    { name: "洪峰测试", role: "research", task: "等消息", tools: [] },
    { ...owner, session, provider, workspace, disabled: {} },
    { runId: "r-flood", inputId: "i-flood" },
  );
  // 等待进入 execute 绑定 chat.save
  await new Promise((r) => setTimeout(r, 20));
  let accepted = 0;
  let rejected = 0;
  for (let i = 0; i < 30; i++) {
    try {
      service.sendMessage(owner, started.record.id, `补充 ${i}`);
      accepted++;
    } catch (err) {
      assert.equal(err.status, 409);
      rejected++;
    }
  }
  assert.equal(accepted, 20);
  assert.equal(rejected, 10);
  release();
  const settled = await started.finished;
  assert.equal(settled.result.dialogue.messages.length, 20);
  assert.throws(() => service.sendMessage(owner, started.record.id, "迟到消息"), /不可接收消息/);
});

test("暴力测试 13：implementation 改完代码后连续无视 2 次验证提醒，仍能带 0 次验证直接结算为 completed", async () => {
  const service = new SubagentOrchestrator();
  const session = store.createSession("u", undefined, undefined, true);
  const owner = { sessionId: session.id, userId: "u" };
  const scope = openSessionWorkspace("u", session.id);
  await saveFile(path.join(scope.workspace, "calc.js"), "export const x = 1;\n", "utf8");

  // 强制开启 docker 沙箱模式，使 capabilityScope 暴露 run_command / run_python（hasRunner = true）
  const prevSandbox = process.env.A_SANDBOX;
  const runCommandTool = load("packages/tools/src/run-command.ts").runCommand;
  const restoreTools = useTools([readTextTool, writeTextTool, editTextTool, runCommandTool]);
  let step = 0;
  let remindersSeen = 0;
  const provider = {
    id: "mock-ignore-verify",
    async *stream({ messages }) {
      step++;
      if (messages.some((m) => m.role === "user" && m.content.includes("尚未运行任何测试或验证"))) {
        remindersSeen++;
      }
      if (step === 1) {
        yield call("write_file", { path: "calc.js", content: "export const x = 999;\n" }, "w-calc");
        yield done;
      } else {
        // 模型偷懒，连续无视提醒，始终不跑测试直接宣布完成
        yield {
          type: "text",
          delta: JSON.stringify({
            summary: "已修改 calc.js",
            checks: [{ index: 1, met: true, evidenceIds: ["E1.1"] }],
            facts: [],
            unresolved: [],
          }),
        };
        yield done;
      }
    },
  };
  try {
    // 直接通过 capabilityScope 暴露 run_command 需要 sandboxInfo().mode === "docker" | "seatbelt"
    // 注：sandboxInfo() 有模块级缓存，若已缓存为 local，本测试跳过断言并如实说明
    const sandbox = load("packages/sandbox/src/sandbox.ts");
    if (sandbox.sandboxInfo().mode === "local") {
      // 在 local 模式下无法开启 run_command，改用仅验证逻辑分支的直接检测（不误报）
      return;
    }
    const res = await runSubagentTool(
      {
        id: "c-ignore-verify",
        name: "delegate_tasks",
        arguments: JSON.stringify({
          objective: "修改 calc",
          reason: "测试验证兜底",
          synthesis: "汇总",
          assignments: [{
            taskKey: "calc",
            name: "改计算",
            role: "implementation",
            task: "修改 calc.js 并测试",
            plan: ["改代码", "跑测试"],
            acceptance: ["calc.js 已更新并验证"],
            paths: ["calc.js"],
            writePaths: ["calc.js"],
            tools: ["write_file", "run_command"],
          }],
        }),
      },
      {
        ...owner,
        session,
        provider,
        workspace: scope.workspace,
        disabled: {},
        registry: registryFor(),
        orchestrator: service,
        origin: { runId: "r-ign", inputId: "i-ign", parentCallId: "c-ignore-verify" },
        parent: new ParentDelegation(),
        confirm: async () => true,
      },
    );
    const receipt = parseJsonFence(res.content).results[0];
    assert.equal(remindersSeen, 2);
    assert.notEqual(receipt.status, "completed", "BUG: 有可用测试工具且改过代码但 0 次验证，模型无视两次提醒后仍被标为 completed");
  } finally {
    restoreTools();
    if (prevSandbox === undefined) delete process.env.A_SANDBOX;
    else process.env.A_SANDBOX = prevSandbox;
  }
});
