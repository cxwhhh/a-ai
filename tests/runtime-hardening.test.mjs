import assert from "node:assert/strict";
import { test } from "node:test";
import { load, store } from "./fixtures/agent-runtime.mjs";

const { toResponsesInput } = load("packages/llm/src/providers/openai-responses.ts");
const { toAnthropic } = load("packages/llm/src/providers/anthropic.ts");
const { CallGuard } = load("packages/agent-loop/src/guard.ts");
const { parseToolArgs } = load("packages/agent-loop/src/args.ts");
const { checkArgs } = load("packages/tool-runtime/src/validate.ts");
const { Verifier } = load("packages/verifier/src/verify.ts");
const { ScheduledRun } = load("packages/scheduler/src/index.ts");
const { db } = load("packages/storage/src/db.ts");
const { register } = load("packages/application/users/src/auth.ts");

test("OpenAI Responses 与 Anthropic raw 回放尊重上下文裁剪与孤立 toolCall 剔除", () => {
  const responsesMsg = {
    role: "assistant",
    content: "SHORT",
    toolCalls: [{ id: "call_keep", name: "write_file", arguments: '{"path":"a.txt","content":"<omitted>"}' }],
    raw: {
      provider: "openai-responses",
      source: "openai/gpt-6",
      items: [
        { type: "reasoning", encrypted_content: "enc_blob" },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "X".repeat(50_000) }] },
        { type: "function_call", call_id: "call_keep", name: "write_file", arguments: JSON.stringify({ path: "a.txt", content: "Y".repeat(50_000) }) },
        { type: "function_call", call_id: "call_orphan", name: "read_file", arguments: '{"path":"b.txt"}' },
      ],
    },
  };
  const replay = toResponsesInput(responsesMsg, "openai/gpt-6");
  // 加密思考保留；孤立 call_orphan 被过滤；call_keep 使用裁剪后 arguments；超大 message 文本替换为 SHORT
  assert.equal(replay.some((x) => x.type === "reasoning" && x.encrypted_content === "enc_blob"), true);
  assert.equal(replay.some((x) => x.call_id === "call_orphan"), false);
  const kept = replay.find((x) => x.call_id === "call_keep");
  assert.equal(kept.arguments, '{"path":"a.txt","content":"<omitted>"}');
  const textItem = replay.find((x) => x.role === "assistant");
  assert.equal(textItem.content, "SHORT");

  // 未裁剪时保持原 raw.items 完整不动
  const untrimmedResponses = toResponsesInput({
    role: "assistant",
    content: "hello",
    toolCalls: [{ id: "c1", name: "inspect", arguments: "{}" }],
    raw: {
      provider: "openai-responses",
      source: "openai/gpt-6",
      items: [
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "hello" }] },
        { type: "function_call", call_id: "c1", name: "inspect", arguments: "{}" },
      ],
    },
  }, "openai/gpt-6");
  assert.equal(untrimmedResponses[0].type, "message");

  // Anthropic raw.content 文本被压缩时也同步替换为裁剪后正文
  const anth = toAnthropic([
    { role: "user", content: "hi" },
    {
      role: "assistant",
      content: "SHORT",
      raw: {
        provider: "anthropic",
        content: [
          { type: "thinking", thinking: "plan", signature: "sig_1" },
          { type: "text", text: "Z".repeat(50_000) },
        ],
      },
    },
  ]);
  const blocks = anth.messages[1].content;
  assert.equal(blocks[0].type, "thinking");
  assert.equal(blocks[1].type, "text");
  assert.equal(blocks[1].text, "SHORT");
});

test("CallGuard 忽略 purpose 差异防止绕过，且成功后重置连续失败计数", () => {
  const guard = new CallGuard();
  const c1 = { id: "1", name: "read_file", arguments: JSON.stringify({ path: "missing.txt", purpose: "第 1 次读取" }) };
  const c2 = { id: "2", name: "read_file", arguments: JSON.stringify({ path: "missing.txt", purpose: "换一句理由重试" }) };
  const c3 = { id: "3", name: "read_file", arguments: JSON.stringify({ path: "missing.txt", purpose: "再换一句理由" }) };
  guard.after(c1, { id: "r1", role: "tool", content: "文件不存在", isError: true, createdAt: 1 });
  guard.after(c2, { id: "r2", role: "tool", content: "文件不存在", isError: true, createdAt: 2 });
  assert.match(guard.before(c3) ?? "", /已经失败 2 次/);

  const guard2 = new CallGuard();
  const same = { id: "a", name: "read_file", arguments: JSON.stringify({ path: "a.txt" }) };
  guard2.after(same, { id: "r1", role: "tool", content: "临时失败", isError: true, createdAt: 1 });
  guard2.after(same, { id: "r2", role: "tool", content: "读取成功", isError: false, createdAt: 2 });
  guard2.after(same, { id: "r3", role: "tool", content: "偶发失败", isError: true, createdAt: 3 });
  assert.equal(guard2.before(same), null);
});

test("CallGuard 累计微调参数后的 denied 同类错误并对连续失败的 delegate_tasks 熔断", () => {
  const guard = new CallGuard();
  const makeCall = (i) => ({ id: String(i), name: "delegate_tasks", arguments: JSON.stringify({ attempt: i }) });
  const r1 = guard.after(makeCall(1), { id: "t1", role: "tool", status: "denied", content: "子任务「A」请求的工具超出子 Agent 角色范围：write_file", isError: true, createdAt: 1 });
  assert.doesNotMatch(r1.content, /已经第/);
  const r2 = guard.after(makeCall(2), { id: "t2", role: "tool", status: "denied", content: "子任务「B」请求的工具超出子 Agent 角色范围：edit_file", isError: true, createdAt: 2 });
  assert.match(r2.content, /已经第 2 次出现同一类错误/);
  const r3 = guard.after(makeCall(3), { id: "t3", role: "tool", status: "denied", content: "子任务「C」请求的工具超出子 Agent 角色范围：run_python", isError: true, createdAt: 3 });
  assert.match(r3.content, /已经第 3 次出现同一类错误/);
  assert.equal(guard.before(makeCall(4)), null);
  guard.after(makeCall(4), { id: "t4", role: "tool", status: "denied", content: "子任务「D」无法使用所选工具 run_python", isError: true, createdAt: 4 });
  assert.match(guard.before(makeCall(5)) ?? "", /已连续 4 次.*不再重试/);

  // 成功一次后清空连续计数；无 content 的 denied 桩对象不抛异常。
  guard.after(makeCall(6), { id: "t6", role: "tool", status: "ok", content: "ok", isError: false, createdAt: 6 });
  assert.equal(guard.before(makeCall(7)), null);
  assert.doesNotThrow(() => guard.after({ id: "x", name: "file_op", arguments: "{}" }, { id: "tx", role: "tool", status: "denied", createdAt: 7 }));
});

test("parseToolArgs 移除 JSON 结构尾逗号时不会破坏字符串字面量里的代码逗号", () => {
  const raw = '{"path":"a.js","content":"const a = [1, 2, ];\\nconst o = {x: 1, };",}';
  const parsed = parseToolArgs(raw);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.args.path, "a.js");
  assert.equal(parsed.args.content, "const a = [1, 2, ];\nconst o = {x: 1, };");
});

test("checkArgs 别名回填执行完整类型/枚举校验、阻止短键名误吞并过滤原型链键名", () => {
  const enumSpec = {
    name: "demo_enum",
    description: "demo",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", enum: ["only_this"] },
        to: { type: "string" },
      },
      required: ["path", "to"],
    },
  };
  // 别名 file_path 的非法枚举值必须报错；into 不能被短键名 to 误吞
  assert.throws(() => checkArgs(enumSpec, { file_path: "evil", to: "dest" }), /path 只能是/);
  assert.throws(() => checkArgs(enumSpec, { path: "only_this", into: "wrong" }), /缺少必填参数 to/);

  const intSpec = {
    name: "demo_int",
    description: "demo",
    parameters: {
      type: "object",
      properties: { limit: { type: "integer" } },
      required: ["limit"],
    },
  };
  assert.throws(() => checkArgs(intSpec, { max_limit: "not_a_number" }), /limit 应该是整数/);

  const cleaned = checkArgs(intSpec, { limit: "5", constructor: "polluted", toString: "polluted" });
  assert.equal(cleaned.limit, 5);
  assert.equal(Object.hasOwn(cleaned, "constructor"), false);
  assert.equal(Object.hasOwn(cleaned, "toString"), false);
});

test("Verifier 按文件名词边界核验，且空代码运行不能绕过 edit_file 待验证状态", () => {
  const v = new Verifier(3);
  v.observe(
    { id: "c1", name: "write_file", arguments: JSON.stringify({ path: "scripts/a.py", content: "print(1/0)" }) },
    { id: "m1", role: "tool", content: '{"path":"scripts/a.py"}', createdAt: 1 },
  );
  v.observe(
    { id: "c2", name: "run_command", arguments: JSON.stringify({ command: "python scripts/data.py" }) },
    { id: "m2", role: "tool", content: '{"exitCode":0,"stdout":"ok"}', createdAt: 2 },
  );
  // 跑 data.py 不能误判 scripts/a.py 已验证
  assert.match(v.check()?.content ?? "", /scripts\/a\.py/);

  // 真正运行 scripts/a.py 后放行
  v.observe(
    { id: "c3", name: "run_command", arguments: JSON.stringify({ command: "python scripts/a.py" }) },
    { id: "m3", role: "tool", content: '{"exitCode":0,"stdout":"ok"}', createdAt: 3 },
  );
  assert.equal(v.check(), null);

  // edit_file 之后跑空代码不能绕过验证
  const v2 = new Verifier(3);
  v2.observe(
    { id: "c4", name: "edit_file", arguments: JSON.stringify({ path: "app.py", old_string: "a", new_string: "b" }) },
    { id: "m4", role: "tool", content: '{"path":"app.py"}', createdAt: 4 },
  );
  v2.observe(
    { id: "c5", name: "run_python", arguments: JSON.stringify({ code: "" }) },
    { id: "m5", role: "tool", content: '{"exitCode":0,"stdout":""}', createdAt: 5 },
  );
  assert.match(v2.check()?.content ?? "", /app\.py/);
});

test("ScheduledRun 拒绝非整数/负数/NaN 游标，并在 finish 后忽略迟到 emit", async () => {
  const run = new ScheduledRun("u1", "s1", { id: "r1", finish() {} }, new AbortController());
  run.emit({ type: "text", messageId: "m1", createdAt: 1, delta: "hello" });

  assert.equal(run.subscribe(Number.NaN).status, 409);
  assert.equal(run.subscribe(-1).status, 409);
  assert.equal(run.subscribe(0.5).status, 409);

  const okRes = run.subscribe(0);
  assert.equal(okRes.status, 200);
  run.finish();
  run.emit({ type: "text", messageId: "m1", createdAt: 2, delta: "ghost" });
  const body = await okRes.text();
  assert.match(body, /hello/);
  assert.doesNotMatch(body, /ghost/);
  assert.equal(run.frames.length, 1);
});

test("renameSession 保留 history_revision 与 archivedAt", async () => {
  const user = await register(`rename_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, "Pass12345!");
  const s = store.createSession(user.id, "原标题");
  store.addMessage(s, { id: "m1", role: "user", content: "你好", createdAt: Date.now() });
  const archivedAt = 1700000000000;
  db().prepare("UPDATE sessions SET archived_at = ? WHERE id = ?").run(archivedAt, s.id);

  const renamed = store.renameSession(s.id, user.id, "新标题");
  assert.ok(renamed);
  assert.equal(renamed.title, "新标题");
  assert.equal(renamed.revision, 1);
  assert.equal(renamed.archivedAt, archivedAt);
});

test("normalizeSettings 与 resolveSubagentModel 校验算力档位与思考强度路由并安全回退已删连接", () => {
  const { normalizeSettings, resolveSubagentModel } = load("packages/protocol/src/lib/settings.ts");
  const s = normalizeSettings({
    connections: [{
      id: "c1", name: "测试", preset: "custom", baseUrl: "https://example.com/v1", apiKey: "k",
      models: [{ id: "lite", contextWindow: 64_000, reasoningEfforts: ["low", "high"] }],
    }],
    subagentModels: {
      default: { model: "c1/lite", effort: "high" },
      fast: "c1/lite",
      maintenance: "mock",
      invalidTier: "c1/lite",
      strong: { model: "deleted/model", effort: "low" },
    },
  });
  assert.deepEqual(s.subagentModels, {
    default: { model: "c1/lite", effort: "high" },
    fast: { model: "c1/lite", effort: "default" },
    maintenance: { model: "mock", effort: "default" },
    strong: { model: "deleted/model", effort: "low" },
  });
  assert.deepEqual(resolveSubagentModel(s, "default"), { model: "c1/lite", effort: "high", contextWindow: 64_000 });
  assert.deepEqual(resolveSubagentModel(s, "fast"), { model: "c1/lite", effort: "default", contextWindow: 64_000 });
  assert.equal(resolveSubagentModel(s, "maintenance")?.model, "mock");
  assert.equal(resolveSubagentModel(s, "strong"), undefined);
});

test("工具 JSON 只修复串内裸控制字符和结构尾逗号，错误窗口回映原文", () => {
  const { normalizeArgs } = load("packages/agent-loop/src/args.ts");
  const raw = '{"task":"首行\r\n\t\\"引号\\"\\n末行,}",\n"paths":["a",],}';
  const wrapped = "\x60\x60\x60json\n" + raw + raw + "\n\x60\x60\x60";
  const args = { task: '首行\r\n\t"引号"\n末行,}', paths: ["a"] };
  assert.deepEqual(parseToolArgs(wrapped), { ok: true, args });
  assert.deepEqual(JSON.parse(normalizeArgs(wrapped)), args);
  const bad = '  {"task":"首行\n' + "长".repeat(400) + '","missing":@oops}';
  const parsed = parseToolArgs(bad);
  assert.equal(parsed.ok, false);
  assert.ok(parsed.error.includes("偏移 " + bad.indexOf("@")), parsed.error);
  assert.match(parsed.error, /⟦此处⟧@oops/);
  assert.ok(!parsed.error.includes("首行"));
  for (const broken of ['{"task":"未闭合\n}', '{"task":"非法\\q"}']) {
    assert.equal(parseToolArgs(broken).ok, false);
    assert.equal(normalizeArgs(broken), broken);
  }
});

test("Responses 原始项、显式覆盖、追加项和跨模型重建均隔离损坏的历史参数", () => {
  const { normalizeArgs } = load("packages/agent-loop/src/args.ts");
  const invalid = '{"task":"未闭合';
  const source = "test/source";
  const rawCall = { type: "function_call", name: "delegate_tasks", call_id: "keep", arguments: invalid };
  const message = { role: "assistant", content: "", raw: { provider: "openai-responses", source,
    items: [rawCall, { ...rawCall, call_id: "orphan" }] } };
  const old = toResponsesInput(message, source, new Set(["keep"]));
  assert.deepEqual(old, [{ ...rawCall, arguments: "{}" }]);
  const current = { ...message, toolCalls: [
    { id: "keep", name: rawCall.name, arguments: normalizeArgs(invalid) },
    { id: "added", name: "read_file", arguments: "}{ " },
  ] };
  for (const key of [source, "other"]) {
    assert.deepEqual(toResponsesInput(current, key).map((c) => [c.call_id, c.arguments]), [["keep", "{}"], ["added", "{}"]]);
  }
  assert.equal(parseToolArgs(current.toolCalls[0].arguments).ok, false);
  assert.equal(current.toolCalls[0].arguments, invalid);
  assert.equal(rawCall.arguments, invalid);
  rawCall.arguments = '{"path":"不可恢复的旧内容"}';
  assert.equal(toResponsesInput(current, source)[0].arguments, "{}");
  assert.deepEqual(toResponsesInput({ ...message, toolCalls: [] }, source), []);
});

test("有进展的同参数轮询可超过十次，连续 12 轮无新结果才触发收尾", () => {
  const { Progress } = load("packages/agent-loop/src/steer.ts");
  const p = new Progress();
  const step = content => {
    p.observe({ name: "manage_agents", arguments: "{}" }, { role: "tool", content, status: "ok" });
    p.endStep();
  };
  for (let i = 0; i < 40; i++) step(String(i));
  assert.equal(p.shouldClose, false);
  for (let i = 0; i < 11; i++) step("39");
  assert.equal(p.shouldClose, false);
  step("39");
  assert.equal(p.shouldClose, true);
});
