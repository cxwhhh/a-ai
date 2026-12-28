import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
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

const {
  SIDEBAR_MIN,
  SIDEBAR_MAX,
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

const { collectOutputs } = loadTs("../../../packages/protocol/src/lib/outputs.ts");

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
});

const { matchDelegationThreads } = loadTs("../src/components/chat/dispatch-match.ts");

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
