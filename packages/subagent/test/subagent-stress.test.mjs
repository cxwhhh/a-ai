import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { data, load, store } from "../../../tests/fixtures/agent-runtime.mjs";

const { SubagentOrchestrator, runSubagentTool } = load("packages/subagent/src/subagent.ts");
const { ParentDelegation, parseDelegationPlan } = load("packages/subagent/src/delegation-policy.ts");
const { boundedContext, planChildCompaction, readEvidence, validateChildCompaction } = load("packages/subagent/src/context-boundary.ts");
const { assessResult, readReviewDecision } = load("packages/subagent/src/result-contract.ts");
const { StreamRepetition } = load("packages/subagent/src/loop-guard.ts");
const { TokenBudget } = load("packages/subagent/src/role-budget.ts");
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
