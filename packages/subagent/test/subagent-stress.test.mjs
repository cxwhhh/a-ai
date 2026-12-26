import assert from "node:assert/strict";
import { mkdtemp, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { data, load, overrides, store } from "../../../tests/fixtures/agent-runtime.mjs";

const { SubagentOrchestrator, runSubagentTool } = load("packages/subagent/src/subagent.ts");
const { ParentDelegation, parseDelegationPlan } = load("packages/subagent/subagent-orchestration/src/delegation-policy.ts");
const { boundedContext, planChildCompaction, readEvidence, validateChildCompaction } = load("packages/subagent/subagent-guardrails/src/context-boundary.ts");
const { assessResult, readReviewDecision } = load("packages/subagent/subagent-contract/src/result-contract.ts");
const { StreamRepetition } = load("packages/subagent/subagent-guardrails/src/loop-guard.ts");
const { budgetLimits, EXECUTION_TOOLS, MAX_TASK_TOKENS, TokenBudget } = load("packages/subagent/subagent-contract/src/role-budget.ts");
const { capabilityScope, resolveRevisionFile } = load("packages/subagent/subagent-guardrails/src/capability-scope.ts");
const { checkpointTask, getInterruptedWrites, getSubagentTask, isFileRevision, listRecoverableDelegations, registerTask, setSubagentChatActive, settleTask } = load("packages/subagent/subagent-recovery/src/ownership-claim.ts");
const { emptyProgress } = load("packages/subagent/subagent-contract/src/progress-blockers.ts");
const { verifyTaskWrites } = load("packages/subagent/subagent-recovery/src/write-verification.ts");
const { hashFileBytes } = load("packages/workspace/src/file-fingerprint.ts");
const { editFile, readFile: readText, writeFile: writeText } = load("packages/tools/src/files.ts");
const { estimateRequest } = load("packages/context-engine/src/context.ts");

function hasLoneSurrogate(str) {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = str.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

test("[子Agent暴力1] boundedContext 面对大工具参数/长助手正文无法收敛到 limit，且 compactChildHistory 输入超窗时完全失效", async () => {
  // 1A. implementation 子任务写入大文件后，assistant.toolCalls.arguments 留在历史里，boundedContext 完全压不住
  const bigWriteArgs = JSON.stringify({ path: "src/app.ts", content: "export const line = '数据内容';\n".repeat(400) });
  const msgs = [
    { role: "system", content: "系统提示" },
    { role: "user", content: "生成应用文件" },
    { role: "assistant", content: "正在写入" + "说明".repeat(300), toolCalls: [{ id: "c1", name: "write_file", arguments: bigWriteArgs }] },
    { role: "tool", toolCallId: "c1", content: "[E1.1]\n已写入 src/app.ts" },
    { role: "user", content: "继续检查" },
  ];
  const res = boundedContext(msgs, undefined, 1_500);
  assert.ok(
    res.tokens <= 1_500,
    `boundedContext 面对大工具参数完全无能为力，limit=1500 但实际返回 ${res.tokens} tokens`,
  );

  // 1B. compactChildHistory 传给 boundedContext 的是 [system, user]（无 tool 消息），正文超窗时 boundedContext 是空操作！
  const compactMsgs = [
    { role: "system", content: "压缩提示" },
    { role: "user", content: "较早执行记录：" + "步骤详情".repeat(2_000) },
  ];
  const compactRes = boundedContext(compactMsgs, undefined, 2_000);
  assert.ok(
    compactRes.tokens <= 2_000,
    `compactChildHistory 压缩输入超窗时 boundedContext 未做任何裁剪，返回 ${compactRes.tokens} tokens > 2000`,
  );
});

test("[子Agent暴力2] readResultBody / validateChildCompaction / readReviewDecision 面对 <think>、前置说明或围栏 JSON 直接崩溃失效", () => {
  const excerpts = new Map([["E1.1", "东京今日最高气温 25°C，天气晴朗。"]]);
  const evidence = [{ id: "E1.1", kind: "tool", source: "weather.txt", factKey: "weather:tokyo:temp:c" }];

  // 2A. readResultBody（通过 assessResult）遇到模型前置说明 + ```json 围栏时，全部验收和事实丢失！
  const proseWrapped = `好的，以下是整理后的核验结果：\n\`\`\`json\n${JSON.stringify({
    summary: "东京气温 25°C",
    checks: [{ index: 1, met: true, evidenceIds: ["E1.1"] }],
    facts: [{ key: "weather:tokyo:temp:c", value: "25°C", quote: "最高气温 25°C", evidenceIds: ["E1.1"] }],
    unresolved: [],
  })}\n\`\`\``;
  const assessed = assessResult(proseWrapped, ["确认东京气温"], evidence, ["weather:tokyo:temp:c"], excerpts);
  assert.equal(assessed.facts.length, 1, `带前置说明的 JSON 围栏导致全部已核验事实丢失: ${JSON.stringify(assessed)}`);
  assert.equal(assessed.acceptance[0].met, true);

  // 2B. readReviewDecision 遇到模型常见的 ```json 围栏直接返回 undefined（复核形同虚设）
  const fencedReview = "```json\n{\"action\":\"accept\",\"reason\":\"证据已消除歧义\"}\n```";
  const decision = readReviewDecision(fencedReview);
  assert.deepEqual(decision, { action: "accept", reason: "证据已消除歧义" }, `readReviewDecision 无法解析带围栏的 JSON: ${decision}`);

  // 2C. validateChildCompaction 遇到 <think> 标签或前置说明直接抛异常导致子任务压缩失败
  const childCompactReply = `<think>梳理进度</think>\n\`\`\`json\n${JSON.stringify({
    summary: "已读取天气数据",
    confirmedEvidence: [{ id: "E1.1", quote: "最高气温 25°C" }],
    completedSteps: ["读取 weather.txt"],
    writtenFiles: [],
    pending: [],
  })}\n\`\`\``;
  assert.doesNotThrow(
    () => validateChildCompaction(childCompactReply, excerpts),
    "validateChildCompaction 无法剥离 <think> 标签或前置说明",
  );
});

test("[子Agent暴力3] matchesMeasurement 存在单位前缀误放行（100ms→100m, 50GB→50g）、千分位合法数被误杀、日期连字符误判负数", () => {
  // 3A. 100ms（毫秒）绝不能被当成 100 m（100米）放行！
  const msExcerpts = new Map([["E1.1", "接口平均延迟 100ms，峰值内存 50GB，日期 2026-5月，总收入 1,200 元"]]);
  const msEvidence = [
    { id: "E1.1", kind: "tool", source: "metrics.log", factKey: "metric:distance" },
    { id: "E1.1", kind: "tool", source: "metrics.log", factKey: "metric:weight" },
    { id: "E1.1", kind: "tool", source: "metrics.log", factKey: "metric:delta" },
    { id: "E1.1", kind: "tool", source: "metrics.log", factKey: "metric:revenue" },
  ];

  const badDist = assessResult(JSON.stringify({
    summary: "100m",
    facts: [{ key: "metric:distance", value: "100 m", quote: "接口平均延迟 100ms", evidenceIds: ["E1.1"] }],
  }), [], msEvidence, ["metric:distance"], msExcerpts);
  assert.equal(badDist.facts.length, 0, "Bug: 100ms（毫秒）被错误当成 100 m（米）通过了事实验收！");

  // 3B. 50GB 绝不能被当成 50 g（克）放行！
  const badWeight = assessResult(JSON.stringify({
    summary: "50g",
    facts: [{ key: "metric:weight", value: "50 g", quote: "峰值内存 50GB", evidenceIds: ["E1.1"] }],
  }), [], msEvidence, ["metric:weight"], msExcerpts);
  assert.equal(badWeight.facts.length, 0, "Bug: 50GB 被错误当成 50 g（克）通过了事实验收！");

  // 3C. 日期 2026-5月 里的 -5 绝不能被当成负数 -5 放行！
  const badNeg = assessResult(JSON.stringify({
    summary: "-5",
    facts: [{ key: "metric:delta", value: "-5", quote: "日期 2026-5月", evidenceIds: ["E1.1"] }],
  }), [], msEvidence, ["metric:delta"], msExcerpts);
  assert.equal(badNeg.facts.length, 0, "Bug: 日期 2026-5 中的 -5 被错误当成数值 -5 放行！");

  // 3D. 合法千分位数字 1,200 应当匹配值 1200（不能把真实财务数字误杀！）
  const goodRev = assessResult(JSON.stringify({
    summary: "1200",
    facts: [{ key: "metric:revenue", value: "1200", quote: "总计 1,200 元", evidenceIds: ["E1.1"] }],
  }), [], msEvidence, ["metric:revenue"], new Map([["E1.1", "总计 1,200 元"]]));
  assert.equal(goodRev.facts.length, 1, "Bug: 合法千分位数字 1,200 无法匹配值 1200，被误杀！");
});

test("[子Agent暴力4] StreamRepetition 误杀合法的代码分割线（假阳性强杀子任务）", () => {
  // 真实代码/Markdown 里极常见：110 个 '=' 或 '-' 注释分割线分片流式到达
  const detector = new StreamRepetition();
  const codeWithBanner = "// " + "=".repeat(110) + "\nexport function renderReport() { return 'ok'; }\n";
  let triggered = 0;
  for (let i = 0; i < codeWithBanner.length; i += 16) {
    triggered ||= detector.append(codeWithBanner.slice(i, i + 16));
  }
  triggered ||= detector.repeatedTail();
  assert.equal(triggered, 0, `合法的注释分割线触发了 StreamRepetition 误杀 (count=${triggered})！`);
});

test("[子Agent暴力5] trackParentWrite / activeWriteOwner 未规范化路径（// 与 a/../b），导致父子并发写同一文件穿透锁", async () => {
  const workspace = await mkdtemp(path.join(data, "subagent-lock-"));
  await writeFile(path.join(workspace, "app.ts"), "export const v = 1;\n");
  const s = store.createSession("u");
  const orch = new SubagentOrchestrator();
  const owner = { userId: "u", sessionId: s.id };

  // 主对话先声明正在写入 "./sub/../app.ts" 或 ".//app.ts"（等价于 "app.ts"）
  const release = orch.trackParentWrite(owner, "dir/../app.ts");
  try {
    const parent = new ParentDelegation();
    const provider = {
      id: "test",
      async *stream() {
        yield { type: "text", delta: "done" };
        yield { type: "done" };
      },
    };
    let rejected = false;
    try {
      const { assignments } = orch.startPlan({
        objective: "改写 app.ts",
        reason: "测试写锁",
        synthesis: "汇总",
        assignments: [{
          task: "修改 app.ts",
          role: "implementation",
          plan: ["修改"],
          acceptance: ["已修改"],
          writePaths: ["app.ts"],
          tools: ["read_file"],
        }],
      }, { userId: "u", sessionId: s.id, provider, workspace, disabled: {}, session: s }, { runId: "r1", inputId: "i1", parentCallId: "pc1" }, parent);
      await Promise.allSettled(assignments.map((a) => a.finished));
    } catch (err) {
      rejected = /正由主对话写入/.test(String(err));
    } finally {
      await parent.close();
    }
    assert.equal(rejected, true, "主对话持有 dir/../app.ts 写锁时，子任务申请 app.ts 穿透了并发写锁！");
  } finally {
    release();
    await orch.close();
  }
});

test("[子Agent暴力6] readEvidence 截断含 Emoji 的原文会劈裂 UTF-16 代理对", () => {
  const excerpts = new Map([["E1.1", "🚀".repeat(1_000)]]);
  const out = readEvidence({ evidenceId: "E1.1", offset: 1 }, excerpts);
  assert.equal(hasLoneSurrogate(out), false, "readEvidence(offset=1) 劈裂了 Emoji 代理对，返回了损坏的孤立代理字符！");
});

test("[子Agent暴力7] TokenBudget 遭遇提供方异常 usage（NaN / 负数）时预算彻底失效变无限额度", () => {
  const budget = new TokenBudget(1_000);
  const res = budget.reserve(300, 500);
  assert.ok(res);
  // 模拟第三方 OpenAI 兼容服务返回畸形 usage（NaN 或负数）
  res.settle({ inputTokens: Number.NaN, outputTokens: 50 });
  assert.equal(budget.exhausted(), false);
  // 若未防御 NaN，available 会变成 NaN，后续 reserve(999999) 的 `output < 128` 恒为 false，直接无限放行！
  const next = budget.reserve(999_999, 2_048);
  assert.equal(next, null, `异常 NaN usage 击穿了 TokenBudget，竟放行了 999,999 tokens 的请求: ${JSON.stringify(next)}`);
});

test("[子Agent暴力8] parseDelegationPlan 缺少任务数量上限，恶意/幻觉模型可一次性提交 150 个并行子任务打爆资源", () => {
  const hugeAssignments = Array.from({ length: 150 }, (_, i) => ({
    task: `并行调研主题 ${i}`,
    role: "research",
    plan: ["搜索"],
    acceptance: ["找到依据"],
    factKeys: [`topic:item_${i}`],
  }));
  assert.throws(
    () => parseDelegationPlan({
      objective: "超大批量调研",
      reason: "测试并发上限",
      synthesis: "汇总",
      assignments: hugeAssignments,
    }),
    /上限|最多|超过/,
    "parseDelegationPlan 对 assignments 数量完全没有上限保护，直接放行了 150 个并发子任务！",
  );
});

test("[子Agent暴力9] 补证步返回空文本时，虽保留了 firstCandidate 已核验事实但状态错标为 failed 而非 partial", async () => {
  const s = store.createSession("u");
  const workspace = await mkdtemp(path.join(data, "subagent-empty-repair-"));
  await writeFile(path.join(workspace, "a.txt"), "核心数值：999 元\n");
  const orch = new SubagentOrchestrator();
  const parent = new ParentDelegation();
  let step = 0;
  const provider = {
    id: "test-empty-repair",
    async *stream() {
      step++;
      if (step === 1) {
        yield { type: "tool_call", call: { id: "c1", name: "read_file", arguments: JSON.stringify({ path: "a.txt", purpose: "读取证据", factKey: "metric:a" }) } };
        yield { type: "done", finishReason: "tool_calls", usage: { inputTokens: 200, outputTokens: 40 } };
        return;
      }
      if (step === 2) {
        // 第 2 步已拿到 metric:a 的合法事实（夹具 read_file 返回“受控工具结果”），但报告了 metric:b 缺失 -> 触发 repairedOutput 补证步
        yield { type: "text", delta: JSON.stringify({
          summary: "拿到 A，缺 B",
          checks: [{ index: 1, met: true, evidenceIds: ["E1.1"] }],
          facts: [{ key: "metric:a", value: "受控工具结果", quote: "受控工具结果", evidenceIds: ["E1.1"] }],
          unresolved: ["缺少 B"],
        }) };
        yield { type: "done", finishReason: "stop", usage: { inputTokens: 300, outputTokens: 80 } };
        return;
      }
      // 第 3 步补证时模型返回空白
      yield { type: "text", delta: "   " };
      yield { type: "done", finishReason: "stop", usage: { inputTokens: 300, outputTokens: 5 } };
    },
  };
  try {
    const task = orch.start({
      task: "核对 A 和 B",
      role: "research",
      paths: ["a.txt"],
      acceptance: ["核对 A"],
      factKeys: ["metric:a", "metric:b"],
      tools: ["read_file"],
    }, { userId: "u", sessionId: s.id, provider, workspace, disabled: {}, session: s }, { runId: "r-emp", inputId: "i-emp", parentCallId: "pc-emp" }, parent);
    const settled = await task.finished;
    assert.equal(settled.result.facts.length, 1);
    assert.equal(settled.status, "partial", `已保存有效核验事实时，补证步空白不应把终态标为 failed，实际为: ${settled.status}`);
  } finally {
    await parent.close();
    await orch.close();
  }
});

test("[子Agent暴力10] sendMessage 缺少正文长度与空白校验，可直接灌入空消息或超长 200k 字符串污染检查点", async () => {
  const s = store.createSession("u");
  const orch = new SubagentOrchestrator();
  let releaseStream;
  const hold = new Promise((resolve) => { releaseStream = resolve; });
  const provider = {
    id: "test-send-guard",
    async *stream() {
      await hold;
      yield { type: "text", delta: "完成" };
      yield { type: "done" };
    },
  };
  try {
    const { record, finished } = orch.start({ task: "测试运行中补充校验", role: "research", tools: [] },
      { userId: "u", sessionId: s.id, provider, workspace: data, disabled: {}, session: s },
      { runId: "r-send", inputId: "i-send" });
    // 等待 execute 注册 chat.save
    await new Promise((r) => setTimeout(r, 30));
    assert.throws(
      () => orch.sendMessage({ userId: "u", sessionId: s.id }, record.id, "   "),
      /不能为空|格式|内容/,
      "sendMessage 竟接受了纯空白消息！",
    );
    assert.throws(
      () => orch.sendMessage({ userId: "u", sessionId: s.id }, record.id, "巨".repeat(50_000)),
      /过长|上限|长度/,
      "sendMessage 竟直接接受了 50,000 字超长补充消息！",
    );
    releaseStream();
    await finished;
  } finally {
    await orch.close();
  }
});

test("[回归#4&#5&#6&#7] 执行分支 edit_file 误判微调、多跳恢复传承检查点、只声明 writePaths 续聊与微调路径加固", async () => {
  const workspace = await mkdtemp(path.join(data, "subagent-reg-"));
  await writeFile(path.join(workspace, "app.ts"), "export const v = 1;\n");
  await writeFile(path.join(workspace, ".npmrc"), "//token\n");
  await writeFile(path.join(workspace, "real.txt"), "hello\n");
  await symlink(path.join(workspace, "real.txt"), path.join(workspace, "link.txt"));
  await import("node:fs/promises").then(({ mkdir, writeFile: wf }) =>
    Promise.all([
      mkdir(path.join(workspace, ".git"), { recursive: true }).then(() => wf(path.join(workspace, ".git", "config"), "[core]\n")),
      mkdir(path.join(workspace, ".task-home"), { recursive: true }).then(() => wf(path.join(workspace, ".task-home", "env.txt"), "SECRET=1\n")),
    ]),
  );

  // #7: resolveRevisionFile 拒绝保留目录/凭据文件与工作区符号链接
  assert.throws(() => resolveRevisionFile(workspace, ".git/config"));
  assert.throws(() => resolveRevisionFile(workspace, ".npmrc"));
  assert.throws(() => resolveRevisionFile(workspace, ".task-home/env.txt"));
  assert.throws(() => resolveRevisionFile(workspace, "link.txt"));
  assert.doesNotThrow(() => resolveRevisionFile(workspace, "real.txt"));

  const registry = overrides["packages/tool-runtime/src/index.ts"];
  const saved = { ...registry };
  const extra = [readText, writeText, editFile];
  const byName = new Map(extra.map((t) => [t.spec.name, t]));
  registry.findTool = (name) => byName.get(name) ?? saved.findTool(name);
  registry.toolSpecs = () => [...saved.toolSpecs().filter(({ name }) => !byName.has(name)), ...extra.map(({ spec }) => spec)];

  const s = store.createSession("u");
  const owner = { sessionId: s.id, userId: "u" };
  const orch = new SubagentOrchestrator();
  const parent = new ParentDelegation();
  try {
    // #4: 首次运行 implementation 调用 edit_file 后中断，isFileRevision 仍应为 false，允许父轮恢复
    // 等待第二次模型请求代表首次写入工具已经返回，消除机器负载对 40ms 定时器的干扰。
    const edited = Promise.withResolvers();
    let firstDone;
    const holdEdit = new Promise((r) => { firstDone = r; });
    const editCtrl = new AbortController();
    let eStep = 0;
    const editProvider = {
      id: "edit-impl",
      async *stream() {
        eStep++;
        if (eStep === 1) {
          yield { type: "tool_call", call: { id: "ed1", name: "edit_file", arguments: JSON.stringify({ path: "app.ts", old_string: "v = 1", new_string: "v = 2" }) } };
          yield { type: "done", finishReason: "tool_calls" };
          return;
        }
        edited.resolve();
        await holdEdit;
        yield { type: "done", finishReason: "stop" };
      },
    };
    const t1 = orch.start(
      { task: "修改 app.ts", role: "implementation", paths: ["app.ts"], writePaths: ["app.ts"], tools: ["read_file", "edit_file"] },
      { ...owner, workspace, provider: editProvider, disabled: {}, session: s, signal: editCtrl.signal, confirm: async () => true },
      { runId: "r-edit", inputId: "i-edit", parentCallId: "pc-edit" },
      parent,
    );
    await Promise.race([edited.promise, t1.finished]);
    editCtrl.abort();
    firstDone();
    const rec1 = await t1.finished;
    assert.ok(rec1.writeAttempts?.includes("app.ts"));
    assert.equal(isFileRevision(rec1), false);
    const preview = await runSubagentTool(
      { id: "prev1", name: "recover_subagent_tasks", arguments: "{}" },
      { ...owner, workspace, provider: editProvider, disabled: {}, session: s, parent: new ParentDelegation(), origin: { runId: "r-rec", inputId: "i-rec", parentCallId: "pc-rec" }, interruptedInputId: "i-edit" },
    );
    const previewJson = JSON.parse(/```json\n([\s\S]+?)\n```/.exec(preview.content)[1]);
    assert.equal(previewJson.results[0].canRecover, true);

    // #5: 多跳恢复 Attempt 1 -> Attempt 2 中断前未重写入，Attempt 2 快照必须继承检查点；外部改动后 Attempt 3 拦截恢复
    const recCtrl = new AbortController();
    const recParent = new ParentDelegation();
    let holdRec;
    const waitRec = new Promise((r) => { holdRec = r; });
    const waitProvider = {
      id: "hop2",
      async *stream() {
        await waitRec;
        yield { type: "done", finishReason: "stop" };
      },
    };
    const [hop2] = await orch.recoverTasks(
      [rec1.id],
      { ...owner, workspace, provider: waitProvider, disabled: {}, session: s, signal: recCtrl.signal },
      { runId: "r-hop2", inputId: "i-hop2", parentCallId: "pc-hop2" },
      recParent,
      "i-edit",
    );
    await new Promise((r) => setTimeout(r, 30));
    recCtrl.abort();
    holdRec();
    const rec2 = await hop2.finished;
    assert.ok(rec2.writeAttempts?.includes("app.ts"));
    assert.ok(rec2.result?.writtenPaths?.includes("app.ts"));

    // 外部改动 app.ts 后，第 3 跳核验返回 changed 并拒绝自动恢复
    await writeFile(path.join(workspace, "app.ts"), "export const v = 999;\n");
    const recParent3 = new ParentDelegation();
    await assert.rejects(
      () => orch.recoverTasks(
        [rec1.id],
        { ...owner, workspace, provider: waitProvider, disabled: {}, session: s },
        { runId: "r-hop3", inputId: "i-hop3", parentCallId: "pc-hop3" },
        recParent3,
        "i-edit",
      ),
      /已被外部修改/,
    );

    // #6: 仅设 writePaths 省略 paths/contextFiles 的 implementation 任务，只读续聊不得报 403 且能读出所写文件
    let fStep = 0;
    let sawToolRead = false;
    const writeOnlyProvider = {
      id: "write-only",
      async *stream({ messages, tools }) {
        fStep++;
        if (fStep === 1) {
          yield { type: "tool_call", call: { id: "wo1", name: "write_file", arguments: JSON.stringify({ path: "out.txt", content: "生成正文" }) } };
          yield { type: "done", finishReason: "tool_calls" };
          return;
        }
        if (fStep === 2) {
          yield { type: "text", delta: "已写入 out.txt" };
          yield { type: "done", finishReason: "stop" };
          return;
        }
        if (fStep === 3) {
          assert.ok(tools.some((t) => t.name === "read_file"));
          for (const execTool of EXECUTION_TOOLS) {
            assert.equal(tools.some((t) => t.name === execTool), false);
          }
          yield { type: "tool_call", call: { id: "wo-read", name: "read_file", arguments: JSON.stringify({ path: "out.txt" }) } };
          yield { type: "done", finishReason: "tool_calls" };
          return;
        }
        sawToolRead = messages.some((m) => m.role === "tool" && m.content.includes("生成正文"));
        yield { type: "text", delta: "已说明 out.txt" };
        yield { type: "done", finishReason: "stop" };
      },
    };
    const woTask = await orch.start(
      { task: "写入 out.txt", role: "implementation", writePaths: ["out.txt"], tools: ["read_file", "write_file"] },
      { ...owner, workspace, provider: writeOnlyProvider, disabled: {}, session: s, confirm: async () => true },
      { runId: "r-wo", inputId: "i-wo", parentCallId: "pc-wo" },
      parent,
    ).finished;
    assert.equal(woTask.status, "completed");
    const followup = await orch.continueTask(
      "解释刚才写的 out.txt",
      undefined,
      { ...owner, workspace, provider: writeOnlyProvider, disabled: {}, session: s },
      { runId: "r-wo-follow", inputId: "i-wo-follow", retryOf: woTask.id },
    ).finished;
    assert.equal(followup.status, "completed");
    assert.equal(sawToolRead, true);
  } finally {
    Object.assign(registry, saved);
    await parent.close();
    await orch.close();
  }
});

test("[回归#12&#15&#17&#19] 预算封顶与保底、blocked 核验与取消穿透、grep 证据 source、非结构化与 revise 行为", async () => {
  const workspace = await mkdtemp(path.join(data, "subagent-reg2-"));
  await writeFile(path.join(workspace, "a.txt"), "TODO 核对清单\n");
  const s = store.createSession("u");
  const owner = { sessionId: s.id, userId: "u" };

  // #12A: 非 implementation 默认预算在 1M 窗口下封顶 MAX_TASK_TOKENS
  assert.equal(budgetLimits("research", {}, 1_000_000).tokens, MAX_TASK_TOKENS);

  // #15A: blocked 状态写入检查点纳入 getInterruptedWrites & verifyTaskWrites，且已取消 signal 必须抛出 AbortError
  const expected = Buffer.from("expected-bytes");
  await writeFile(path.join(workspace, "b.txt"), expected);
  const { record: blkRec } = registerTask(
    owner,
    { runId: "r-blk", inputId: "i-blk", parentCallId: "pc-blk" },
    { task: "写 b.txt", role: "implementation", writePaths: ["b.txt"] },
    "implementation",
    budgetLimits("implementation", {}, 64_000),
    "k-blk",
    "fp-blk",
  );
  const blkWritesInput = {
    fileWrites: [{ path: "b.txt", beforeHash: null, expectedHash: hashFileBytes(expected) }],
    writtenPaths: ["b.txt"],
  };
  settleTask(owner, blkRec.id, {
    status: "blocked", summary: "", acceptance: [], facts: [], unresolved: [],
    progress: emptyProgress(), evidence: [], writtenPaths: ["b.txt"],
  }, undefined, blkWritesInput);
  const blkTask = getSubagentTask(owner, blkRec.id);
  const blkWrites = getInterruptedWrites(owner, blkRec.id);
  assert.equal(blkWrites.length, 1);
  assert.deepEqual(await verifyTaskWrites(workspace, blkTask, blkWrites), [{ path: "b.txt", status: "matches-expected" }]);
  const abortCtrl = new AbortController();
  abortCtrl.abort();
  await assert.rejects(() => verifyTaskWrites(workspace, blkTask, blkWrites, abortCtrl.signal));

  // #15B: 中断任务被 continueTask 接管后，listRecoverableDelegations 标 branched=true 且 canRecover=false
  const orch = new SubagentOrchestrator();
  const { record: interTask } = registerTask(
    owner,
    { runId: "r-br", inputId: "i-br", parentCallId: "pc-br" },
    { task: "调研文档", role: "research", tools: [] },
    "research",
    budgetLimits("research", {}, 32_000),
    "k-br",
    "fp-br",
  );
  settleTask(owner, interTask.id, {
    status: "interrupted", summary: "中断", acceptance: [], facts: [], unresolved: [],
    progress: emptyProgress(), evidence: [],
  });
  setSubagentChatActive(owner, interTask.id, true);
  const follow = await orch.continueTask(
    "补充追问",
    undefined,
    { ...owner, workspace, provider: { id: "noop", async *stream() { yield { type: "text", delta: "已续聊" }; yield { type: "done" }; } }, disabled: {}, session: s },
    { runId: "r-br-follow", inputId: "i-br-follow", retryOf: interTask.id },
  ).finished;
  assert.equal(follow.status, "completed");
  const recoverableEntries = listRecoverableDelegations(owner, "i-br");
  assert.equal(recoverableEntries[0].branched, true);
  const brPreview = await runSubagentTool(
    { id: "br-prev", name: "recover_subagent_tasks", arguments: "{}" },
    { ...owner, workspace, provider: { id: "noop", async *stream() {} }, disabled: {}, session: s, parent: new ParentDelegation(), origin: { runId: "r-br2", inputId: "i-br2", parentCallId: "pc-br2" }, interruptedInputId: "i-br" },
  );
  const brJson = JSON.parse(/```json\n([\s\S]+?)\n```/.exec(brPreview.content)[1]);
  assert.equal(brJson.results[0].canRecover, false);

  // #15C: recoverTasks 在 verifyTaskWrites 异步期间父轮关闭时必须在进事务前拒绝登记
  const { record: wRec } = registerTask(
    owner,
    { runId: "r-close", inputId: "i-close", parentCallId: "pc-close" },
    { task: "写 c.txt", role: "implementation", writePaths: ["c.txt"] },
    "implementation",
    budgetLimits("implementation", {}, 64_000),
    "k-close",
    "fp-close",
  );
  await writeFile(path.join(workspace, "c.txt"), "v1");
  settleTask(owner, wRec.id, { status: "interrupted", summary: "", acceptance: [], facts: [], unresolved: [], progress: emptyProgress(), evidence: [] }, undefined, {
    fileWrites: [{ path: "c.txt", beforeHash: null, expectedHash: hashFileBytes(Buffer.from("v1")) }],
    writtenPaths: ["c.txt"],
  });
  const closingParent = new ParentDelegation();
  const realHashModule = load("packages/workspace/src/file-fingerprint.ts");
  // 直接触发一次带异步停顿的 verify：关闭 parent 发生在恢复校验期间
  const closeSoon = setTimeout(() => { void closingParent.close(); }, 1);
  // 若 readFileHash 太快，用 readFileHash hook 确保并发时序可复现
  const origReadHash = realHashModule.readFileHash;
  realHashModule.readFileHash = async (...args) => {
    await closingParent.close();
    return origReadHash(...args);
  };
  try {
    await assert.rejects(
      () => orch.recoverTasks(
        [wRec.id],
        { ...owner, workspace, provider: { id: "noop", async *stream() {} }, disabled: {}, session: s },
        { runId: "r-close2", inputId: "i-close2", parentCallId: "pc-close2" },
        closingParent,
        "i-close",
      ),
      /已经结束|关闭/,
    );
  } finally {
    clearTimeout(closeSoon);
    realHashModule.readFileHash = origReadHash;
  }

  // #17: 无 path 的 grep 工具记录 proof.source === "."
  const registry = overrides["packages/tool-runtime/src/index.ts"];
  const savedReg = { ...registry };
  const grepTool = {
    spec: { name: "grep", description: "搜索", parameters: { type: "object", properties: { pattern: { type: "string" }, path: { type: "string" } }, required: ["pattern"] } },
    run: async ({ pattern }) => ({ content: `a.txt:1: ${pattern} 核对清单` }),
  };
  registry.findTool = (name) => (name === "grep" ? grepTool : savedReg.findTool(name));
  registry.toolSpecs = () => [...savedReg.toolSpecs().filter((t) => t.name !== "grep"), grepTool.spec];
  try {
    let gStep = 0;
    const grepTask = await orch.start(
      { task: "搜索 TODO", role: "review", paths: ["."], tools: ["grep"] },
      { ...owner, workspace, provider: {
        id: "grep-test",
        async *stream() {
          gStep++;
          if (gStep === 1) yield { type: "tool_call", call: { id: "g1", name: "grep", arguments: JSON.stringify({ pattern: "TODO" }) } };
          else yield { type: "text", delta: "找到 TODO" };
          yield { type: "done", finishReason: gStep === 1 ? "tool_calls" : "stop" };
        },
      }, disabled: {}, session: s },
      { runId: "r-grep", inputId: "i-grep", parentCallId: "pc-grep" },
      new ParentDelegation(),
    ).finished;
    assert.equal(grepTask.evidence[0].source, ".");

    // #12B: structured 最终交付步在仅剩约 600 token 时可走 128-token 兜底收尾，不会提前 abort 为 budget blocked
    let fbStep = 0;
    const fallbackBudgetTask = await orch.start(
      { task: "精简结构化交付", role: "review", paths: ["a.txt"], tools: ["grep"], acceptance: ["确认 TODO"], factKeys: ["k:1"], budget: { steps: 2, tokens: 12_000 } },
      { ...owner, workspace, contextWindow: 12_000, provider: {
        id: "budget-fallback",
        async *stream() {
          fbStep++;
          if (fbStep === 1) {
            yield { type: "tool_call", call: { id: "fb1", name: "grep", arguments: JSON.stringify({ pattern: "TODO", path: "a.txt", factKey: "k:1" }) } };
            yield { type: "done", finishReason: "tool_calls", usage: { inputTokens: 10_600, outputTokens: 100 } };
            return;
          }
          yield { type: "text", delta: JSON.stringify({
            summary: "ok",
            checks: [{ index: 1, met: true, evidenceIds: ["E1.1"] }],
            facts: [{ key: "k:1", value: "TODO 核对清单", quote: "TODO 核对清单", evidenceIds: ["E1.1"] }],
            unresolved: [],
          }) };
          yield { type: "done", finishReason: "stop", usage: { inputTokens: 200, outputTokens: 100 } };
        },
      }, disabled: {}, session: s },
      { runId: "r-fb", inputId: "i-fb", parentCallId: "pc-fb" },
      new ParentDelegation(),
    ).finished;
    assert.equal(fallbackBudgetTask.status, "completed");

    // #19A: 非结构化最后一步不注入 JSON 要求，且空文本保留已有 summary 与证据返回 partial
    let lastReqContent = "";
    let uStep = 0;
    const unstructTask = await orch.start(
      { task: "总结要点", role: "review", paths: ["."], tools: ["grep"], budget: { steps: 2 } },
      { ...owner, workspace, provider: {
        id: "unstruct-empty",
        async *stream({ messages }) {
          uStep++;
          if (uStep === 1) {
            yield { type: "tool_call", call: { id: "ug1", name: "grep", arguments: JSON.stringify({ pattern: "TODO" }) } };
            yield { type: "done", finishReason: "tool_calls" };
            return;
          }
          lastReqContent = messages.at(-1).content;
          yield { type: "text", delta: "   " };
          yield { type: "done", finishReason: "stop" };
        },
      }, disabled: {}, session: s },
      { runId: "r-unstruct", inputId: "i-unstruct", parentCallId: "pc-unstruct" },
      new ParentDelegation(),
    ).finished;
    assert.equal(lastReqContent.includes("简短 JSON"), false);
    assert.equal(unstructTask.status, "partial");
    assert.equal(unstructTask.progress.blockers[0]?.code, "model");

    // #19B: reviewCandidate 返回 revise 后清 closing=false（后续步仍开放工具）且不覆盖已有 firstCandidate
    let rvStep = 0;
    let toolSeenAfterRevise = false;
    const reviseTask = await orch.start(
      { task: "复核补证", role: "review", paths: ["a.txt"], tools: ["grep"], acceptance: ["核对"], factKeys: ["k:1"], budget: { steps: 6 } },
      { ...owner, workspace, provider: {
        id: "revise-closing",
        async *stream({ messages, tools }) {
          if (messages[0].content.includes("收尾复核")) {
            yield { type: "text", delta: JSON.stringify({ action: "revise", reason: "继续补读原文" }) };
            yield { type: "done", finishReason: "stop" };
            return;
          }
          rvStep++;
          if (rvStep === 1) {
            yield { type: "tool_call", call: { id: "rv1", name: "grep", arguments: JSON.stringify({ pattern: "TODO", path: "a.txt", factKey: "k:1" }) } };
            yield { type: "done", finishReason: "tool_calls" };
            return;
          }
          if (rvStep === 2) {
            // 先经历一次输出截断，把 closing 置为 true
            yield { type: "text", delta: "半截输出" };
            yield { type: "done", finishReason: "length" };
            return;
          }
          if (rvStep === 3) {
            // 触发 review-check，要求 revise
            yield { type: "text", delta: JSON.stringify({
              summary: "初稿结论",
              checks: [{ index: 1, met: true, evidenceIds: ["E1.1"] }],
              facts: [{ key: "k:1", value: "TODO 核对清单", quote: "TODO 核对清单", evidenceIds: ["E1.1"] }],
              unresolved: [],
              review: { reason: "仍需复核", evidenceIds: ["E1.1"] },
            }) };
            yield { type: "done", finishReason: "stop" };
            return;
          }
          if (rvStep === 4) {
            toolSeenAfterRevise = Array.isArray(tools) && tools.length > 0;
            yield { type: "text", delta: JSON.stringify({
              summary: "复核后最终结论",
              checks: [{ index: 1, met: true, evidenceIds: ["E1.1"] }],
              facts: [{ key: "k:1", value: "TODO 核对清单", quote: "TODO 核对清单", evidenceIds: ["E1.1"] }],
              unresolved: [],
            }) };
            yield { type: "done", finishReason: "stop" };
          }
        },
      }, disabled: {}, session: s },
      { runId: "r-revise", inputId: "i-revise", parentCallId: "pc-revise" },
      new ParentDelegation(),
    ).finished;
    assert.equal(reviseTask.status, "completed");
    assert.equal(toolSeenAfterRevise, true);
  } finally {
    Object.assign(registry, savedReg);
    await orch.close();
  }
});
