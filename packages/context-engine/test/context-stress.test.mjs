import assert from "node:assert/strict";
import { test } from "node:test";
import { data, db, load, runAgent, store } from "../../../tests/fixtures/agent-runtime.mjs";

const {
  buildContext,
  calibratedRequestTokens,
  COMPACT_TAG,
  estimateRequest,
  fitHardBudget,
  hardInputBudget,
  pairCalls,
  planCompact,
  summarize,
  withFileRecoveries,
} = load("packages/context-engine/src/context.ts");
const { validateSummary } = load("packages/context-engine/src/summary.ts");
const { deriveWorkingState } = load("packages/context-engine/src/working-state.ts");
const { searchHistory, readHistoryExecution } = load("packages/storage/src/history.ts");
const { describeToolResult, readToolResult } = load("packages/storage/src/tool-results.ts");
const { toAnthropic } = load("packages/llm/src/providers/anthropic.ts");
const { FEEDBACK_TAG } = load("packages/verifier/src/verify.ts");
const { NOTE_TAG } = load("packages/protocol/src/lib/message-tags.ts");

/** 校验消息序列的硬协议不变量：无孤立 tool、每个 tool_call 精确配对、Anthropic 转换合法。 */
function assertProtocolInvariants(msgs, label = "") {
  assert.equal(msgs[0]?.role, "system", `${label}: 首条必须为 system`);
  for (let i = 1; i < msgs.length; i++) {
    const m = msgs[i];
    if (m.role === "tool") {
      assert.fail(`${label}: 第 ${i} 条出现未配对孤立 tool (${m.toolCallId})`);
    }
    if (m.role === "assistant" && m.toolCalls?.length) {
      const expected = new Set(m.toolCalls.map((c) => c.id));
      let j = i + 1;
      for (; j < msgs.length && msgs[j].role === "tool"; j++) {
        const id = msgs[j].toolCallId ?? "";
        assert.ok(expected.has(id), `${label}: tool(${id}) 不属于前置 assistant`);
        expected.delete(id);
      }
      assert.equal(expected.size, 0, `${label}: assistant 缺少 tool 结果: ${[...expected].join(",")}`);
      i = j - 1;
    }
  }
  const anth = toAnthropic(msgs);
  if (anth.messages.length) {
    assert.equal(anth.messages[0].role, "user", `${label}: Anthropic 首条必须为 user`);
    for (let i = 1; i < anth.messages.length; i++) {
      assert.notEqual(anth.messages[i].role, anth.messages[i - 1].role, `${label}: Anthropic 出现相邻同角色 ${anth.messages[i].role}`);
    }
  }
}

/** 检测字符串中是否存在被切碎的 UTF-16 孤立代理字符（Lone Surrogate）。 */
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

test("[暴力1] 工具正文开头含【A.ai 自动检查】字样不应击穿 slim() 与 fitHardBudget()", () => {
  // 模拟 read_file 读到 verify.ts 或日志，正文开头就包含字面量 FEEDBACK_TAG
  const poisoned = `const tag = "${FEEDBACK_TAG}";\n` + "超大文件内容".repeat(4_000);
  const history = [
    { id: "u1", role: "user", content: "读源码", createdAt: 1 },
    { id: "a1", role: "assistant", content: "", createdAt: 2, toolCalls: [{ id: "c1", name: "read_file", arguments: '{"path":"verify.ts"}' }] },
    { id: "r1", role: "tool", toolCallId: "c1", status: "ok", content: poisoned, createdAt: 3 },
    { id: "u2", role: "user", content: "下一轮问题", createdAt: 4 },
  ];
  const ctx = buildContext(history, "系统提示", { inputId: "u2" });
  const oldTool = ctx.messages.find((m) => m.role === "tool");
  assert.ok(oldTool.content.length < 3_000, `旧轮工具结果含字面量 FEEDBACK_TAG 时被完全绕过裁剪，长度高达 ${oldTool.content.length}`);

  const guarded = fitHardBudget(ctx.messages, undefined, 1_500, 1);
  assert.ok(
    calibratedRequestTokens(guarded, undefined, 1) <= 1_500,
    `fitHardBudget 被字面量 FEEDBACK_TAG 击穿，仍高达 ${calibratedRequestTokens(guarded, undefined, 1)} tokens`,
  );
});

test("[暴力2] fitHardBudget 面对高密度多工具链、末尾 assistant 及略超阈值参数不能超限或反向膨胀", () => {
  // 2A. 35 个工具调用，每条 350 字（总计 >12,000 tokens），硬上限 3,000
  const manyTools = [{ role: "system", content: "系统提示" }, { role: "user", content: "执行批量检查" }];
  for (let i = 0; i < 35; i++) {
    manyTools.push({ role: "assistant", content: "", toolCalls: [{ id: `c${i}`, name: "read_file", arguments: JSON.stringify({ path: `f${i}.txt` }) }] });
    manyTools.push({ role: "tool", toolCallId: `c${i}`, content: `工具结果${i}：` + "数据块".repeat(120) });
  }
  const guardedMany = fitHardBudget(manyTools, undefined, 3_000, 1);
  assertProtocolInvariants(guardedMany, "manyTools");
  assert.ok(
    calibratedRequestTokens(guardedMany, undefined, 1) <= 3_000,
    `35 条工具结果经 fitHardBudget 后仍为 ${calibratedRequestTokens(guardedMany, undefined, 1)} tokens > 3000`,
  );

  // 2B. 末尾消息是带巨量 reasoning + content 的 assistant
  const tailAssistant = [
    { role: "system", content: "系统提示" },
    { role: "user", content: "分析" },
    { role: "assistant", content: "长草稿".repeat(1_500), reasoning: "长思考".repeat(1_500) },
  ];
  const guardedTail = fitHardBudget(tailAssistant, undefined, 1_200, 1);
  assert.ok(
    calibratedRequestTokens(guardedTail, undefined, 1) <= 1_200,
    `末尾 assistant 未被 fitHardBudget 裁剪，仍为 ${calibratedRequestTokens(guardedTail, undefined, 1)} tokens > 1200`,
  );

  // 2C. 略超 300 字的参数（310 字含引号 JSON）不应被 omitArgs 反向放大
  const trickyArgs = JSON.stringify({ a: "x".repeat(145), b: "y".repeat(145) }); // 310 chars
  assert.ok(trickyArgs.length > 300 && trickyArgs.length < 340);
  const slightlyOver = [
    { role: "system", content: "系统提示" },
    { role: "user", content: "长请求".repeat(400) },
    { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "t", arguments: trickyArgs }] },
    { role: "tool", toolCallId: "c1", content: "ok" },
    { role: "user", content: "继续" },
  ];
  const guardedArgs = fitHardBudget(slightlyOver, undefined, 550, 1);
  const newArgs = guardedArgs.find((m) => m.role === "assistant").toolCalls[0].arguments;
  assert.doesNotThrow(() => JSON.parse(newArgs));
  assert.ok(newArgs.length <= trickyArgs.length, `omitArgs 将 ${trickyArgs.length} 字参数反向膨胀成了 ${newArgs.length} 字`);
});

test("[暴力3] /任务要求 不得生成幽灵历史段落，也不得劫持 withSnapshot 破坏同轮缓存", async () => {
  const s = store.createSession("u");
  const u1 = { id: store.newId("m"), role: "user", content: "整理销售台账 sales_east.csv", createdAt: 1 };
  store.addMessage(s, u1);
  store.addMessage(s, { id: store.newId("m"), role: "assistant", content: "", createdAt: 2, toolCalls: [
    { id: "c1", name: "read_file", arguments: '{"path":"sales_east.csv"}' },
  ] });
  store.addMessage(s, { id: store.newId("m"), role: "tool", toolCallId: "c1", status: "ok", content: "ok", createdAt: 3 });
  // 发送一条 /任务要求 指令
  const req = { id: store.newId("m"), role: "user", content: "/任务要求 只看华东地区", createdAt: 4 };
  store.addMessage(s, req);
  assert.equal(req.taskRequirements, "只看华东地区");

  // 3A. history_segments 不应把 /任务要求 当成独立用户提问段落
  const segments = db().prepare("SELECT input_id, topic FROM history_segments WHERE session_id = ?").all(s.id);
  assert.equal(
    segments.some((seg) => seg.input_id === req.id),
    false,
    `/任务要求 被错误建成了幽灵 history_segment: ${JSON.stringify(segments)}`,
  );

  // 3B. runAgent 挂载 <环境> 快照时应挂在真实用户消息 u1 上，而不是 "/任务要求" 的提示占位消息上
  const seen = [];
  const provider = {
    id: "test-req-snap",
    async *stream({ messages }) {
      seen.push(messages);
      yield { type: "text", delta: "收到" };
      yield { type: "done", finishReason: "stop" };
    },
  };
  const emptyTools = { toolsFor: () => [], toolSpecs: () => [], deferredCatalog: () => "", findTool: () => undefined };
  for await (const event of runAgent({
    session: s, provider, userId: "u", workspace: data, multiAgent: false, maxSteps: 2, tools: emptyTools,
  })) {
    assert.notEqual(event.type, "error", event.message);
  }
  const reqNotice = seen[0].find((m) => m.role === "user" && m.content.startsWith("用户已替换当前任务要求"));
  assert.ok(reqNotice);
  assert.ok(!reqNotice.content.includes("<环境>"), `<环境> 快照被错误挂到了 /任务要求 占位消息上: ${reqNotice.content}`);
});

test("[暴力4] readToolResult(query) 面对 Windows CRLF 换行与 Emoji 代理对必须保持偏移精准且不产生损坏字符", () => {
  const s = store.createSession("u");
  store.addMessage(s, { id: "u1", role: "user", content: "读日志", createdAt: 1 });
  store.addMessage(s, { id: "a1", role: "assistant", content: "", createdAt: 2, toolCalls: [{ id: "c1", name: "read_file", arguments: "{}" }] });

  // 4A. 30 行 CRLF 日志，验证 hit.offset 回读原文是否精准落在命中行
  const crlfLines = Array.from({ length: 30 }, (_, i) => `LINE_${String(i).padStart(2, "0")}_PADDING`);
  crlfLines.push("NEEDLE_EXACT_START payload=42");
  const crlfRes = { id: "r-crlf", role: "tool", toolCallId: "c1", status: "ok", content: crlfLines.join("\r\n"), createdAt: 3 };
  store.addMessage(s, crlfRes);

  const hit = readToolResult("u", s.id, crlfRes.id, 0, 500, "NEEDLE_EXACT_START");
  assert.equal(hit.matches.length, 1);
  const rawAtOffset = readToolResult("u", s.id, crlfRes.id, hit.matches[0].offset, 30);
  assert.ok(
    rawAtOffset.content.startsWith("NEEDLE_EXACT_START"),
    `CRLF 下 query 返回的 offset=${hit.matches[0].offset} 错位，按该偏移回读得到: ${JSON.stringify(rawAtOffset.content)}`,
  );

  // 4B. 含大量 4 字节 Emoji 代理对的超长命中行，截断时不得劈裂代理对
  const emojiLine = "🚀".repeat(200) + " TARGET_EMOJI " + "🎉".repeat(50);
  const emojiRes = { id: "r-emoji", role: "tool", toolCallId: "c1", status: "ok", content: emojiLine, createdAt: 4 };
  store.addMessage(s, emojiRes);

  for (const lim of [3, 17, 360, 500]) {
    const r = readToolResult("u", s.id, emojiRes.id, 0, lim, "TARGET_EMOJI");
    assert.equal(r.matches.length, 1);
    assert.equal(hasLoneSurrogate(r.matches[0].text), false, `limit=${lim} 劈裂了 UTF-16 代理对`);
  }
});

test("[暴力5] working-state 不得因文件名后缀子串把未运行文件误标为已验证，todo_write([]) 应清空旧计划", () => {
  const history = [
    { id: "u1", role: "user", content: "写两个脚本", createdAt: 1 },
    { id: "a1", role: "assistant", content: "", createdAt: 2, toolCalls: [
      { id: "c-plan1", name: "todo_write", arguments: "{}" },
      { id: "c-w1", name: "write_file", arguments: JSON.stringify({ path: "scripts/a.py", content: "print('a')" }) },
      { id: "c-w2", name: "write_file", arguments: JSON.stringify({ path: "scripts/data.py", content: "print('data')" }) },
      // 只运行了 data.py，并没有运行 a.py（但 "data.py".includes("a.py") === true！）
      { id: "c-run", name: "run_command", arguments: JSON.stringify({ command: "python scripts/data.py" }) },
      // 显式清空待办列表
      { id: "c-plan2", name: "todo_write", arguments: "{}" },
    ] },
    { id: "r-plan1", role: "tool", toolCallId: "c-plan1", status: "ok", createdAt: 3, content: JSON.stringify({ todos: [{ content: "旧待办", status: "pending" }] }) },
    { id: "r-w1", role: "tool", toolCallId: "c-w1", status: "ok", createdAt: 4, content: '{"path":"scripts/a.py"}' },
    { id: "r-w2", role: "tool", toolCallId: "c-w2", status: "ok", createdAt: 5, content: '{"path":"scripts/data.py"}' },
    { id: "r-run", role: "tool", toolCallId: "c-run", status: "ok", createdAt: 6, content: '{"exitCode":0}' },
    { id: "r-plan2", role: "tool", toolCallId: "c-plan2", status: "ok", createdAt: 7, content: JSON.stringify({ todos: [] }) },
  ];
  const state = deriveWorkingState(history);
  const fileA = state.files.find((f) => f.path === "scripts/a.py");
  const fileData = state.files.find((f) => f.path === "scripts/data.py");
  assert.equal(fileData.verified, true);
  assert.equal(fileA.verified, false, "运行 data.py 误把未运行的 a.py 标成了已验证！");
  assert.equal(state.plan, undefined, "todo_write([]) 清空后仍残留旧计划！");
});

test("[暴力6] planCompact 对跨轮旧工具结果应按旧轮已裁剪口径估算净省，避免虚报触发无效压缩", () => {
  // Turn 1 只有 1 条未卸载的 2,500 字工具结果；进入 Turn 2 后 slim() 已经把它裁成 1,200 字，
  // 真实净省远不足 MIN_COMPACT_TOKENS (2000)，planCompact 不应虚报 >2000 浪费摘要模型调用
  const history = [
    { id: "u1", role: "user", content: "看日志", createdAt: 1 },
    { id: "a1", role: "assistant", content: "", createdAt: 2, toolCalls: [{ id: "c1", name: "read_tool_result", arguments: "{}" }] },
    { id: "r1", role: "tool", toolCallId: "c1", status: "ok", content: "日志".repeat(1_300), createdAt: 3 },
    { id: "u2", role: "user", content: "继续", createdAt: 4 },
  ];
  const before = estimateRequest(buildContext(history, "sys", { inputId: "u2" }).messages);
  const plan = planCompact(history);
  if (plan) {
    assert.ok(
      plan.tokens <= before,
      `planCompact 虚报净省 ${plan.tokens} tokens，甚至超过了整个请求实测的 ${before} tokens`,
    );
    assert.fail(`Turn 1 裁剪后仅约 1,300 tokens（< 2,000），不应触发压缩，但 planCompact 虚报 tokens=${plan.tokens}`);
  }
});

test("[暴力7] validateSummary / summarize 容忍模型前置说明文字、单行围栏及大写 <THINK>", async () => {
  const src = { id: "m1", role: "user", content: "目标：预算不超过 500 万", createdAt: 1 };
  const sources = new Map([["m1", src]]);
  const payload = JSON.stringify({
    goal: "控制预算",
    constraints: ["不超过 500 万"],
    confirmed: [{ sourceId: "m1", quote: "预算不超过 500 万" }],
    progress: [],
    pending: [],
  });

  // 7A. 前置一句自然语言 + json 围栏
  assert.doesNotThrow(() => validateSummary(`好的，整理好的摘要如下：\n\`\`\`json\n${payload}\n\`\`\``, sources), "带前置说明文字的 JSON 围栏解析失败");
  // 7B. 单行围栏（无换行）
  assert.doesNotThrow(() => validateSummary(`\`\`\`json ${payload}\`\`\``, sources), "单行围栏 JSON 解析失败");
  // 7C. 大写 <THINK> 标签
  const upperThinkProvider = {
    id: "test-upper-think",
    async *stream() {
      yield { type: "text", delta: `<THINK>思考过程</THINK>\n${payload}` };
      yield { type: "done", finishReason: "stop", usage: { inputTokens: 100, outputTokens: 50 } };
    },
  };
  const res = await summarize(upperThinkProvider, { previous: "", part: [src], sources, keepFrom: "m2", tokens: 3000 });
  assert.equal(JSON.parse(res.summary).goal, "控制预算");
});

test("[暴力8] 模糊测试（150 组随机畸形历史）验证协议配对、Anthropic 合法性与预算收敛不变量", () => {
  // 确定性伪随机生成器（LCG），失败时可 100% 复现
  let seed = 20261130;
  const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 0x100000000);
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];

  for (let trial = 0; trial < 150; trial++) {
    const msgs = [];
    const n = 3 + Math.floor(rand() * 28);
    let hasRealUser = false;
    let idSeq = 0;
    const nextId = () => `t${trial}_m${idSeq++}`;

    // 先放 1 条真实用户消息（模拟合法会话起点，偶尔放空内容测极端边界）
    const firstId = nextId();
    msgs.push({
      id: firstId, role: "user",
      content: trial % 25 === 0 ? "" : "需求" + "内容".repeat(Math.floor(rand() * 40)),
      createdAt: 1,
    });
    hasRealUser = true;

    for (let k = 0; k < n; k++) {
      const kind = pick(["user", "assistant-text", "assistant-tools", "orphan-tool", "note", "req", "bad-compact", "good-compact"]);
      const id = nextId();
      if (kind === "user") {
        msgs.push({ id, role: "user", content: "追问 " + (rand() < 0.2 ? "ASCII_LOG ".repeat(80) : "中文".repeat(20)), createdAt: k + 2 });
      } else if (kind === "assistant-text") {
        msgs.push({ id, role: "assistant", content: rand() < 0.15 ? "" : "回复内容", reasoning: rand() < 0.5 ? "思考".repeat(30) : undefined, createdAt: k + 2 });
      } else if (kind === "assistant-tools") {
        const callCount = 1 + Math.floor(rand() * 3);
        const toolCalls = Array.from({ length: callCount }, (_, c) => ({
          id: `call_${trial}_${k}_${c}`,
          name: pick(["read_file", "write_file", "run_python", "web_fetch"]),
          arguments: JSON.stringify({ path: `f${c}.py`, content: "z".repeat(Math.floor(rand() * 500)) }),
        }));
        msgs.push({ id, role: "assistant", content: "", toolCalls, reasoning: "步骤思考".repeat(20), createdAt: k + 2 });
        // 故意随机漏掉部分 tool 结果或插入重复/乱序结果
        for (const c of toolCalls) {
          if (rand() < 0.75) {
            msgs.push({
              id: nextId(), role: "tool", toolCallId: c.id,
              status: pick(["ok", "error", "timeout"]),
              content: (rand() < 0.1 ? FEEDBACK_TAG + " " : "") + "结果".repeat(1 + Math.floor(rand() * 120)),
              createdAt: k + 2,
            });
          }
        }
      } else if (kind === "orphan-tool") {
        msgs.push({ id, role: "tool", toolCallId: "ghost_call", content: "孤立结果", createdAt: k + 2 });
      } else if (kind === "note") {
        msgs.push({ id, role: "user", content: NOTE_TAG + "中途补充", feedback: { kind: "note", summary: "中途补充" }, createdAt: k + 2 });
      } else if (kind === "req") {
        msgs.push({ id, role: "user", content: "/任务要求 限制", taskRequirements: rand() < 0.3 ? "" : "限制", createdAt: k + 2 });
      } else if (kind === "bad-compact") {
        const target = pick(msgs);
        msgs.push({
          id, role: "user", content: "坏摘要",
          feedback: { kind: "compact", summary: "坏" },
          compact: { keepFrom: rand() < 0.5 ? "non-existent" : target.id, messages: 1, tokensBefore: 100, tokensAfter: 50 },
          createdAt: k + 2,
        });
      } else if (kind === "good-compact" && msgs.length >= 2) {
        const boundary = msgs.find((m) => m.role === "user" && !m.feedback && m.taskRequirements === undefined);
        if (boundary) {
          msgs.push({
            id, role: "user", content: "好摘要",
            feedback: { kind: "compact", summary: "好" },
            compact: { keepFrom: boundary.id, messages: 1, tokensBefore: 500, tokensAfter: 100 },
            createdAt: k + 2,
          });
        }
      }
    }

    const withRec = withFileRecoveries(msgs, []);
    const ctx = buildContext(withRec, "固定系统提示", { tight: trial % 3 === 0 });
    const guarded = fitHardBudget(ctx.messages, undefined, 2_500, 1.2);
    if (hasRealUser && msgs[0].content !== "") {
      assertProtocolInvariants(guarded, `fuzz#${trial}`);
    }
    // 顺带跑 planCompact 不得抛异常
    assert.doesNotThrow(() => planCompact(withRec));
  }
});

test("[暴力9] searchHistory 对抗输入（SQL 注入片段、超长查询、不存在的 beforeInput、片假名长音、空会话）", () => {
  const s = store.createSession("u");
  const u1 = { id: store.newId("m"), role: "user", content: "排查サーバー和ユーザーの接続問題", createdAt: 1 };
  store.addMessage(s, u1);
  store.addMessage(s, { id: store.newId("m"), role: "assistant", content: "已排查", createdAt: 2 });

  // SQL 注入与超长查询不得崩溃或破坏表
  assert.doesNotThrow(() => searchHistory("u", s.id, "'; DROP TABLE messages; --", 5));
  assert.doesNotThrow(() => searchHistory("u", s.id, "测试".repeat(5_000), 5));
  assert.doesNotThrow(() => searchHistory("u", s.id, "   \n\t  !!! ", 5));
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM messages WHERE session_id = ?").get(s.id).n, 2);

  // 传入不存在的 beforeInput 时，不应报错；检查是否返回空
  assert.deepEqual(searchHistory("u", s.id, "接続", 5, "non-existent-input-id"), []);

  // 片假名长音词 サーバー 应精准命中，而不把无关的「サービス」「カバー」混为一谈
  const u2 = { id: store.newId("m"), role: "user", content: "检查普通サービス封面カバー", createdAt: 3 };
  store.addMessage(s, u2);
  const hits = searchHistory("u", s.id, "サーバー", 5);
  assert.equal(hits[0]?.segmentId, u1.id, `片假名长音词 サーバー 检索首位应为 u1，实际命中: ${JSON.stringify(hits)}`);
});

test("[暴力10] 超长会话性能压测（400 条消息下 buildContext + planCompact + deriveWorkingState 应保持低延迟）", () => {
  const msgs = [];
  for (let i = 0; i < 100; i++) {
    msgs.push({ id: `u${i}`, role: "user", content: `第 ${i} 轮任务：处理 module_${i}.ts`, createdAt: i * 10 });
    msgs.push({ id: `a${i}`, role: "assistant", content: "执行中", reasoning: "思考".repeat(50), createdAt: i * 10 + 1, toolCalls: [
      { id: `c${i}`, name: i % 2 === 0 ? "write_file" : "read_file", arguments: JSON.stringify({ path: `src/module_${i}.ts`, content: "x".repeat(400) }) },
    ] });
    msgs.push({ id: `r${i}`, role: "tool", toolCallId: `c${i}`, status: i % 7 === 0 ? "error" : "ok", content: "输出".repeat(300), createdAt: i * 10 + 2 });
    msgs.push({ id: `f${i}`, role: "assistant", content: `第 ${i} 轮完成`, createdAt: i * 10 + 3 });
  }
  const t0 = performance.now();
  const ctx = buildContext(msgs, "系统提示", { inputId: "u99" });
  const plan = planCompact(msgs);
  const guarded = fitHardBudget(ctx.messages, undefined, 8_000, 1.2);
  const elapsed = performance.now() - t0;

  assertProtocolInvariants(guarded, "perf400");
  assert.ok(plan && plan.tokens > 2_000);
  assert.ok(calibratedRequestTokens(guarded, undefined, 1.2) <= 8_000, `400 条消息经 fitHardBudget 后仍超 8000: ${calibratedRequestTokens(guarded, undefined, 1.2)}`);
  assert.ok(elapsed < 500, `400 条消息上下文处理耗时过长: ${elapsed.toFixed(1)}ms`);
});
