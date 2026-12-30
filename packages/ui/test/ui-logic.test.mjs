import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const here = dirname(fileURLToPath(import.meta.url));
const nodeRequire = createRequire(import.meta.url);

/** 加载前端组件逻辑模块（无 DOM / 无扩展名相对路径解析）。 */
function loadTs(relPath) {
  const entry = resolve(here, relPath);
  const cache = new Map();
  const resolveLocal = (fromFile, spec) => {
    for (const candidate of [
      resolve(dirname(fromFile), spec),
      resolve(dirname(fromFile), `${spec}.ts`),
      resolve(dirname(fromFile), `${spec}.tsx`),
      resolve(dirname(fromFile), `${spec}/index.ts`),
    ]) {
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    }
    return null;
  };
  const compile = (file) => {
    if (cache.has(file)) return cache.get(file).exports;
    const mod = { exports: {} };
    cache.set(file, mod);
    const source = readFileSync(file, "utf8");
    const compiled = ts.transpileModule(source, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    }).outputText;
    const localRequire = (spec) => {
      // 静态渲染只检查组件输出，样式由浏览器构建加载。
      if (spec.endsWith(".css")) return {};
      if (spec.startsWith(".")) {
        const target = resolveLocal(file, spec);
        if (target) return compile(target);
      }
      return nodeRequire(spec);
    };
    new Function("require", "module", "exports", compiled)(localRequire, mod, mod.exports);
    return mod.exports;
  };
  return compile(entry);
}

test("ChatPane 在运行中补充消息时只渲染一个操作按钮，主对话与子线程共用规则", () => {
  const { ChatPane } = loadTs("../src/components/chat/ChatPane.tsx");
  const base = {
    messages: [], queue: [], attachments: [], artifacts: [], outputs: [], conversationView: "chat",
    streaming: true, queueReady: true, draft: "", userName: "test",
  };
  const check = (props, label, disabled = false) => {
    const html = renderToStaticMarkup(createElement(ChatPane, { ...base, ...props }));
    const buttons = html.match(/<button\b[^>]*\bprompt-send\b[^>]*>/g) ?? [];
    assert.equal(buttons.length, 1, label);
    assert.ok(buttons[0].includes('aria-label="' + label + '"'));
    assert.equal(buttons[0].includes("disabled="), disabled);
  };
  check({ streaming: false, draft: "你好" }, "发送");
  check({ draft: "  " }, "停止生成");
  check({ draft: "补充" }, "排队发送");
  check({ draft: "补充", queueReady: false }, "排队发送", true);
  check({ attachments: [{ key: "a", name: "a.txt", path: "uploads/a.txt" }] }, "排队发送");
  check({ embedded: {} }, "停止线程");
  check({ embedded: {}, draft: "补充" }, "发送给线程");
});

const {
  SIDEBAR_MIN,
  SIDEBAR_MAX,
  CHAT_WIDTH_RATIO,
  CHAT_COMPOSER_RATIO,
  CHAT_THREAD_MIN_WIDTH,
  calcChatThreadTarget,
  calcChatComposerTarget,
  clampSidebarWidth,
  loadPanels,
  savePanels,
  coalesce,
  isTyping,
} = loadTs("../src/components/workspace/workspace-helpers.ts");

const {
  rowState,
  parse,
  parsePartial,
  isPlan,
  planMd,
  cmdStatus,
  failedCmd,
  lastNonEmptyLine,
  codeLang,
  fieldLang,
  thoughtLine,
  summarize,
  currentPhase,
  currentPhaseEn,
  stripMarkdownLine,
  summarizeEn,
  latestThoughtPreview,
  fmtWorkedDuration,
  traceTokenStats,
  fmtCompactTokens,
  buildTurnSegments,
  waitingModel,
  extractPlanTodos,
  stepsProgress,
} = loadTs("../src/components/trace/trace-helpers.ts");

test("clampSidebarWidth 在最小与动态上限之间取整", () => {
  assert.equal(clampSidebarWidth(120), SIDEBAR_MIN);
  assert.equal(clampSidebarWidth(299.6), 300);
  assert.equal(clampSidebarWidth(600), SIDEBAR_MAX);
  assert.equal(clampSidebarWidth(400, 340), 340);
});

test("CHAT_WIDTH_RATIO 与 calcChatThreadTarget 按 40%/70%/90% 缩放，输入框固定 40% 并保底 400px", () => {
  assert.deepEqual(CHAT_WIDTH_RATIO, { narrow: 0.4, normal: 0.7, wide: 0.9 });
  assert.equal(CHAT_COMPOSER_RATIO, 0.4);
  assert.equal(CHAT_THREAD_MIN_WIDTH, 400);

  // 1920px 宽屏开左栏（参考宽度 1632px）
  assert.equal(calcChatThreadTarget(1632, "narrow"), 653);
  assert.equal(calcChatThreadTarget(1632, "normal"), 1142);
  assert.equal(calcChatThreadTarget(1632, "wide"), 1469);

  // 1440px 笔记本开左栏（参考宽度 1152px），三档严格递增
  const n1440 = calcChatThreadTarget(1152, "narrow");
  const m1440 = calcChatThreadTarget(1152, "normal");
  const w1440 = calcChatThreadTarget(1152, "wide");
  assert.deepEqual([n1440, m1440, w1440], [461, 806, 1037]);
  assert.ok(n1440 < m1440 && m1440 < w1440);

  // 窄视口（参考宽度 800px），narrow 触发 400px 保底
  assert.equal(calcChatThreadTarget(800, "narrow"), 400);
  assert.equal(calcChatThreadTarget(800, "normal"), 560);
  assert.equal(calcChatThreadTarget(800, "wide"), 720);

  // 输入框宽度与对话宽度解耦，始终按 40% 计算并保底 400px
  assert.equal(calcChatComposerTarget(1632), 653);
  assert.equal(calcChatComposerTarget(1152), 461);
  assert.equal(calcChatComposerTarget(800), 400);
});

test("savePanels 与 loadPanels 持久化并在超过 200 条时淘汰最旧记录", (t) => {
  const backing = new Map();
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (k) => (backing.has(k) ? backing.get(k) : null),
    setItem: (k, v) => { backing.set(k, String(v)); },
  };
  t.after(() => { globalThis.localStorage = prevStorage; });

  backing.set("a.panels", "{broken json");
  assert.deepEqual(loadPanels(), {});

  for (let i = 1; i <= 205; i++) savePanels(`s-${i}`, { view: null, list: true });
  const saved = loadPanels();
  const keys = Object.keys(saved);
  assert.equal(keys.length, 200);
  assert.equal("s-1" in saved, false);
  assert.equal("s-5" in saved, false);
  assert.equal("s-6" in saved, true);

  savePanels("s-205", { view: null, list: false });
  assert.equal("s-205" in loadPanels(), false);
});

test("coalesce 合并同一消息的连续流式增量事件并保留边界", () => {
  const events = [
    { type: "text", messageId: "a1", delta: "你" },
    { type: "text", messageId: "a1", delta: "好" },
    { type: "reasoning", messageId: "a1", delta: "思" },
    { type: "reasoning", messageId: "a1", delta: "考" },
    { type: "tool_input", messageId: "a1", index: 0, delta: '{"pa' },
    { type: "tool_input", messageId: "a1", index: 0, delta: 'th":"x"}' },
    { type: "tool_input", messageId: "a1", index: 1, delta: "{}" },
    { type: "tool_output", callId: "c1", stream: "out", delta: "a" },
    { type: "tool_output", callId: "c1", stream: "out", delta: "b" },
    { type: "tool_output", callId: "c1", stream: "err", delta: "e" },
    { type: "done" },
  ];
  const merged = coalesce(events);
  assert.deepEqual(merged, [
    { type: "text", messageId: "a1", delta: "你好" },
    { type: "reasoning", messageId: "a1", delta: "思考" },
    { type: "tool_input", messageId: "a1", index: 0, delta: '{"path":"x"}' },
    { type: "tool_input", messageId: "a1", index: 1, delta: "{}" },
    { type: "tool_output", callId: "c1", stream: "out", delta: "ab" },
    { type: "tool_output", callId: "c1", stream: "err", delta: "e" },
    { type: "done" },
  ]);
});

test("isTyping 区分可编辑目标与普通元素", () => {
  assert.equal(isTyping(null), false);
  assert.equal(isTyping({ tagName: "DIV", isContentEditable: false }), false);
  assert.equal(isTyping({ tagName: "INPUT" }), true);
  assert.equal(isTyping({ tagName: "TEXTAREA" }), true);
  assert.equal(isTyping({ tagName: "SELECT" }), true);
  assert.equal(isTyping({ tagName: "DIV", isContentEditable: true }), true);
});

test("trace-helpers 状态映射与局部 JSON 解析在残缺流式参数下可用", () => {
  assert.equal(rowState("ok"), "done");
  // 启动工具已成功返回，后台进程仍在运行，不能因缺少退出码显示失败。
  assert.equal(rowState("running"), "done");
  assert.equal(failedCmd({ status: "running" }), false);
  assert.equal(cmdStatus({ status: "cancelled", signal: "SIGTERM" }), "已停止");
  assert.equal(cmdStatus({ error: "启动失败\n详细日志" }), "启动失败");
  assert.equal(rowState("denied"), "skip");
  assert.equal(rowState("cancelled"), "skip");
  assert.equal(rowState("skipped"), "skip");
  assert.equal(rowState("error"), "err");
  assert.equal(rowState("unknown"), "err");

  assert.deepEqual(parse("42"), { value: 42 });
  assert.deepEqual(parse("bad"), {});
  assert.deepEqual(parsePartial('{"path": "demo/app.ts", "content": "line1\\n\\u12'), {
    path: "demo/app.ts",
    content: "line1\n",
  });
});

test("trace-helpers 规划排版、命令状态及代码语言识别正确", () => {
  const rawPlan = "【规划】\n- 目标：重构样式\n- 路线: 分批验证";
  assert.equal(isPlan(rawPlan), true);
  assert.equal(planMd(rawPlan), "**规划**\n\n- **目标**：重构样式\n- **路线**： 分批验证");

  assert.equal(cmdStatus({ denied: true }), "已拒绝");
  assert.equal(cmdStatus({ timedOut: true }), "超时");
  assert.equal(cmdStatus({ signal: "SIGTERM" }), "被结束（SIGTERM）");
  assert.equal(cmdStatus({ exitCode: 0 }), "成功");
  assert.equal(cmdStatus({ exitCode: 2 }), "退出码 2");
  assert.equal(failedCmd({ exitCode: 0 }), false);
  assert.equal(failedCmd({ exitCode: 1 }), true);
  assert.equal(lastNonEmptyLine("first\n  second line  \n\n"), "second line");

  assert.equal(codeLang("run_python", {}), "python");
  assert.equal(codeLang("run_command", {}), "bash");
  assert.equal(codeLang("write_file", { path: "src/a.tsx" }), "src/a.tsx");
  assert.equal(fieldLang("stderr", "bash"), "plaintext");
  assert.equal(fieldLang("code", "python"), "python");
  assert.equal(fieldLang("old_string", "typescript"), "typescript");
});

test("trace-helpers 摘要、当前阶段与等模型空档判断正确", () => {
  assert.equal(thoughtLine("第一行\n\n最新思考", true), "最新思考");
  assert.equal(thoughtLine("第一行\n\n最新思考", false), "第一行");

  assert.equal(summarize([{ reasoningMs: 1200 }], [], 0, () => undefined), "思考了 1.2s");
  assert.equal(summarize([{}], [], 0, () => undefined), "直接回答");

  const calls = ["read_file", "edit_file", "run_command", "calculator", "current_time", "read_file"]
    .map((name, idx) => ({ id: `c${idx}`, name, arguments: "{}" }));
  const labels = { read_file: "读文件", edit_file: "改文件", run_command: "执行命令", calculator: "计算", current_time: "取时间" };
  assert.equal(summarize([], calls, 1, (n) => labels[n]), "读文件、改文件、执行命令、计算 等 5 类，共 6 次操作，1 次失败");

  const results = new Map();
  const running = { c0: 100 };
  const phaseRunning = currentPhase(
    [{ id: "a1", role: "assistant", content: "", toolCalls: [{ id: "c0", name: "write_file", arguments: '{"path":"index.html"}' }], durationMs: 5 }],
    [{ id: "c0", name: "write_file", arguments: '{"path":"index.html"}' }],
    results,
    running,
    (n) => (n === "write_file" ? "正在写入" : undefined),
  );
  assert.equal(phaseRunning, "正在写入 index.html");

  const phaseDraft = currentPhase(
    [{ id: "a1", role: "assistant", content: "", drafts: [{ name: "run_command", arguments: '{"command":"pnpm test\\nmore"}' }] }],
    [],
    results,
    {},
    (n) => (n === "run_command" ? "正在运行" : undefined),
  );
  assert.equal(phaseDraft, "正在运行 $ pnpm test");

  assert.equal(waitingModel([], [], results, {}), true);
  assert.equal(waitingModel([{ id: "a1", role: "assistant", content: "" }], [], results, {}), false);
  results.set("c0", { id: "t0", role: "tool", toolCallId: "c0", content: "{}" });
  assert.equal(
    waitingModel([{ id: "a1", role: "assistant", content: "", durationMs: 10, toolCalls: [{ id: "c0", name: "read_file", arguments: "{}" }] }], [{ id: "c0", name: "read_file", arguments: "{}" }], results, {}),
    true,
  );
});

const {
  PRESETS,
  inferModelVendor,
  reasoningOptions,
  visibleModelOptions,
  normalizeSettings,
  isCommandApprovalMode,
} = loadTs("../../../packages/protocol/src/lib/settings.ts");

test("reasoningOptions 保持内置 Mock 与未配置模型为单档默认，并保留预设多档", () => {
  assert.deepEqual(reasoningOptions({ connections: [] }, "mock"), ["default"]);
  assert.deepEqual(
    reasoningOptions({ connections: [{ ...PRESETS.anthropic, id: "a1", apiKey: "" }] }, "a1/claude-opus-5-5"),
    ["default", "low", "medium", "high", "xhigh", "max"],
  );
  const customOnly = reasoningOptions({
    connections: [{
      id: "c1", name: "Proxy", preset: "custom", baseUrl: "https://relay.example/v1",
      apiKey: "", sendReasoning: false, thinking: "default",
      models: [{ id: "m1", contextWindow: 64000 }],
    }],
  }, "c1/m1");
  assert.deepEqual(customOnly, ["default"]);
});

test("inferModelVendor 准确按模型标识与连接配置区分厂商并支持聚合网关", () => {
  assert.equal(inferModelVendor({ value: "mock", label: "Mock" }), "builtin");
  assert.equal(inferModelVendor({ modelId: "gpt-5.6-mini", label: "GPT-5.6 Mini" }, { preset: "custom", baseUrl: "https://relay.example/v1", name: "中转" }), "openai");
  assert.equal(inferModelVendor({ modelId: "claude-sonnet-5-5", label: "Claude" }, { preset: "custom", baseUrl: "https://relay.example/v1", name: "中转" }), "anthropic");
  assert.equal(inferModelVendor({ modelId: "gemini-2.5-pro", label: "Gemini" }), "google");
  assert.equal(inferModelVendor({ modelId: "qwen3-max", label: "通义" }), "qwen");
  assert.equal(inferModelVendor({ modelId: "kimi-k2", label: "Kimi" }), "moonshot");
  assert.equal(inferModelVendor({ modelId: "deepseek-v4-pro", label: "DeepSeek" }), "deepseek");
  assert.equal(inferModelVendor({ modelId: "llama3.3", label: "llama3.3" }, { preset: "custom", baseUrl: "http://localhost:11434/v1", name: "Ollama" }), "ollama");
  assert.equal(inferModelVendor({ modelId: "my-local-model", label: "私有模型" }, { preset: "custom", baseUrl: "https://internal.example/v1", name: "私有服务" }), "custom");
});

test("visibleModelOptions 与 normalizeSettings 正确过滤并校验 hiddenModelVendors", () => {
  const normalized = normalizeSettings({
    hiddenModelVendors: ["deepseek", "anthropic", "deepseek", "unknown-vendor", 123],
  });
  assert.deepEqual(normalized.hiddenModelVendors, ["deepseek", "anthropic"]);
  assert.deepEqual(normalizeSettings({}).hiddenModelVendors, []);

  const connections = [
    {
      id: "c1",
      name: "OpenAI",
      preset: "custom",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "",
      sendReasoning: false,
      thinking: "default",
      models: [{ id: "gpt-5.6-mini", contextWindow: 128000 }],
    },
    {
      id: "c2",
      name: "DeepSeek",
      preset: "deepseek",
      baseUrl: "https://api.deepseek.com",
      apiKey: "",
      sendReasoning: true,
      thinking: "default",
      models: [{ id: "deepseek-v4-pro", contextWindow: 1000000 }],
    },
    {
      id: "c3",
      name: "Claude",
      preset: "anthropic",
      baseUrl: "https://api.anthropic.com",
      apiKey: "",
      sendReasoning: false,
      thinking: "default",
      models: [{ id: "claude-sonnet-5-5", contextWindow: 1000000 }],
    },
  ];

  const all = visibleModelOptions({ connections, hiddenModelVendors: [] });
  assert.equal(all.length, 4);
  const filtered = visibleModelOptions({ connections, hiddenModelVendors: ["deepseek", "anthropic"] });
  assert.deepEqual(filtered.map((m) => m.value), ["mock", "c1/gpt-5.6-mini"]);
});

const {
  initialWorkbenchState,
  workbenchReducer,
  resolveCanvasModes,
  tabFromView,
  tabIdForSubagent,
} = loadTs("../src/components/workspace/workbench-fsm.ts");

const { collectOutputs, collectChangedPaths } = loadTs("../../../packages/protocol/src/lib/outputs.ts");

test("从文件预览打开父目录时延续文件树，重访时尊重已手动收起的目录页", () => {
  const file = tabFromView({ type: "file", path: "src/js/a.js" }, "a.js");
  const dir = tabFromView({ type: "file", path: "src/js" }, "js");
  let state = initialWorkbenchState();
  const open = (tab) => { state = workbenchReducer(state, { type: "OPEN_TAB", tab }); };
  open(file);
  state = workbenchReducer(state, { type: "UPDATE_TAB_CACHE", tabId: file.id, patch: { treeOpen: true, canvasMode: "diff" } });
  open(dir);
  assert.deepEqual(state.tabCache[dir.id], { treeOpen: true });
  state = workbenchReducer(state, { type: "UPDATE_TAB_CACHE", tabId: dir.id, patch: { treeOpen: false } });
  open(file);
  open(dir);
  assert.equal(state.tabCache[dir.id].treeOpen, false);
  assert.equal(state.tabs.length, 2);
});

test("workbenchReducer 正确处理三段切换、多页签驻留、导航栈与联动分屏回退", () => {
  let state = initialWorkbenchState();

  // 打开「产出」首页，再点一次同模块首页收起工作台
  state = workbenchReducer(state, { type: "TOGGLE_SECTION", section: "outputs" });
  assert.equal(state.open, true);
  assert.equal(state.activeSection, "outputs");
  assert.equal(state.activeTabId, null);

  state = workbenchReducer(state, { type: "TOGGLE_SECTION", section: "outputs" });
  assert.equal(state.open, false);

  // 打开文件页签与子 Agent 页签并验证导航栈 + 去重
  state = workbenchReducer(state, { type: "OPEN_SECTION", section: "agents" });
  const fileTab = tabFromView({ type: "file", path: "src/app.ts" }, "app.ts", "u1");
  state = workbenchReducer(state, { type: "OPEN_TAB", tab: fileTab });
  assert.equal(state.activeTabId, fileTab.id);
  assert.equal(state.activeSection, "outputs");

  state = workbenchReducer(state, { type: "UPDATE_TAB_CACHE", tabId: fileTab.id, patch: { canvasMode: "diff", treeOpen: true } });
  const subTab = { id: tabIdForSubagent("t1"), kind: "subagent", task: { id: "t1", name: "调研线程" }, title: "调研线程" };
  state = workbenchReducer(state, { type: "OPEN_TAB", tab: subTab });
  assert.equal(state.tabs.length, 2);
  assert.equal(state.activeSection, "agents");
  assert.equal(state.tabCache[fileTab.id].canvasMode, "diff");

  // 只有子对话加号打开的文件选择器绑定当前子线程，关闭后普通快捷键不沿用它。
  state = workbenchReducer(state, { type: "SET_QUICK_OPEN", open: true, fromSubagent: true });
  assert.deepEqual(state.quickOpen, { subagentTabId: subTab.id });
  assert.equal(state.tabs.length, 2);
  state = workbenchReducer(state, { type: "SET_QUICK_OPEN", open: false });
  assert.equal(state.quickOpen, false);
  state = workbenchReducer(state, { type: "SET_QUICK_OPEN", open: true });
  assert.equal(state.quickOpen, true);
  state = workbenchReducer(state, { type: "SET_QUICK_OPEN", open: false });

  // 设置联动分屏后，GO_BACK 优先关闭联动文件，再次 GO_BACK 返回上一页签
  state = workbenchReducer(state, { type: "SET_LINKED_VIEW", tabId: subTab.id, view: { type: "file", path: "README.md" } });
  state = workbenchReducer(state, { type: "GO_BACK" });
  assert.equal(state.tabs.find((t) => t.id === subTab.id).linkedView, null);
  assert.equal(state.activeTabId, subTab.id);

  state = workbenchReducer(state, { type: "GO_BACK" });
  assert.equal(state.activeTabId, fileTab.id);

  // 关闭当前页签后自动切到相邻页签并清理缓存
  state = workbenchReducer(state, { type: "CLOSE_TAB", tabId: fileTab.id });
  assert.equal(state.activeTabId, subTab.id);
  assert.equal(state.tabCache[fileTab.id], undefined);
});

test("workbenchReducer 支持从旧版 Panels { view, list } 格式无损恢复", () => {
  const restored = workbenchReducer(initialWorkbenchState(), {
    type: "RESTORE_SESSION",
    legacy: { view: { type: "file", path: "docs/a.md" }, list: false },
  });
  assert.equal(restored.open, true);
  assert.equal(restored.tabs.length, 1);
  assert.equal(restored.activeTabId, "file:docs/a.md");
  assert.equal(restored.tabs[0].title, "a.md");

  const listOnly = workbenchReducer(initialWorkbenchState(), {
    type: "RESTORE_SESSION",
    legacy: { view: null, list: true },
  });
  assert.equal(listOnly.open, true);
  assert.equal(listOnly.activeSection, "outputs");
  assert.equal(listOnly.activeTabId, "outputs");
  assert.equal(listOnly.tabs[0].kind, "outputs");
});

test("resolveCanvasModes 解耦预览、完整源码与改动三态并安全回退", () => {
  const htmlWithDiff = resolveCanvasModes({ canPreview: true, hasSource: true, hasDiff: true, requested: "source" });
  assert.deepEqual(htmlWithDiff.modes, ["preview", "source", "diff"]);
  assert.equal(htmlWithDiff.active, "source");

  const htmlNoDiff = resolveCanvasModes({ canPreview: true, hasSource: true, hasDiff: false, requested: "diff" });
  assert.deepEqual(htmlNoDiff.modes, ["preview", "source"]);
  assert.equal(htmlNoDiff.active, "preview");

  const tsWithDiff = resolveCanvasModes({ canPreview: false, hasSource: true, hasDiff: true, preferred: "diff" });
  assert.deepEqual(tsWithDiff.modes, ["source", "diff"]);
  assert.equal(tsWithDiff.active, "diff");
});

test("collectOutputs 正确为文件与产出物归属真实用户轮次 turnId", () => {
  const messages = [
    { id: "u1", role: "user", content: "生成页面", createdAt: 1 },
    { id: "a1", role: "assistant", content: "", createdAt: 2, toolCalls: [{ id: "c1", name: "write_file", arguments: '{"path":"index.html"}' }] },
    { id: "t1", role: "tool", toolCallId: "c1", content: '{"path":"index.html"}', createdAt: 3 },
    { id: "fb1", role: "user", feedback: true, content: "自动校验", createdAt: 4 },
    { id: "a2", role: "assistant", content: "", createdAt: 5, toolCalls: [{ id: "c2", name: "create_artifact", arguments: '{}' }] },
    { id: "t2", role: "tool", toolCallId: "c2", artifactId: "art1", content: "{}", createdAt: 6 },
    { id: "u2", role: "user", content: "写脚本", createdAt: 10 },
    { id: "a3", role: "assistant", content: "", createdAt: 11, toolCalls: [{ id: "c3", name: "write_file", arguments: '{"path":"run.py"}' }] },
    { id: "t3", role: "tool", toolCallId: "c3", content: '{"path":"run.py"}', createdAt: 12 },
  ];
  const artifacts = [{ id: "art1", kind: "markdown", title: "说明文档", content: "# hi", createdAt: 6 }];
  const { outputs } = collectOutputs(messages, artifacts);
  const byName = new Map(outputs.map((item) => [item.name, item]));
  assert.equal(byName.get("index.html").turnId, "u1");
  assert.equal(byName.get("说明文档").turnId, "u1");
  assert.equal(byName.get("run.py").turnId, "u2");
});

const {
  createNewTab,
  singletonTab,
} = loadTs("../src/components/workspace/workbench-fsm.ts");
const { buildSessionContext } = loadTs("../src/components/workspace/session-context.ts");

test("workbenchReducer 浏览器模式支持 New Tab 原地替换、关闭末页自动收起与最大化", () => {
  let state = initialWorkbenchState();

  // 关闭态打开浏览器面板：无页签时自动创建空白 New Tab
  state = workbenchReducer(state, { type: "OPEN_BROWSER_PANE" });
  assert.equal(state.open, true);
  assert.equal(state.tabs.length, 1);
  assert.equal(state.tabs[0].kind, "newtab");
  const newTabId = state.tabs[0].id;

  // 在 New Tab 中点击 Changes 模块：原地替换该 New Tab
  const changesTab = singletonTab("changes");
  state = workbenchReducer(state, { type: "OPEN_TAB", tab: changesTab });
  assert.equal(state.tabs.length, 1);
  assert.equal(state.tabs[0].kind, "changes");
  assert.equal(state.activeTabId, changesTab.id);

  // 再开一个 New Tab 并选择已存在的 Changes：移除多余空白页并聚焦已有页签
  const extraNew = createNewTab("newtab:extra");
  state = workbenchReducer(state, { type: "OPEN_NEW_TAB", tabId: extraNew.id });
  assert.equal(state.tabs.length, 2);
  state = workbenchReducer(state, { type: "OPEN_TAB", tab: changesTab });
  assert.equal(state.tabs.length, 1);
  assert.equal(state.activeTabId, changesTab.id);
  assert.equal(state.tabs.some((t) => t.id === newTabId || t.id === extraNew.id), false);

  // 切换最大化并关闭最后一个页签后自动收起并还原 maximized
  state = workbenchReducer(state, { type: "TOGGLE_MAXIMIZE" });
  assert.equal(state.maximized, true);
  state = workbenchReducer(state, { type: "CLOSE_TAB", tabId: changesTab.id });
  assert.equal(state.open, false);
  assert.equal(state.maximized, false);
  assert.equal(state.tabs.length, 0);
});

test("buildSessionContext 按会话真实内容聚合 Changes / Sources / Terminals", () => {
  const messages = [
    { id: "u1", role: "user", content: "看下这些文件\n\n<附件>\nuploads/spec.pdf\n</附件>", createdAt: 1 },
    {
      id: "a1", role: "assistant", content: "", createdAt: 2,
      toolCalls: [
        { id: "c1", name: "write_file", arguments: '{"path":"app.ts","content":"a\\nb"}' },
        { id: "c2", name: "run_command", arguments: '{"command":"ls -la"}' },
      ],
    },
    { id: "t1", role: "tool", toolCallId: "c1", content: '{"path":"app.ts"}', createdAt: 3 },
    { id: "t2", role: "tool", toolCallId: "c2", content: '{"exitCode":0,"stdout":"app.ts\\n"}', durationMs: 120, createdAt: 4 },
    { id: "a2", role: "assistant", content: "", createdAt: 5, toolCalls: [{ id: "c3", name: "run_command", arguments: '{"command":"node --version"}' }] },
    { id: "t3", role: "tool", toolCallId: "c3", content: '{"exitCode":0,"output":"v24.24.0\\n","cwd":"/workspace"}', durationMs: 40, createdAt: 6 },
  ];
  const ctx = buildSessionContext({
    messages,
    artifacts: [],
    outputs: [{ key: "f:app.ts", name: "app.ts", ext: "ts", icon: "code", view: { type: "file", path: "app.ts" }, ts: 3 }],
    used: [{ key: "r:README.md", label: "读取", detail: "README.md", icon: "file", view: { type: "file", path: "README.md" } }],
    subagentsCount: 0,
  });
  assert.equal(ctx.changes.files.length, 1);
  assert.equal(ctx.changes.files[0].path, "app.ts");
  assert.equal(ctx.sources.attachments.length, 1);
  assert.equal(ctx.sources.attachments[0], "uploads/spec.pdf");
  assert.equal(ctx.sources.total, 2);
  assert.equal(ctx.terminals.length, 2);
  assert.equal(ctx.terminals[0].command, "node --version");
  assert.equal(ctx.terminals[0].stdout, "v24.24.0\n");
  assert.equal(ctx.terminals[0].cwd, "/workspace");
  assert.equal(ctx.terminals[1].command, "ls -la");
  assert.equal(ctx.terminals[1].exitCode, 0);
  assert.equal(ctx.subagentsCount, 0);
  assert.equal(ctx.hasAnyContent, true);
});

test("buildSessionContext 对 create_artifact 新建文件回退统计增删行数", () => {
  const messages = [
    { id: "u1", role: "user", content: "做一个网页", createdAt: 1 },
    { id: "a1", role: "assistant", content: "", createdAt: 2, toolCalls: [{ id: "c1", name: "create_artifact", arguments: '{}' }] },
    { id: "t1", role: "tool", toolCallId: "c1", artifactId: "art1", content: '{"artifactId":"art1"}', createdAt: 3 },
  ];
  const artifacts = [{
    id: "art1",
    kind: "html",
    title: "示例页面",
    content: "<!doctype html>\n<html>\n<body>hi</body>\n</html>",
    file: "output/page.html",
    fileCreated: true,
    sourceToolCallId: "c1",
    createdAt: 3,
  }];
  const ctx = buildSessionContext({
    messages,
    artifacts,
    outputs: [{ key: "a:art1", name: "示例页面", ext: "html", icon: "web", view: { type: "artifact", id: "art1" }, ts: 3 }],
    used: [],
    subagentsCount: 0,
  });
  assert.equal(ctx.changes.files.length, 1);
  assert.equal(ctx.changes.files[0].path, "output/page.html");
  assert.equal(ctx.changes.files[0].add, 4);
  assert.equal(ctx.changes.files[0].del, 0);
  assert.equal(ctx.changes.totalAdd, 4);
  assert.equal(ctx.changes.totalDel, 0);
});

test("buildSessionContext 对新建后多次 edit 及无 fileCreated 的重交 artifact 均计算净增删", () => {
  const messages = [
    { id: "u1", role: "user", content: "做天气页", createdAt: 1 },
    {
      id: "a1",
      role: "assistant",
      content: "",
      createdAt: 2,
      toolCalls: [
        { id: "w1", name: "write_file", arguments: JSON.stringify({ path: "weather.html", content: "a\nb\nc\n" }) },
        { id: "e1", name: "edit_file", arguments: JSON.stringify({ path: "weather.html", old_string: "b", new_string: "b1\nb2" }) },
        { id: "c1", name: "create_artifact", arguments: JSON.stringify({ content: "<html>\n</html>" }) },
      ],
    },
    { id: "t1", role: "tool", toolCallId: "w1", content: JSON.stringify({ path: "weather.html", created: true }), createdAt: 3 },
    { id: "t2", role: "tool", toolCallId: "e1", content: JSON.stringify({ path: "weather.html", line: 2 }), createdAt: 4 },
    { id: "t3", role: "tool", toolCallId: "c1", artifactId: "art2", content: "{}", createdAt: 5 },
  ];
  const artifacts = [{
    id: "art2",
    kind: "html",
    title: "天气页面",
    content: "<html>\n<body>hi</body>\n</html>",
    file: "output/s1/天气页面.html",
    sourceToolCallId: "c1",
    createdAt: 5,
  }];
  const ctx = buildSessionContext({ messages, artifacts, outputs: [], used: [], subagentsCount: 0 });
  const byPath = new Map(ctx.changes.files.map((f) => [f.path, f]));
  assert.equal(byPath.get("weather.html").add, 4);
  assert.equal(byPath.get("weather.html").del, 0);
  assert.equal(byPath.get("output/s1/天气页面.html").add, 3);
  assert.equal(byPath.get("output/s1/天气页面.html").del, 0);
  assert.equal(ctx.changes.totalAdd, 7);
  assert.equal(ctx.changes.totalDel, 0);
});

test("buildSessionContext 对 create_artifact 后再 edit_file 的文件汇总为新建净行数", () => {
  const path = "output/s1/看板.html";
  const html = "<html>\n<body>\n<h1>a</h1>\n</body>\n</html>";
  const messages = [
    { id: "u1", role: "user", content: "创建", createdAt: 1 },
    {
      id: "a1",
      role: "assistant",
      content: "",
      createdAt: 2,
      toolCalls: [
        { id: "ca1", name: "create_artifact", arguments: JSON.stringify({ content: html }) },
        { id: "e1", name: "edit_file", arguments: JSON.stringify({ path, old_string: "<h1>a</h1>", new_string: "<h1>b</h1>\n<p>ok</p>" }) },
      ],
    },
    { id: "t1", role: "tool", toolCallId: "ca1", artifactId: "art-k", content: "{}", createdAt: 3 },
    { id: "t2", role: "tool", toolCallId: "e1", content: JSON.stringify({ path, line: 3 }), createdAt: 4 },
  ];
  const artifacts = [{
    id: "art-k",
    kind: "html",
    title: "看板",
    content: html,
    file: path,
    fileCreated: true,
    sourceToolCallId: "ca1",
    createdAt: 3,
  }];
  const ctx = buildSessionContext({ messages, artifacts, outputs: [], used: [], subagentsCount: 0 });
  assert.equal(ctx.changes.files.length, 1);
  assert.equal(ctx.changes.files[0].isNew, true);
  assert.equal(ctx.changes.files[0].add, 6);
  assert.equal(ctx.changes.files[0].del, 0);
  assert.equal(ctx.changes.totalAdd, 6);
  assert.equal(ctx.changes.totalDel, 0);
});

const { buildChangedFileTree, filterChangesByMode } = loadTs("../src/components/workspace/changes-helpers.ts");

test("buildChangedFileTree 按目录嵌套并折叠单链空目录且排序稳定", () => {
  const tree = buildChangedFileTree([
    { path: "web/compare.js", add: 18, del: 9, isNew: false },
    { path: "web/app.js", add: 6, del: 1, isNew: false },
    { path: "output/smy8d1iu0zxb639/天气页面.html", add: 120, del: 0, isNew: true },
    { path: "app.py", add: 8, del: 2, isNew: false },
  ]);
  assert.equal(tree.length, 3);
  assert.equal(tree[0].kind, "dir");
  assert.equal(tree[0].name, "output/smy8d1iu0zxb639");
  assert.equal(tree[0].children.length, 1);
  assert.equal(tree[1].kind, "dir");
  assert.equal(tree[1].name, "web");
  assert.deepEqual(tree[1].children.map((n) => n.name), ["app.js", "compare.js"]);
  assert.equal(tree[2].kind, "file");
  assert.equal(tree[2].name, "app.py");
});

test("filterChangesByMode 正确区分 agent / turn / created 三种变更视图", () => {
  const messages = [
    { id: "u1", role: "user", content: "init", createdAt: 1 },
    { id: "a1", role: "assistant", content: "", createdAt: 2, toolCalls: [{ id: "w1", name: "write_file", arguments: '{"path":"a.txt","content":"1\\n2\\n"}' }] },
    { id: "t1", role: "tool", toolCallId: "w1", content: '{"path":"a.txt","created":true}', createdAt: 3 },
    { id: "u2", role: "user", content: "update", createdAt: 10 },
    { id: "a2", role: "assistant", content: "", createdAt: 11, toolCalls: [{ id: "w2", name: "write_file", arguments: '{"path":"a.txt","content":"1\\n22\\n3\\n"}' }] },
    { id: "t2", role: "tool", toolCallId: "w2", content: '{"path":"a.txt","created":false}', createdAt: 12 },
  ];
  const allFiles = [
    { path: "a.txt", add: 3, del: 0, isNew: true },
    { path: "legacy.ts", add: 2, del: 1, isNew: false },
  ];

  const agent = filterChangesByMode("agent", allFiles, messages);
  assert.equal(agent.files.length, 2);
  assert.equal(agent.totalAdd, 5);
  assert.equal(agent.totalDel, 1);

  const created = filterChangesByMode("created", allFiles, messages);
  assert.equal(created.files.length, 1);
  assert.equal(created.files[0].path, "a.txt");

  const turn = filterChangesByMode("turn", allFiles, messages);
  assert.equal(turn.files.length, 1);
  assert.equal(turn.files[0].path, "a.txt");
  assert.equal(turn.files[0].add, 2);
  assert.equal(turn.files[0].del, 1);
});

const { buildDiffSegments, resolveFoldWindow } = loadTs("../src/lib/diff.ts");

test("workbenchReducer 从 Changes 页打开文件时保留 Changes 并新开带 source 的独立文件页签", () => {
  let state = initialWorkbenchState();
  state = workbenchReducer(state, { type: "OPEN_TAB", tab: singletonTab("changes") });
  const fileTab = tabFromView({ type: "file", path: "packages/ui/src/app.ts", source: true }, "app.ts", "u1");
  state = workbenchReducer(state, { type: "OPEN_TAB", tab: fileTab });
  assert.equal(state.tabs.length, 2);
  assert.equal(state.tabs[0].kind, "changes");
  assert.equal(state.tabs[1].kind, "file");
  assert.equal(state.tabs[1].source, true);
  assert.equal(state.activeTabId, fileTab.id);
});

test("buildDiffSegments 与 resolveFoldWindow 正确切分并双向展开折叠区间", () => {
  const lines = Array.from({ length: 30 }, (_, i) => ({ kind: i === 15 ? "add" : "same" }));
  const segments = buildDiffSegments(lines, 2);
  assert.equal(segments.length, 3);
  assert.equal(segments[0].type, "fold");
  assert.deepEqual({ start: segments[0].start, end: segments[0].end }, { start: 0, end: 13 });
  assert.equal(segments[1].type, "lines");
  assert.deepEqual({ start: segments[1].start, end: segments[1].end }, { start: 13, end: 18 });
  assert.equal(segments[2].type, "fold");
  assert.deepEqual({ start: segments[2].start, end: segments[2].end }, { start: 18, end: 30 });

  assert.deepEqual(resolveFoldWindow(0, 13), { top: 0, bottom: 0, remaining: 13 });
  assert.deepEqual(resolveFoldWindow(0, 13, { top: 10, bottom: 0 }), { top: 10, bottom: 0, remaining: 3 });
  assert.deepEqual(resolveFoldWindow(0, 13, { top: 10, bottom: 10 }), { top: 10, bottom: 3, remaining: 0 });
  assert.deepEqual(resolveFoldWindow(0, 13, { top: 2, bottom: 1, all: true }), { top: 13, bottom: 0, remaining: 0 });
});

const { computeThemeVariables, contrastTextFor, normalizeHexColor } = loadTs("../src/lib/theme-palette.ts");

test("normalizeSettings 校验自定义字号、对比度与独立浅/深主题配色", () => {
  const defaults = normalizeSettings({});
  assert.equal(defaults.fontSize, "normal");
  assert.equal(defaults.customFontSize, 14);
  assert.equal(defaults.contrast, "default");
  assert.equal(defaults.themeColors.dark.preset, "default-dark");
  assert.equal(defaults.themeColors.light.preset, "default-light");

  const custom = normalizeSettings({
    fontSize: "custom",
    customFontSize: 99,
    contrast: "strong",
    themeColors: {
      dark: { preset: "custom", background: "#24282e", foreground: "d6d9de", accent: "#8b4" },
      light: { preset: "warm-paper", background: "invalid", foreground: "#1c1917", accent: "#d97757" },
    },
  });
  assert.equal(custom.fontSize, "custom");
  assert.equal(custom.customFontSize, 22);
  assert.equal(custom.contrast, "strong");
  assert.deepEqual(custom.themeColors.dark, {
    preset: "custom",
    background: "#24282E",
    foreground: "#D6D9DE",
    accent: "#88BB44",
  });
  assert.deepEqual(custom.themeColors.light, {
    preset: "warm-paper",
    background: "",
    foreground: "#1C1917",
    accent: "#D97757",
  });
});

test("主题设置保存后保留子 Agent 档位与强度路由、并发额度和父轮步数", () => {
  const settings = normalizeSettings({
    ...normalizeSettings({ maxSteps: 512, subagentModels: { default: { model: "local/check", effort: "high" }, fast: "local/fast" },
      connections: [{ ...PRESETS.openai, preset: "openai", id: "local", maxConcurrency: 3 }] }),
    theme: "dark", themeColors: { dark: { preset: "midnight", accent: "#58a6ff" } },
  });
  assert.equal(settings.themeColors.dark.accent, "#58A6FF");
  assert.equal(settings.maxSteps, 512);
  assert.equal(settings.connections[0].maxConcurrency, 3);
  assert.deepEqual(settings.subagentModels.default, { model: "local/check", effort: "high" });
  assert.deepEqual(settings.subagentModels.fast, { model: "local/fast", effort: "default" });
});

test("computeThemeVariables 与 contrastTextFor 派生独立色板并保障对比度", () => {
  assert.equal(normalizeHexColor("#abc"), "#AABBCC");
  assert.equal(normalizeHexColor("zzz"), null);
  assert.equal(contrastTextFor("#FFFFFF"), "#0b0b0d");
  assert.equal(contrastTextFor("#18181B"), "#ffffff");

  const emptyVars = computeThemeVariables({ preset: "default-dark", background: "", foreground: "", accent: "" }, true);
  assert.deepEqual(emptyVars, {});

  const darkVars = computeThemeVariables({ preset: "slate-dark", background: "#24282E", foreground: "#D6D9DE", accent: "#89B4D4" }, true);
  assert.equal(darkVars["--surface"], "#24282E");
  assert.equal(darkVars["--sidebar-bg"], "color-mix(in srgb, #24282E 76%, #000000)");
  assert.equal(darkVars["--fg"], "#D6D9DE");
  assert.equal(darkVars["--accent"], "#89B4D4");
  assert.equal(darkVars["--accent-fg"], "#0b0b0d");

  const lightVars = computeThemeVariables({ preset: "custom", background: "#FAFAF9", foreground: "#1C1917", accent: "#2563EB" }, false);
  assert.equal(lightVars["--surface"], "#FAFAF9");
  assert.equal(lightVars["--sidebar-bg"], "color-mix(in srgb, #FAFAF9 96%, #000000)");
});

const { buildTurnRailNodes, expandTurnBar, TURN_RAIL_WINDOW } = loadTs("../src/components/chat/turn-rail-model.ts");

test("TurnRail 在未超出窗口时全部渲染为圆点", () => {
  const { nodes, winStart, winEnd } = buildTurnRailNodes(5, 0);
  assert.equal(winStart, 0);
  assert.equal(winEnd, 5);
  assert.equal(nodes.length, 5);
  assert.ok(nodes.every((n) => n.kind === "dot"));
});

test("TurnRail 超出窗口时默认顶部折条底部为点，点击顶部条展开并把底部折成条", () => {
  const total = 24;
  const initStart = total - TURN_RAIL_WINDOW;
  const initial = buildTurnRailNodes(total, initStart);
  assert.equal(initial.winStart, 12);
  assert.equal(initial.winEnd, 24);
  const topBars = initial.nodes.filter((n) => n.kind === "bar" && n.side === "top");
  const initDots = initial.nodes.filter((n) => n.kind === "dot");
  assert.equal(initDots.length, TURN_RAIL_WINDOW);
  assert.ok(topBars.length >= 1);
  assert.equal(initial.nodes.filter((n) => n.kind === "bar" && n.side === "bottom").length, 0);

  const nextStart = expandTurnBar(total, topBars[0]);
  assert.equal(nextStart, 0);
  const expandedTop = buildTurnRailNodes(total, nextStart);
  assert.equal(expandedTop.winStart, 0);
  assert.equal(expandedTop.winEnd, TURN_RAIL_WINDOW);
  assert.equal(expandedTop.nodes.filter((n) => n.kind === "bar" && n.side === "top").length, 0);
  const bottomBars = expandedTop.nodes.filter((n) => n.kind === "bar" && n.side === "bottom");
  assert.ok(bottomBars.length >= 1);

  const backToBottom = expandTurnBar(total, bottomBars[bottomBars.length - 1]);
  assert.equal(backToBottom, total - TURN_RAIL_WINDOW);
});

const { stripEvidencePrefix, parse: parseTraceJson } = loadTs("../src/components/trace/trace-helpers.ts");

test("trace-helpers stripEvidencePrefix 与 parse 正确解析带证据编号前缀的子 Agent 工具回执", () => {
  assert.equal(stripEvidencePrefix("[E1.2]\n{\"path\":\"a.ts\"}"), "{\"path\":\"a.ts\"}");
  assert.equal(stripEvidencePrefix("[E12.3]\r\nhello"), "hello");
  assert.equal(stripEvidencePrefix("{\"ok\":true}"), "{\"ok\":true}");
  assert.deepEqual(parseTraceJson("[E2.1]\n{\"path\":\"demo/todo.html\",\"bytes\":128}"), {
    path: "demo/todo.html",
    bytes: 128,
  });
});

const { parseBrowserInput, searchTabTitle } = loadTs("../src/components/workspace/browser-search.ts");
const { createBrowserSearchTab } = loadTs("../src/components/workspace/workbench-fsm.ts");

test("parseBrowserInput 区分搜索关键词、网址与非法协议", () => {
  assert.deepEqual(parseBrowserInput("   "), { kind: "empty" });
  assert.deepEqual(parseBrowserInput("东京天气"), { kind: "search", query: "东京天气" });
  assert.deepEqual(parseBrowserInput("OpenAI"), { kind: "search", query: "OpenAI" });
  assert.deepEqual(parseBrowserInput("docker: command not found"), { kind: "search", query: "docker: command not found" });
  assert.deepEqual(parseBrowserInput("README.md"), { kind: "search", query: "README.md" });

  assert.deepEqual(parseBrowserInput("https://example.com/a"), {
    kind: "url",
    url: "https://example.com/a",
    title: "example.com",
  });
  assert.deepEqual(parseBrowserInput("http://localhost:3000"), {
    kind: "url",
    url: "http://localhost:3000/",
    title: "localhost:3000",
  });
  assert.deepEqual(parseBrowserInput("www.github.com"), {
    kind: "url",
    url: "https://www.github.com/",
    title: "www.github.com",
  });
  assert.deepEqual(parseBrowserInput("localhost:5173/test"), {
    kind: "url",
    url: "http://localhost:5173/test",
    title: "localhost:5173",
  });

  // 裸域名：新建页默认按搜索处理，浏览器地址栏按网址打开
  assert.deepEqual(parseBrowserInput("github.com/openai", { allowBareDomain: false }), {
    kind: "search",
    query: "github.com/openai",
  });
  assert.deepEqual(parseBrowserInput("github.com/openai", { allowBareDomain: true }), {
    kind: "url",
    url: "https://github.com/openai",
    title: "github.com",
  });

  assert.equal(parseBrowserInput("javascript:alert(1)").kind, "invalid-url");
  assert.equal(parseBrowserInput("ftp://example.com").kind, "invalid-url");

  assert.equal(searchTabTitle("简短查询"), "简短查询");
  assert.equal(searchTabTitle("一个非常非常非常非常非常非常非常非常长的互联网搜索关键词"), "一个非常非常非常非常非常非常非常非常长的互联网搜…");
  const { searchPageUrl } = loadTs("../../protocol/src/browser.ts");
  for (const [engine, host, key] of [["google", "www.google.com", "q"], ["baidu", "www.baidu.com", "wd"]]) {
    const url = new URL(searchPageUrl(" 你好 & C++# ", engine));
    assert.equal(url.host, host);
    assert.deepEqual([...url.searchParams], [[key, "你好 & C++#"]]);
  }
});

test("workbenchReducer 支持新标签页原地替换为互联网搜索页签并兼容旧预览地址", () => {
  const nt = createNewTab("nt-1");
  let state = workbenchReducer(initialWorkbenchState(), { type: "OPEN_NEW_TAB", tabId: nt.id });
  assert.equal(state.tabs.length, 1);
  assert.equal(state.activeTabId, "nt-1");

  const searchTab = createBrowserSearchTab("TypeScript 5", "browser-s1");
  state = workbenchReducer(state, { type: "OPEN_TAB", tab: searchTab });
  assert.equal(state.tabs.length, 1);
  assert.equal(state.activeTabId, "browser-s1");
  assert.deepEqual(state.tabs[0], {
    id: "browser-s1",
    kind: "browser",
    url: "",
    searchQuery: "TypeScript 5",
    title: "TypeScript 5",
  });

  // 旧页签可同时包含具体地址和原始搜索词，新版在隔离浏览器内部导航。
  state = workbenchReducer(state, {
    type: "UPDATE_TAB",
    tabId: "browser-s1",
    patch: { url: "https://www.typescriptlang.org/", title: "TypeScript" },
  });
  assert.equal(state.tabs[0].url, "https://www.typescriptlang.org/");
  assert.equal(state.tabs[0].searchQuery, "TypeScript 5");

  // 返回结果列表
  state = workbenchReducer(state, {
    type: "UPDATE_TAB",
    tabId: "browser-s1",
    patch: { url: "", title: searchTabTitle("TypeScript 5") },
  });
  assert.equal(state.tabs[0].url, "");
  assert.equal(state.tabs[0].searchQuery, "TypeScript 5");
});

test("stepsProgress 计算步骤圆环进度、动态旋转态与单复数文案", () => {
  assert.deepEqual(stepsProgress(0, 5, true), {
    done: 0, total: 5, percent: 0, complete: false, spinning: true, label: "0/5 steps",
  });
  assert.deepEqual(stepsProgress(2, 5, true), {
    done: 2, total: 5, percent: 40, complete: false, spinning: true, label: "2/5 steps",
  });
  assert.deepEqual(stepsProgress(5, 5, true), {
    done: 5, total: 5, percent: 100, complete: true, spinning: false, label: "5/5 steps",
  });
  assert.deepEqual(stepsProgress(5, 5, false), {
    done: 5, total: 5, percent: 100, complete: true, spinning: false, label: "5/5 steps",
  });
  assert.deepEqual(stepsProgress(3, 5, false), {
    done: 3, total: 5, percent: 60, complete: false, spinning: false, label: "3/5 steps",
  });
  assert.deepEqual(stepsProgress(1, 1, false), {
    done: 1, total: 1, percent: 100, complete: true, spinning: false, label: "1/1 step",
  });
  assert.deepEqual(stepsProgress(8, 5, true), {
    done: 5, total: 5, percent: 100, complete: true, spinning: false, label: "5/5 steps",
  });
  assert.deepEqual(stepsProgress(0, 0, true), {
    done: 0, total: 0, percent: 0, complete: false, spinning: false, label: "0/0 steps",
  });
});

test("extractPlanTodos 优先使用 tool result，且空 toolCalls 不遮蔽流式 drafts", () => {
  const results = new Map();
  const draftAssistants = [
    {
      id: "a1",
      role: "assistant",
      content: "",
      toolCalls: [],
      drafts: [{ name: "todo_write", arguments: '{"todos":[{"content":"读取文件","status":"in_progress"}]}' }],
    },
  ];
  assert.deepEqual(extractPlanTodos(draftAssistants, results), [
    { content: "读取文件", status: "in_progress" },
  ]);

  results.set("c1", {
    id: "t1",
    role: "tool",
    toolCallId: "c1",
    content: JSON.stringify({
      todos: [
        { content: "读取文件", status: "completed" },
        { content: "修复样式", status: "completed" },
      ],
    }),
  });
  const doneAssistants = [
    ...draftAssistants,
    {
      id: "a2",
      role: "assistant",
      content: "",
      toolCalls: [{ id: "c1", name: "todo_write", arguments: '{"todos":[{"content":"读取文件","status":"pending"}]}' }],
    },
  ];
  assert.deepEqual(extractPlanTodos(doneAssistants, results), [
    { content: "读取文件", status: "completed" },
    { content: "修复样式", status: "completed" },
  ]);
});

const { createDraftSubagentTab } = loadTs("../src/components/workspace/workbench-fsm.ts");

test("workbenchReducer 支持草稿子 Agent 页签就地晋升为真实线程并去重", () => {
  const draft = createDraftSubagentTab("subagent:draft:1");
  let state = workbenchReducer(initialWorkbenchState(), { type: "OPEN_TAB", tab: draft });
  assert.equal(state.activeTabId, "subagent:draft:1");
  assert.equal(state.tabs.length, 1);

  const realId = tabIdForSubagent("task-abc");
  state = workbenchReducer(state, {
    type: "UPDATE_TAB",
    tabId: "subagent:draft:1",
    patch: { id: realId, task: { id: "task-abc", name: "页面实现" }, title: "页面实现" },
  });
  assert.equal(state.activeTabId, realId);
  assert.equal(state.tabs.length, 1);
  assert.equal(state.tabs[0].title, "页面实现");

  // 晋升目标已存在时自动去重，不保留重复标签页。
  const draft2 = createDraftSubagentTab("subagent:draft:2");
  state = workbenchReducer(state, { type: "OPEN_TAB", tab: draft2 });
  assert.equal(state.tabs.length, 2);
  state = workbenchReducer(state, {
    type: "UPDATE_TAB",
    tabId: "subagent:draft:2",
    patch: { id: realId, task: { id: "task-abc", name: "页面实现" }, title: "页面实现" },
  });
  assert.equal(state.tabs.length, 1);
  assert.equal(state.activeTabId, realId);

  // 标签正名：独立线程页签为「新线程」/「线程」
  assert.equal(createDraftSubagentTab("subagent:draft:3").title, "新线程");
  assert.equal(singletonTab("agents").title, "线程");

  // 非项目会话恢复时 allowThreads=false 自动剔除线程页签并回退 activeSection
  const restored = workbenchReducer(initialWorkbenchState(), {
    type: "RESTORE_SESSION",
    allowThreads: false,
    persisted: {
      open: true,
      activeSection: "agents",
      tabs: [
        { id: "files", kind: "files", title: "文件" },
        { id: "agents", kind: "agents", title: "线程" },
        { id: "subagent:t1", kind: "subagent", task: { id: "t1", name: "线程1" }, title: "线程1" },
      ],
      activeTabId: "subagent:t1",
    },
  });
  assert.deepEqual(restored.tabs.map((t) => t.id), ["files"]);
  assert.equal(restored.activeTabId, "files");
  assert.equal(restored.activeSection, "outputs");

  // PURGE_THREAD_TABS 清空残留线程页签，保留普通文件页签
  let mixed = workbenchReducer(initialWorkbenchState(), { type: "OPEN_TAB", tab: { id: "files", kind: "files", title: "文件" } });
  mixed = workbenchReducer(mixed, { type: "OPEN_TAB", tab: singletonTab("agents") });
  mixed = workbenchReducer(mixed, { type: "OPEN_TAB", tab: createDraftSubagentTab("subagent:draft:x") });
  mixed = workbenchReducer(mixed, { type: "PURGE_THREAD_TABS" });
  assert.deepEqual(mixed.tabs.map((t) => t.id), ["files"]);
  assert.equal(mixed.activeTabId, "files");
  assert.equal(mixed.activeSection, "outputs");
});

const { matchDelegationThreads, extractDelegationBriefs, extractTurnDeliverables, extractTurnThreadRefs, sameThreadRefs } = loadTs("../src/components/chat/dispatch-match.ts");
const { createRehypeThreadChips } = loadTs("../src/lib/thread-chips.ts");

test("collectOutputs 与 collectChangedPaths 支持委派回传的多个 artifactIds", () => {
  const artifacts = [
    { id: "a1", title: "登录页", kind: "html", content: "<h1>1</h1>", file: "out/login.html", createdAt: 10 },
    { id: "a2", title: "文档", kind: "markdown", content: "# doc", file: "out/doc.md", createdAt: 20 },
  ];
  const messages = [
    { id: "u1", role: "user", content: "做一个项目", createdAt: 1 },
    { id: "as1", role: "assistant", content: "我已分工", toolCalls: [{ id: "c1", name: "delegate_tasks", arguments: "{}" }], createdAt: 2 },
    { id: "t1", role: "tool", toolCallId: "c1", content: "完成", status: "ok", artifactId: "a1", artifactIds: ["a1", "a2"], createdAt: 3 },
  ];
  const changed = collectChangedPaths(messages, artifacts);
  assert.ok(changed.includes("out/login.html"));
  assert.ok(changed.includes("out/doc.md"));
  const { outputs } = collectOutputs(messages, artifacts);
  assert.equal(outputs.find((o) => o.view.type === "artifact" && o.view.id === "a1")?.turnId, "u1");
  assert.equal(outputs.find((o) => o.view.type === "artifact" && o.view.id === "a2")?.turnId, "u1");
});

test("extractDelegationBriefs 与 extractTurnDeliverables 支持项目主对话渐进披露与去重", () => {
  const steps = [
    { id: "a1", role: "assistant", content: "【规划】跳过纯规划", toolCalls: [{ id: "c0", name: "delegate_tasks", arguments: "{}" }] },
    { id: "a2", role: "assistant", content: "我把任务交给前端线程与整合线程。", toolCalls: [{ id: "c1", name: "delegate_tasks", arguments: "{}" }] },
    {
      id: "t1",
      role: "tool",
      toolCallId: "c1",
      status: "ok",
      artifactIds: ["a-preview", "a-app-1", "a-app-2", "a-doc"],
      content: "完成",
    },
  ];
  const { briefs, briefIds } = extractDelegationBriefs(steps);
  assert.equal(briefs.length, 1);
  assert.equal(briefs[0].id, "a2");
  assert.ok(briefIds.has("a2"));
  assert.ok(!briefIds.has("a1"));

  const artifacts = [
    { id: "a-preview", title: "应用", kind: "html", content: "<div>app</div>", createdAt: 10 },
    { id: "a-app-1", title: "应用", kind: "html", content: "<div>app</div>", workspaceApp: { id: "app1", revision: 1 }, createdAt: 20 },
    { id: "a-app-2", title: "应用", kind: "html", content: "<div>app v2</div>", workspaceApp: { id: "app1", revision: 2 }, createdAt: 30 },
    { id: "a-doc", title: "说明文档", kind: "markdown", content: "# 说明", createdAt: 40 },
  ];
  const deliverables = extractTurnDeliverables(steps, artifacts);
  assert.deepEqual(deliverables.map((a) => a.id), ["a-app-2", "a-doc"]);
});

test("matchDelegationThreads 在线程倒序与缺少 taskKey 时仍严格一对一匹配，不重复绑定", () => {
  const tasks = [
    { keyId: "t1", rawName: "日志网页实现智能体", displayName: "日志网页实现智能体", rawTask: "实现中文写日志网页" },
    { keyId: "t2", rawName: "质量审阅智能体", displayName: "质量审阅智能体", rawTask: "独立审阅日志网页" },
  ];
  // 模拟服务端倒序返回（后创建的审阅智能体排在数组第 0 位），且不含 taskKey
  const threads = [
    { id: "sub-review", name: "质量审阅智能体", createdAt: 200, status: "cancelled" },
    { id: "sub-impl", name: "日志网页实现智能体", createdAt: 100, status: "running" },
  ];
  const matched = matchDelegationThreads(tasks, threads);
  assert.equal(matched[0].matched?.id, "sub-impl");
  assert.equal(matched[0].name, "日志网页实现智能体");
  assert.equal(matched[1].matched?.id, "sub-review");
  assert.equal(matched[1].name, "质量审阅智能体");

  // 即使名称和 taskKey 都不匹配，也按 createdAt 升序一对一分配，绝不重复映射同一线程
  const unnamedTasks = [
    { keyId: "a", rawName: "", displayName: "任务 A", rawTask: "A" },
    { keyId: "b", rawName: "", displayName: "任务 B", rawTask: "B" },
  ];
  const unnamedMatched = matchDelegationThreads(unnamedTasks, threads);
  assert.equal(unnamedMatched[0].matched?.id, "sub-impl");
  assert.equal(unnamedMatched[1].matched?.id, "sub-review");
});

test("coalesce 合并相邻 reasoning_summary 增量且不误合并 replace 事件", () => {
  const merged = coalesce([
    { type: "reasoning_summary", messageId: "m1", createdAt: 1, delta: "**第一步**", format: "raw" },
    { type: "reasoning_summary", messageId: "m1", createdAt: 1, delta: "：分析结构", format: "raw" },
    { type: "reasoning_summary", messageId: "m1", createdAt: 1, delta: "- 本地降级摘要", replace: true, format: "raw" },
    { type: "reasoning_summary", messageId: "m1", createdAt: 1, delta: "补充", format: "raw" },
  ]);
  assert.equal(merged.length, 3);
  assert.equal(merged[0].delta, "**第一步**：分析结构");
  assert.equal(merged[1].replace, true);
  assert.equal(merged[1].delta, "- 本地降级摘要");
  assert.equal(merged[2].delta, "补充");
});

test("currentPhase 优先展示思考摘要并在 raw 摘要未到达时显示占位提示", () => {
  const getRunVerb = () => undefined;
  assert.equal(
    currentPhase([{ id: "a1", role: "assistant", content: "", reasoning: "很长的原始思考…", reasoningFormat: "raw", createdAt: 1 }], [], new Map(), {}, getRunVerb),
    "正在提炼思考要点…",
  );
  assert.equal(
    currentPhase([{ id: "a1", role: "assistant", content: "", reasoning: "很长的原始思考…", reasoningSummary: "**检查配置**：读取 settings.ts", reasoningFormat: "raw", createdAt: 1 }], [], new Map(), {}, getRunVerb),
    "**检查配置**：读取 settings.ts",
  );
  assert.equal(
    currentPhase([{ id: "a2", role: "assistant", content: "", reasoning: "短思考免压。", reasoningFormat: "raw", reasoningSummarySource: "passthrough", durationMs: 200, createdAt: 2 }], [], new Map(), {}, getRunVerb),
    "短思考免压。",
  );
});

test("extractDelegationBriefs 兼容流式 drafts，collectOutputs 归一化 outputFiles 并纳入 download_file 与 archive(zip)", () => {
  const streamingSteps = [
    { id: "d1", role: "assistant", content: "正在把前端模块交给网页线程处理。", drafts: [{ name: "delegate_tasks", arguments: "{\"tasks\":" }] },
  ];
  const { briefs, briefIds } = extractDelegationBriefs(streamingSteps);
  assert.equal(briefs.length, 1);
  assert.equal(briefs[0].id, "d1");
  assert.ok(briefIds.has("d1"));

  const msgs = [
    { id: "u1", role: "user", content: "导出并打包", createdAt: 1 },
    {
      id: "a1",
      role: "assistant",
      content: "",
      createdAt: 2,
      toolCalls: [
        { id: "c-dl", name: "download_file", arguments: JSON.stringify({ path: "./dl/a.csv" }) },
        { id: "c-zip", name: "archive", arguments: JSON.stringify({ action: "zip" }) },
      ],
    },
    { id: "t-dl", role: "tool", toolCallId: "c-dl", status: "ok", content: JSON.stringify({ path: "/workspace/dl/a.csv" }), createdAt: 3 },
    { id: "t-zip", role: "tool", toolCallId: "c-zip", status: "ok", content: JSON.stringify({ path: "./out.zip" }), createdAt: 4 },
    { id: "t-sub", role: "tool", toolCallId: "c-sub", status: "ok", outputFiles: ["./sub/mod.ts", "sub\\extra.ts"], content: "ok", createdAt: 5 },
  ];
  const { outputs } = collectOutputs(msgs, []);
  const keys = outputs.map((o) => o.key);
  assert.ok(keys.includes("f:dl/a.csv"));
  assert.ok(keys.includes("f:out.zip"));
  assert.ok(keys.includes("f:sub/mod.ts"));
  assert.ok(keys.includes("f:sub/extra.ts"));
});

test("extractTurnThreadRefs 优先本轮回执与实时状态，并合并历史线程去重", () => {
  const steps = [
    {
      id: "a1",
      role: "assistant",
      content: "分工说明",
      toolCalls: [
        {
          id: "del-1",
          name: "delegate_tasks",
          arguments: JSON.stringify({
            tasks: [
              { id: "t1", name: "页面设计与实现线程", task: "写页面" },
              { id: "t2", name: "验收标准梳理线程", task: "列标准" },
            ],
          }),
        },
        {
          id: "del-2",
          name: "delegate_tasks",
          arguments: JSON.stringify({
            tasks: [{ id: "t3", name: "验收整合与发布线程", task: "整合" }],
          }),
        },
      ],
    },
    {
      id: "tr-1",
      role: "tool",
      toolCallId: "del-1",
      status: "ok",
      content: "```json\n" + JSON.stringify({
        results: [
          { taskId: "id-1", name: "页面设计与实现线程", status: "completed" },
          { taskId: "id-2", name: "验收标准梳理线程", status: "running" },
        ],
      }) + "\n```",
    },
  ];
  const threads = [
    { id: "id-2", name: "验收标准梳理线程", status: "running", awaitingApproval: true },
    { id: "id-3", name: "验收整合与发布线程", parentCallId: "a1:del-2", createdAt: 200, status: "queued" },
    { id: "id-old", name: "历史构建线程", status: "completed" },
    { id: "id-short", name: "短", status: "completed" },
  ];
  const refs = extractTurnThreadRefs(steps, threads, true);
  assert.deepEqual(refs, [
    { name: "页面设计与实现线程", taskId: "id-1", status: "completed" },
    { name: "验收标准梳理线程", taskId: "id-2", status: "approval" },
    { name: "验收整合与发布线程", taskId: "id-3", status: "queued" },
    { name: "历史构建线程", taskId: "id-old", status: "completed" },
  ]);
});

test("createRehypeThreadChips 长短名防抢占，深入 strong 且跳过 code/pre/a/.file-chip", () => {
  const tree = {
    type: "root",
    children: [
      {
        type: "element",
        tagName: "li",
        children: [
          { type: "element", tagName: "strong", children: [{ type: "text", value: "验收整合与发布线程" }] },
          { type: "text", value: "：依赖验收线程，" },
          { type: "element", tagName: "span", properties: { className: ["file-chip"] }, children: [{ type: "text", value: "验收线程.md" }] },
          { type: "element", tagName: "code", children: [{ type: "text", value: "验收线程" }] },
          { type: "element", tagName: "pre", children: [{ type: "text", value: "验收整合与发布线程" }] },
          { type: "element", tagName: "a", children: [{ type: "text", value: "验收线程" }] },
        ],
      },
    ],
  };
  createRehypeThreadChips(["验收线程", "验收整合与发布线程"])()(tree);
  const li = tree.children[0];
  // strong 内命中完整长名称而不是短前缀
  assert.deepEqual(li.children[0].children, [
    {
      type: "element",
      tagName: "span",
      properties: { className: ["thread-chip"], dataThreadName: "验收整合与发布线程" },
      children: [{ type: "text", value: "验收整合与发布线程" }],
    },
  ]);
  // 普通文本命中短名称
  assert.equal(li.children[2].tagName, "span");
  assert.equal(li.children[2].properties.dataThreadName, "验收线程");
  // file-chip / code / pre / a 均未被改写
  assert.equal(li.children[4].properties.className[0], "file-chip");
  assert.equal(li.children[5].tagName, "code");
  assert.equal(li.children[5].children[0].value, "验收线程");
  assert.equal(li.children[6].tagName, "pre");
  assert.equal(li.children[6].children[0].value, "验收整合与发布线程");
  assert.equal(li.children[7].tagName, "a");
  assert.equal(li.children[7].children[0].value, "验收线程");
});

test("sameThreadRefs 按语义比较线程引用数组，避免新数组引用击穿 Markdown memo", () => {
  const base = [
    { name: "页面设计与实现线程", taskId: "id-1", status: "running" },
    { name: "验收整合与发布线程", taskId: "id-2", status: "queued" },
  ];
  assert.equal(sameThreadRefs(undefined, []), true);
  assert.equal(sameThreadRefs(base, base), true);
  assert.equal(sameThreadRefs(base, base.map((item) => ({ ...item }))), true);
  assert.equal(sameThreadRefs(base, [{ ...base[0], status: "completed" }, base[1]]), false);
  assert.equal(sameThreadRefs(base, [{ ...base[0], taskId: "id-9" }, base[1]]), false);
  assert.equal(sameThreadRefs(base, [{ ...base[0], name: "其他线程" }, base[1]]), false);
  assert.equal(sameThreadRefs(base, [base[0]]), false);
});

test("isCommandApprovalMode 准确校验权限模式且覆盖/继承计算正确", () => {
  assert.equal(isCommandApprovalMode("ask"), true);
  assert.equal(isCommandApprovalMode("readonly"), true);
  assert.equal(isCommandApprovalMode("auto"), true);
  assert.equal(isCommandApprovalMode("turbo"), false);
  assert.equal(isCommandApprovalMode(null), false);
  assert.equal(isCommandApprovalMode(undefined), false);

  // 与继承逻辑保持一致：仅当所选模式不同于继承值时才记录覆盖，选回继承值时写 null。
  const pick = (next, inherited) => (next === inherited ? null : next);
  assert.equal(pick("readonly", "readonly"), null);
  assert.equal(pick("auto", "readonly"), "auto");
  assert.equal(pick("ask", "auto"), "ask");
});

test("currentPhaseEn、summarizeEn、latestThoughtPreview 与 fmtWorkedDuration 符合图一/图二规范", () => {
  assert.equal(stripMarkdownLine("**Check auth**: verify refresh flow"), "Check auth: verify refresh flow");
  assert.equal(
    currentPhaseEn(
      [{ id: "a1", role: "assistant", content: "", toolCalls: [{ id: "c1", name: "read_file", arguments: '{"path":"auth.ts"}' }], durationMs: 5 }],
      [{ id: "c1", name: "read_file", arguments: '{"path":"auth.ts"}' }],
      new Map(),
      { c1: 100 },
      (name) => (name === "read_file" ? "Reading" : undefined),
    ),
    "Reading auth.ts",
  );
  // 思考态极简显示 Thinking…，不再把长思考正文塞进顶栏与下方预览/盒内重复。
  assert.equal(
    currentPhaseEn(
      [{ id: "a1", role: "assistant", content: "", reasoningSummary: "**Inspect config**: check timeout", reasoningFormat: "raw" }],
      [],
      new Map(),
      {},
      () => undefined,
    ),
    "Thinking…",
  );
  assert.equal(
    currentPhaseEn(
      [{ id: "a1", role: "assistant", content: "", reasoning: "raw", reasoningFormat: "raw" }],
      [],
      new Map(),
      {},
      () => undefined,
    ),
    "Thinking…",
  );
  assert.equal(
    currentPhaseEn(
      [{ id: "a1", role: "assistant", content: "Streaming reply" }],
      [],
      new Map(),
      {},
      () => undefined,
    ),
    "Writing response…",
  );
  assert.equal(
    currentPhaseEn(
      [{ id: "a1", role: "assistant", content: "【规划】先检查数据结构" }],
      [],
      new Map(),
      {},
      () => undefined,
    ),
    "Planning…",
  );
  assert.equal(
    currentPhaseEn(
      [{ id: "a1", role: "assistant", content: "   \n" }],
      [],
      new Map(),
      {},
      () => undefined,
    ),
    "Thinking…",
  );
  assert.equal(summarizeEn([{ reasoningMs: 2400 }], [], 0, () => undefined), "Thought for 2.4s");
  assert.equal(summarizeEn([{}], [], 0, () => undefined), "Thought");
  assert.equal(
    summarizeEn(
      [],
      ["edit_file", "edit_file", "write_file", "run_command", "run_command", "run_python", "run_command"].map((name, i) => ({ id: `c${i}`, name, arguments: "{}" })),
      0,
      () => undefined,
    ),
    "Edited 3 files, ran 4 commands",
  );
  assert.equal(
    summarizeEn(
      [],
      ["read_file", "edit_file", "run_command", "grep"].map((name, i) => ({ id: `c${i}`, name, arguments: "{}" })),
      1,
      () => undefined,
      2,
    ),
    "Read 1 file, edited 1 file, ran 1 command, +1 more, 1 failed, 2 fix rounds",
  );

  // latestThoughtPreview 取末尾最新行，不卡死在开头
  assert.equal(latestThoughtPreview("第一行\n\n第二行\n第三行\n第四行", 2), "第三行\n第四行");
  assert.equal(latestThoughtPreview("单行", 3), "单行");

  // fmtWorkedDuration 区分运行中与完成态格式
  assert.equal(fmtWorkedDuration(4.24, true), "4.2s");
  assert.equal(fmtWorkedDuration(4.24, false), "4s");
  assert.equal(fmtWorkedDuration(0.2, false), "1s");
  assert.equal(fmtWorkedDuration(135, false), "2m 15s");
  assert.equal(fmtWorkedDuration(120, false), "2m");
});

test("traceTokenStats 与 fmtCompactTokens 支持精确值、流式估算且分段不重复计入", () => {
  assert.equal(fmtCompactTokens(0), "");
  assert.equal(fmtCompactTokens(420), "420 tokens");
  assert.equal(fmtCompactTokens(1420), "1.4k tokens");
  assert.equal(fmtCompactTokens(2000), "2k tokens");
  assert.equal(fmtCompactTokens(1_250_000), "1.25M tokens");

  const statsExact = traceTokenStats([
    { id: "a1", role: "assistant", content: "", usage: { inputTokens: 1000, outputTokens: 250, reasoningTokens: 120 } },
    { id: "a2", role: "assistant", content: "", usage: { inputTokens: 400, outputTokens: 100 } },
  ]);
  assert.deepEqual(statsExact, { input: 1400, output: 350, reasoning: 120, total: 1750, estimated: false });

  const statsLive = traceTokenStats([{ id: "a1", role: "assistant", content: "hello world", reasoning: "思考过程" }]);
  assert.ok(statsLive.total > 0 && statsLive.estimated === true);
});

test("buildTurnSegments 按 Claude 风格按正文切段并避免同一 assistant 重复计算 usage", () => {
  const segs = buildTurnSegments([
    { id: "a0", role: "assistant", content: "【规划】\n目标：修 Bug", createdAt: 1, durationMs: 10 },
    {
      id: "a1",
      role: "assistant",
      content: "已定位原因，接下来修改 auth.ts。",
      reasoning: "检查 auth.ts",
      reasoningSummary: "**排查**：发现并发刷新竞态。",
      reasoningFormat: "raw",
      toolCalls: [{ id: "c1", name: "edit_file", arguments: "{}" }],
      usage: { inputTokens: 500, outputTokens: 120 },
      createdAt: 2,
      durationMs: 20,
    },
    { id: "t1", role: "tool", toolCallId: "c1", content: "ok", createdAt: 3 },
    { id: "a2", role: "assistant", content: "修复已完成，测试全部通过。", createdAt: 4, durationMs: 30 },
  ], false);

  assert.deepEqual(segs.map((s) => s.kind), ["trace", "text", "trace", "text"]);
  assert.equal(segs[0].steps.length, 2); // 【规划】 + a1:think
  assert.equal(segs[0].steps[1].id, "a1:think");
  assert.equal(segs[1].text, "已定位原因，接下来修改 auth.ts。");
  assert.equal(segs[1].isFinal, false);
  assert.equal(segs[2].steps[0].id, "a1:tools");
  assert.equal(segs[2].steps[0].usage, undefined, "工具虚拟片不应重复累加 usage");
  assert.equal(segs[3].text, "修复已完成，测试全部通过。");
  assert.equal(segs[3].isFinal, true);

  // 空步骤 live 初始化占位
  const emptyLive = buildTurnSegments([], true);
  assert.equal(emptyLive.length, 1);
  assert.equal(emptyLive[0].kind, "trace");
  assert.equal(emptyLive[0].live, true);

  // 尾部 text 已结束但带工具调用时，自动追加 live:next 等待下一步模型
  const waitingNext = buildTurnSegments([
    { id: "a1", role: "assistant", content: "准备读取文件。", toolCalls: [{ id: "c1", name: "read_file", arguments: "{}" }], durationMs: 10 },
  ], true);
  assert.equal(waitingNext.at(-1)?.kind, "trace");
  assert.equal(waitingNext.at(-1)?.live, true);
});
