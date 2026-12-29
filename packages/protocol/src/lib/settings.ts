/**
 * 用户设置（前后端共用的类型和默认值）。
 * 保存在服务端 .data/settings.json，所以换浏览器、刷新都不会丢。
 * 其中 systemPrompt、maxSteps、maxFixRounds、memory、skills 会被 agent 循环实际使用（见 src/lib/agent/run.ts）。
 */
import type { ReasoningEffort } from "../agent-events";
import { MODEL_REASONING_EFFORTS, REASONING_EFFORTS, type ModelReasoningEffort } from "./reasoning-effort";
import { REASONING_MODES, type ReasoningMode, type ReasoningSummaryConfig, type ReasoningSummaryEffort } from "./reasoning";

/* ---------------- 模型连接 ---------------- */

export interface ModelEntry {
  id: string; // 发给 API 的模型名，例如 deepseek-flash
  /** 仅供界面显示。留空或旧连接缺少此项时使用模型 ID。 */
  displayName?: string;
  contextWindow: number; // 上下文长度（token），用于计算占用百分比
  /** 自定义兼容服务中该模型支持的 reasoning_effort；旧连接缺少此项时沿用默认。 */
  reasoningEfforts?: ModelReasoningEffort[];
  /** L0 模型级思考输出形态覆写：省略或 "auto" 表示自动识别，"raw" 强制压缩，"summary" 强制直通。 */
  reasoningMode?: ReasoningMode;
}

/** 一个“连接” = 一个 OpenAI 兼容的 API 地址 + Key + 它下面可用的若干模型 */
export interface Connection {
  /** 同一连接下所有子模型共享的并发上限，未设置沿用服务端额度。 */
  maxConcurrency?: number;
  id: string;
  name: string;
  preset: "deepseek" | "anthropic" | "custom";
  baseUrl: string;
  /** 只保存在服务端 .data/settings.json；发给浏览器时会被打码成 ••••abcd */
  apiKey: string;
  models: ModelEntry[];
  /** 回传思考内容（DeepSeek 思考模式 + 工具调用时必须开启） */
  sendReasoning: boolean;
  /** DeepSeek 思考开关：default = 不传参数，用模型默认 */
  thinking: "default" | "enabled" | "disabled";
}

/** 预设：DeepSeek 的地址、模型名、上下文长度来自官方文档（2026-10） */
export const PRESETS: Record<Connection["preset"], Omit<Connection, "id" | "apiKey">> = {
  deepseek: {
    name: "DeepSeek",
    preset: "deepseek",
    baseUrl: "https://api.deepseek.com",
    models: [
      { id: "deepseek-flash", contextWindow: 1_000_000 },
      { id: "deepseek-v4-pro", contextWindow: 1_000_000 },
    ],
    sendReasoning: true,
    thinking: "default",
  },
  // Claude：Anthropic 原生接口（不是 OpenAI 兼容），模型名和上下文长度来自官方文档（2026-10）
  anthropic: {
    name: "Claude",
    preset: "anthropic",
    baseUrl: "https://api.anthropic.com",
    models: [
      { id: "claude-opus-5-5", contextWindow: 1_000_000 },
      { id: "claude-sonnet-5-5", contextWindow: 1_000_000 },
      { id: "claude-haiku-5-5", contextWindow: 1_000_000 },
    ],
    sendReasoning: false,
    thinking: "default",
  },
  custom: { name: "自定义", preset: "custom", baseUrl: "", models: [], sendReasoning: false, thinking: "default" },
};

export const DEFAULT_MODEL_CONTEXT_WINDOW = 128_000;
const validContextWindow = (tokens: number) => Number.isSafeInteger(tokens) && tokens > 0 ? tokens : DEFAULT_MODEL_CONTEXT_WINDOW;
export const MOCK_MODEL = { value: "mock", label: "Mock（演示）", contextWindow: DEFAULT_MODEL_CONTEXT_WINDOW };

export const MODEL_VENDORS = [
  { id: "openai", label: "OpenAI" },
  { id: "anthropic", label: "Claude" },
  { id: "google", label: "Gemini" },
  { id: "qwen", label: "通义千问" },
  { id: "moonshot", label: "Kimi" },
  { id: "deepseek", label: "DeepSeek" },
  { id: "ollama", label: "Ollama" },
  { id: "custom", label: "其他服务" },
  { id: "builtin", label: "内置演示" },
] as const;

export type ModelVendorId = (typeof MODEL_VENDORS)[number]["id"];
const VENDOR_ID_SET = new Set<string>(MODEL_VENDORS.map((v) => v.id));

export interface ModelOption {
  value: string; // "mock" 或 "连接id/模型名"
  modelId?: string;
  label: string;
  group: string;
  vendor: ModelVendorId;
  contextWindow: number;
}

/** 根据模型标识、显示名及所属连接推断模型所属厂商，聚合/中转网关下的模型也能按模型名归类。 */
export function inferModelVendor(
  option: { value?: string; modelId?: string; label?: string; group?: string },
  connection?: Pick<Connection, "preset" | "baseUrl" | "name">,
): ModelVendorId {
  if (option.value === "mock") return "builtin";
  const modelKey = `${option.modelId ?? ""} ${option.label ?? ""}`.toLowerCase();
  if (/(^|[\s/:_-])(gpt-|o[134]-|o[134]$|chatgpt|codex)/i.test(modelKey)) return "openai";
  if (/(^|[\s/:_-])(claude|haiku|sonnet|opus)/i.test(modelKey)) return "anthropic";
  if (/(^|[\s/:_-])(gemini|gemma|imagen|veo)/i.test(modelKey)) return "google";
  if (/(^|[\s/:_-])(qwen|qwq|tongyi|千问|通义)/i.test(modelKey)) return "qwen";
  if (/(^|[\s/:_-])(kimi|moonshot)/i.test(modelKey)) return "moonshot";
  if (/(^|[\s/:_-])deepseek/i.test(modelKey)) return "deepseek";

  if (connection?.preset === "anthropic") return "anthropic";
  if (connection?.preset === "deepseek") return "deepseek";

  const connText = `${connection?.baseUrl ?? ""} ${connection?.name ?? option.group ?? ""}`.toLowerCase();
  if (/openai\.com|openai/i.test(connText)) return "openai";
  if (/anthropic|claude/i.test(connText)) return "anthropic";
  if (/generativelanguage|googleapis|gemini|google|vertex/i.test(connText)) return "google";
  if (/dashscope|qwen|tongyi|通义|阿里云/i.test(connText)) return "qwen";
  if (/moonshot|kimi/i.test(connText)) return "moonshot";
  if (/deepseek/i.test(connText)) return "deepseek";
  if (/ollama|11434/i.test(connText)) return "ollama";
  return "custom";
}

/** 下拉框里可选的全部模型 */
export function modelOptions(s: Pick<Settings, "connections">): ModelOption[] {
  return [
    { ...MOCK_MODEL, group: "内置", vendor: "builtin" },
    ...s.connections.flatMap((c) => c.models.map((m) => {
      const base = {
        value: `${c.id}/${m.id}`,
        modelId: m.id,
        label: m.displayName || m.id,
        group: c.name,
        contextWindow: validContextWindow(m.contextWindow),
      };
      return { ...base, vendor: inferModelVendor(base, c) };
    })),
  ];
}

/** 按用户在设置中勾选显示的厂商过滤对话模型列表。 */
export function visibleModelOptions(s: Pick<Settings, "connections" | "hiddenModelVendors">): ModelOption[] {
  const hidden = new Set(s.hiddenModelVendors ?? []);
  if (!hidden.size) return modelOptions(s);
  return modelOptions(s).filter((o) => !hidden.has(o.vendor));
}

export function currentOption(s: Pick<Settings, "connections" | "currentModel">): ModelOption {
  const all = modelOptions(s);
  return all.find((o) => o.value === s.currentModel) ?? all[0];
}

/** 官方 GPT-6 的工具调用走 Responses。兼容网关仍按用户配置走 Chat Completions。 */
export function openAIReasoningProtocol(connection: Connection, model: string) {
  if (connection.preset !== "custom" || !URL.canParse(connection.baseUrl)) return;
  if (new URL(connection.baseUrl).hostname !== "api.openai.com") return;
  if (/^gpt-6(?:\.2-(?:sol|astra)|\.1-terra|-luna)(?:-\d{4}-\d{2}-\d{2})?$/.test(model)) return "openai-responses";
  if (/^gpt-5\.[245](?:-\d{4}-\d{2}-\d{2})?$/.test(model)) return "openai-compatible";
}

/** 只提供服务端会区分的档位。例如 DeepSeek 的 medium 与 xhigh 都等同于 high。 */
export function reasoningOptions(s: Pick<Settings, "connections">, model: string): ReasoningEffort[] {
  const split = model.indexOf("/");
  const connection = split > 0 ? s.connections.find((c) => c.id === model.slice(0, split)) : undefined;
  const id = model.slice(split + 1);
  const entry = connection?.models.find((m) => m.id === id);
  if (!connection || !entry) return ["default"];
  if (connection.preset === "deepseek" && /^(deepseek-flash|deepseek-v4(?:\.1)?-(?:flash|pro))$/.test(id)) return ["default", "low", "high", "max"];
  if (connection.preset === "anthropic" && /^claude-(?:opus|sonnet|haiku)-5-5(?:-\d{8})?$/.test(id)) return [...REASONING_EFFORTS];
  const protocol = openAIReasoningProtocol(connection, id);
  if (protocol === "openai-responses") return [...REASONING_EFFORTS];
  if (protocol === "openai-compatible") return ["default", "low", "medium", "high", "xhigh"];
  if (connection.preset === "custom") return ["default", ...(entry.reasoningEfforts ?? [])];
  return ["default"];
}

export const MASK = "••••";
export const isMasked = (k: string) => k.startsWith(MASK);
export const maskKey = (k: string) => (k ? MASK + k.slice(-4) : "");

/* ---------------- 设置 ---------------- */

export interface ThemePalette {
  preset: string;
  background: string;
  foreground: string;
  accent: string;
}

export interface ThemeColorConfig {
  dark: ThemePalette;
  light: ThemePalette;
}

export interface ThemePresetDefinition {
  id: string;
  label: string;
  background: string;
  foreground: string;
  accent: string;
}

export const THEME_PRESETS: Record<"dark" | "light", readonly ThemePresetDefinition[]> = {
  dark: [
    { id: "default-dark", label: "Default Dark", background: "#18181B", foreground: "#ECECEE", accent: "#ECECEE" },
    { id: "slate-dark", label: "Slate Dark", background: "#24282E", foreground: "#D6D9DE", accent: "#89B4D4" },
    { id: "midnight", label: "Midnight", background: "#0E1117", foreground: "#E6EDF3", accent: "#58A6FF" },
    { id: "warm-charcoal", label: "Warm Charcoal", background: "#1C1917", foreground: "#F4F2EE", accent: "#D97757" },
    { id: "nord-dark", label: "Nord Dark", background: "#2E3440", foreground: "#ECEFF4", accent: "#88C0D0" },
  ],
  light: [
    { id: "default-light", label: "Default Light", background: "#FFFFFF", foreground: "#111113", accent: "#111113" },
    { id: "warm-paper", label: "Warm Paper", background: "#FAF8F5", foreground: "#1C1917", accent: "#D97757" },
    { id: "cool-mist", label: "Cool Mist", background: "#F4F6F9", foreground: "#0F172A", accent: "#2563EB" },
  ],
};

function normalizeHex(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim().replace(/^#/, "");
  if (/^[0-9a-f]{3}$/i.test(trimmed)) {
    return `#${trimmed.split("").map((ch) => ch + ch).join("").toUpperCase()}`;
  }
  if (/^[0-9a-f]{6}$/i.test(trimmed)) {
    return `#${trimmed.toUpperCase()}`;
  }
  return "";
}

function normalizeThemePalette(raw: unknown, defaultPreset: string): ThemePalette {
  const obj = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  return {
    preset: typeof obj.preset === "string" && obj.preset.trim() ? obj.preset.trim().slice(0, 32) : defaultPreset,
    background: normalizeHex(obj.background),
    foreground: normalizeHex(obj.foreground),
    accent: normalizeHex(obj.accent),
  };
}

/** 命令确认模式：ask 每次询问、readonly 自动放行只读命令、auto 自动批准沙箱内命令（敏感操作与安全拦截仍生效）。 */
export const COMMAND_APPROVAL_MODES = ["ask", "readonly", "auto"] as const;
export type CommandApprovalMode = (typeof COMMAND_APPROVAL_MODES)[number];
export const isCommandApprovalMode = (value: unknown): value is CommandApprovalMode =>
  value === "ask" || value === "readonly" || value === "auto";

export interface Settings {
  /** 左下角显示的名字 */
  name: string;
  /** 主题：跟随系统 / 浅色 / 深色 */
  theme: "system" | "light" | "dark";
  /** 对比度：默认 / 高对比度 */
  contrast: "default" | "strong";
  /** 对话区宽度：窄 / 标准 / 宽 */
  chatWidth: "narrow" | "normal" | "wide";
  /** 对话字号：小 / 标准 / 大 / 自定义 */
  fontSize: "small" | "normal" | "large" | "custom";
  /** 自定义对话字号（px，11–22，默认 14） */
  customFontSize: number;
  /** 左栏字号：小 / 标准 / 大 / 特大（只影响左栏文字，logo 的 “A.ai” 不变） */
  sideFontSize: "small" | "normal" | "large" | "xlarge";
  /** 代码字体（代码块、思维链里的代码、行内代码）。前 6 款打包在仓库里；cascadia / consolas 用电脑自带的，没装就退回 JetBrains Mono */
  codeFont: CodeFont;
  /** 浅/深色主题的自定义配色（空字符串代表沿用内置默认色值） */
  themeColors: ThemeColorConfig;
  /** 发送方式：Enter 发送，或 ⌘/Ctrl+Enter 发送（Enter 换行） */
  sendKey: "enter" | "mod-enter";
  /** 生成新产出时自动在右侧大视图打开 */
  autoOpen: boolean;
  /** 自定义系统提示词；留空用内置的 */
  systemPrompt: string;
  /** 一轮对话最多调用模型几次（防止无限循环） */
  maxSteps: number;
  /** 反馈闭环：代码运行失败时，最多让模型自动修复几轮（0 = 关闭）。见 src/lib/agent/verify.ts */
  maxFixRounds: number;
  /** 长期记忆：每轮结束后总结用户画像和犯过的错，下次对话注入提示词 */
  memory: boolean;
  /** 技能：把反复做的事、做成功的复杂任务自动总结成技能，下次同类任务按技能做（见 src/lib/agent/learn.ts） */
  skills: boolean;
  /** 新总结出的技能直接启用；关闭时（默认）先放进“待确认”，你点了启用才会用 */
  skillAutoEnable: boolean;
  /**
   * 终端命令（run_command）什么时候要用户确认：
   * 临时授权之外，ask 逐次询问，readonly 自动放行只读命令，auto 自动批准命令。规则拦截优先，删除工具和外部写请求另行审批。
   */
  commandApproval: CommandApprovalMode;
    /** 模型连接 */
  connections: Connection[];
  /** 按子 Agent 算力档位或维护任务覆盖默认模型与思考强度，留空则跟随主对话模型 */
  subagentModels?: Partial<Record<SubagentModelTier, SubagentModelSelection>>;
  /** 全局原始思维链（CoT）压缩摘要配置；作用于普通对话、项目主控及所有独立子线程 */
  reasoningSummary?: ReasoningSummaryConfig;
  /** 在对话模型选择器中隐藏的模型厂商 */
  hiddenModelVendors: ModelVendorId[];
  /** 当前使用的模型："mock" 或 "连接id/模型名" */
  currentModel: string;
  reasoningEffort: ReasoningEffort;
  /** 设置格式的版本号，用来升级旧数据（见 normalizeSettings 里的 maxSteps） */
  version: number;
}

/** 子 Agent 模型与思考强度选择（与主对话 model + effort 结构保持 1:1 一致）。 */
export interface SubagentModelSelection {
  model: string;
  effort: ReasoningEffort;
}

/** 支持按算力档位或维护任务（压缩摘要）独立配置专用模型与思考强度。 */
export const SUBAGENT_MODEL_TIERS = ["default", "fast", "strong", "maintenance"] as const;
export type SubagentModelTier = (typeof SUBAGENT_MODEL_TIERS)[number];
/** @deprecated 旧角色别名，统一使用 SubagentModelTier。 */
export type SubagentModelRole = SubagentModelTier;
export const SUBAGENT_MODEL_ROLES = SUBAGENT_MODEL_TIERS;

export const CODE_FONTS = ["jetbrains", "fira", "plex", "source", "geist", "roboto", "cascadia", "consolas"] as const;
export type CodeFont = (typeof CODE_FONTS)[number];

export const DEFAULT_SETTINGS: Settings = {
  name: "用户",
  theme: "system",
  contrast: "default",
  chatWidth: "normal",
  fontSize: "normal",
  customFontSize: 14,
  sideFontSize: "normal",
  codeFont: "jetbrains",
  themeColors: {
    dark: { preset: "default-dark", background: "", foreground: "", accent: "" },
    light: { preset: "default-light", background: "", foreground: "", accent: "" },
  },
  sendKey: "enter",
  autoOpen: true,
  systemPrompt: "",
  maxSteps: 128,
  maxFixRounds: 3,
  memory: true,
  skills: true,
  skillAutoEnable: false,
  commandApproval: "readonly",
  connections: [],
  reasoningSummary: { enabled: true },
  hiddenModelVendors: [],
  currentModel: "mock",
  reasoningEffort: "default",
  version: 2,
};

/** 校验并补全：只接受已知字段和合法取值，防止前端传来脏数据写坏文件 */
export function normalizeSettings(input: unknown): Settings {
  const s = (input && typeof input === "object" ? input : {}) as Partial<Record<keyof Settings, unknown>>;
  const d = DEFAULT_SETTINGS;
  return {
    name: typeof s.name === "string" && s.name.trim() ? s.name.trim().slice(0, 32) : d.name,
    theme: s.theme === "light" || s.theme === "dark" || s.theme === "system" ? s.theme : d.theme,
    contrast: s.contrast === "strong" ? "strong" : "default",
    chatWidth: s.chatWidth === "narrow" || s.chatWidth === "wide" ? s.chatWidth : "normal",
    fontSize: s.fontSize === "small" || s.fontSize === "large" || s.fontSize === "custom" ? s.fontSize : "normal",
    customFontSize: Number.isFinite(Number(s.customFontSize)) && Number(s.customFontSize) > 0
      ? Math.min(22, Math.max(11, Math.round(Number(s.customFontSize) * 2) / 2))
      : d.customFontSize,
    sideFontSize: s.sideFontSize === "small" || s.sideFontSize === "large" || s.sideFontSize === "xlarge" ? s.sideFontSize : "normal",
    codeFont: CODE_FONTS.includes(s.codeFont as CodeFont) ? (s.codeFont as CodeFont) : d.codeFont,
    themeColors: (() => {
      const tc = s.themeColors && typeof s.themeColors === "object" ? s.themeColors as Record<string, unknown> : {};
      return {
        dark: normalizeThemePalette(tc.dark, "default-dark"),
        light: normalizeThemePalette(tc.light, "default-light"),
      };
    })(),
    sendKey: s.sendKey === "mod-enter" ? "mod-enter" : "enter",
    autoOpen: typeof s.autoOpen === "boolean" ? s.autoOpen : d.autoOpen,
    systemPrompt: typeof s.systemPrompt === "string" ? s.systemPrompt.slice(0, 8000) : d.systemPrompt,
    // 版本 1（没有 version 字段）的默认步数是 8：工具变多以后 8 步太少，复杂任务做一半就被截断。
    // 旧设置里存的 8 当作“没改过”，升级成新的默认值；升级后存进去的是 version 2，之后用户自己选 8 也不会再被改
    maxSteps:
      Number.isFinite(Number(s.maxSteps)) && !(s.version !== 2 && Number(s.maxSteps) === 8)
        ? Math.min(512, Math.max(1, Math.round(Number(s.maxSteps))))
        : d.maxSteps,
    maxFixRounds: Number.isFinite(Number(s.maxFixRounds)) ? Math.min(10, Math.max(0, Math.round(Number(s.maxFixRounds)))) : d.maxFixRounds,
    memory: typeof s.memory === "boolean" ? s.memory : d.memory,
    skills: typeof s.skills === "boolean" ? s.skills : d.skills,
    skillAutoEnable: typeof s.skillAutoEnable === "boolean" ? s.skillAutoEnable : d.skillAutoEnable,
    commandApproval: isCommandApprovalMode(s.commandApproval) ? s.commandApproval : "readonly",
    connections: Array.isArray(s.connections) ? s.connections.slice(0, 20).map(normalizeConnection).filter((c): c is Connection => !!c) : [],
    ...(normalizeSubagentModels(s.subagentModels) ? { subagentModels: normalizeSubagentModels(s.subagentModels) } : {}),
    reasoningSummary: normalizeReasoningSummary(s.reasoningSummary),
    hiddenModelVendors: Array.isArray(s.hiddenModelVendors)
      ? [...new Set(s.hiddenModelVendors.filter((v): v is ModelVendorId => typeof v === "string" && VENDOR_ID_SET.has(v)))]
      : [],
    currentModel: typeof s.currentModel === "string" && s.currentModel ? s.currentModel : d.currentModel,
    reasoningEffort: REASONING_EFFORTS.find((effort) => effort === s.reasoningEffort) ?? "default",
    version: d.version,
  };
}

function normalizeSubagentModels(raw: unknown): Partial<Record<SubagentModelTier, SubagentModelSelection>> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Partial<Record<SubagentModelTier, SubagentModelSelection>> = {};
  for (const tier of SUBAGENT_MODEL_TIERS) {
    const value = (raw as Record<string, unknown>)[tier];
    if (typeof value === "string" && value.trim() && value.trim().length <= 180) {
      // 兼容旧版仅存模型字符串的 settings.json
      out[tier] = { model: value.trim(), effort: "default" };
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      const rec = value as Record<string, unknown>;
      if (typeof rec.model === "string" && rec.model.trim() && rec.model.trim().length <= 180) {
        const effort = REASONING_EFFORTS.find((item) => item === rec.effort) ?? "default";
        out[tier] = { model: rec.model.trim(), effort };
      }
    }
  }
  return Object.keys(out).length ? out : undefined;
}

function normalizeReasoningSummary(raw: unknown): ReasoningSummaryConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { enabled: true };
  const rec = raw as Record<string, unknown>;
  const enabled = typeof rec.enabled === "boolean" ? rec.enabled : true;
  const model = typeof rec.model === "string" && rec.model.trim() && rec.model.trim().length <= 180 ? rec.model.trim() : undefined;
  const effort: ReasoningSummaryEffort | undefined = rec.effort === "disabled"
    ? "disabled"
    : REASONING_EFFORTS.find((item) => item === rec.effort);
  return {
    enabled,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  };
}

/**
 * 解析当前生效的 CoT 压缩专用模型与思考档位：
 * - 若用户显式关闭 reasoningSummary.enabled，则返回 undefined；
 * - 显式指定模型时优先使用（连接已删或不可用时回退后续档位）；
 * - 未指定模型时按 maintenance -> fast 自动回退；
 * - 未指定思考档位时：DeepSeek 预设优选 "disabled"，支持 "low" 的模型优选 "low"，否则 "default"。
 */
export function resolveReasoningSummaryModel(
  s: Pick<Settings, "connections" | "subagentModels" | "reasoningSummary">,
): { model: string; effort: ReasoningSummaryEffort; source: "explicit" | "maintenance" | "fast" } | undefined {
  const cfg = s.reasoningSummary;
  if (cfg?.enabled === false) return undefined;
  const options = modelOptions({ connections: s.connections });
  const preferredEffort = (modelValue: string, configured?: ReasoningSummaryEffort): ReasoningSummaryEffort => {
    const slash = modelValue.indexOf("/");
    const conn = slash > 0 ? s.connections.find((c) => c.id === modelValue.slice(0, slash)) : undefined;
    const supported = reasoningOptions(s, modelValue);
    if (configured === "disabled") return "disabled";
    if (configured && supported.includes(configured)) return configured;
    if (conn?.preset === "deepseek") return "disabled";
    if (supported.includes("low")) return "low";
    return "default";
  };

  if (cfg?.model && cfg.model !== "mock" && options.some((opt) => opt.value === cfg.model)) {
    return { model: cfg.model, effort: preferredEffort(cfg.model, cfg.effort), source: "explicit" };
  }
  for (const tier of ["maintenance", "fast"] as const) {
    const picked = s.subagentModels?.[tier];
    if (!picked?.model || picked.model === "mock" || !options.some((opt) => opt.value === picked.model)) continue;
    const effort: ReasoningSummaryEffort = picked.effort !== "default" && reasoningOptions(s, picked.model).includes(picked.effort)
      ? picked.effort
      : preferredEffort(picked.model, undefined);
    return { model: picked.model, effort, source: tier };
  }
  return undefined;
}

/**
 * 解析指定子 Agent 档位的专用模型、思考强度与上下文窗口：
 * - 先查目标档位；非 default 档位未配置时回退到 default 档位；
 * - 模型连接已删除或不可用时返回 undefined（安全回退主对话模型）；
 * - 若所存思考强度超出该模型支持列表，自动收敛为 "default"。
 */
export function resolveSubagentModel(
  s: Pick<Settings, "connections" | "subagentModels">,
  tier: SubagentModelTier,
): { model: string; effort: ReasoningEffort; contextWindow: number } | undefined {
  const picked = s.subagentModels?.[tier] ?? (tier !== "default" ? s.subagentModels?.default : undefined);
  if (!picked?.model) return undefined;
  const options = modelOptions({ connections: s.connections });
  const matched = options.find((opt) => opt.value === picked.model);
  if (!matched) return undefined;
  const supported = reasoningOptions(s, picked.model);
  const effort = supported.includes(picked.effort) ? picked.effort : "default";
  return {
    model: picked.model,
    effort,
    contextWindow: currentOption({ ...DEFAULT_SETTINGS, connections: s.connections, currentModel: picked.model }).contextWindow,
  };
}

function normalizeConnection(x: unknown): Connection | null {
  if (!x || typeof x !== "object") return null;
  const c = x as Record<string, unknown>;
  const id = typeof c.id === "string" && /^[a-z0-9_-]{1,40}$/i.test(c.id) ? c.id : null;
  if (!id) return null;
  const preset = c.preset === "deepseek" || c.preset === "anthropic" ? c.preset : "custom";
  const models = Array.isArray(c.models)
    ? c.models
        .map((m) => {
          const e = (m ?? {}) as Record<string, unknown>;
          const mid = typeof e.id === "string" ? e.id.trim().slice(0, 120) : "";
          const cw = Number(e.contextWindow);
          if (!mid) return null;
          const configuredEfforts = e.reasoningEfforts;
          const reasoningEfforts = preset === "custom" && Array.isArray(configuredEfforts)
            ? MODEL_REASONING_EFFORTS.filter((effort) => configuredEfforts.includes(effort)) : [];
          const model: ModelEntry = { id: mid, contextWindow: validContextWindow(Math.round(cw)) };
          if (typeof e.displayName === "string" && e.displayName.trim()) model.displayName = e.displayName.trim();
          if (reasoningEfforts.length) model.reasoningEfforts = reasoningEfforts;
          if (REASONING_MODES.includes(e.reasoningMode as ReasoningMode) && e.reasoningMode !== "auto") {
            model.reasoningMode = e.reasoningMode as ReasoningMode;
          }
          return model;
        })
        .filter((m): m is ModelEntry => !!m)
        .slice(0, 50)
    : [];
  return {
    id,
    ...(typeof c.maxConcurrency === "number" && Number.isInteger(c.maxConcurrency) && c.maxConcurrency >= 1 && c.maxConcurrency <= 64
      ? { maxConcurrency: c.maxConcurrency } : {}),
    name: typeof c.name === "string" && c.name.trim() ? c.name.trim().slice(0, 40) : PRESETS[preset].name,
    preset,
    baseUrl: typeof c.baseUrl === "string" ? c.baseUrl.trim().slice(0, 300) : "",
    apiKey: typeof c.apiKey === "string" ? c.apiKey.trim().slice(0, 400) : "",
    models,
    sendReasoning: typeof c.sendReasoning === "boolean" ? c.sendReasoning : preset === "deepseek",
    thinking: c.thinking === "enabled" || c.thinking === "disabled" ? c.thinking : "default",
  };
}

/** 用量统计（/api/usage 返回） */
export interface UsageStats {
  sessions: number;
  cacheHitTokens: number;
  turns: number; // 用户发了几次消息
  modelCalls: number; // 模型被调用几次（一轮可能多次）
  toolCalls: number;
  toolErrors: number;
  /** 没有执行的工具调用：用户拒绝、点了停止、被系统跳过（不算出错） */
  toolSkipped?: number;
  artifacts: number;
  inputTokens: number;
  outputTokens: number;
  modelMs: number;
  toolMs: number;
  byTool: { name: string; count: number; errors: number; avgMs: number }[];
  byDay: { date: string; turns: number; tokens: number }[]; // 最近 14 天
  /** 最近 252 天（36 周 × 7 天）按日统计，供年度热力图、近 30 天与近 7 天视图使用 */
  byDayLong?: { date: string; turns: number; tokens: number }[];
  /** 单轮任务最长耗时（毫秒，累计该轮模型与工具耗时） */
  longestTaskMs?: number;
  /** 按用途分：对话 / 上下文压缩 / 记忆整理 / 技能学习 / 思考摘要 */
  byKind: { kind: "chat" | "compact" | "reflect" | "learn" | "reasoning_summary"; calls: number; tokens: number }[];
  /** 其中按字数估算的 token（API 没返回用量的调用） */
  estimatedTokens: number;
}
