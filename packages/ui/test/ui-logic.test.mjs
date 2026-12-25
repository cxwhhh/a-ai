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
  assert.equal(listOnly.activeTabId, null);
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
