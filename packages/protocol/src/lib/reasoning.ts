/**
 * 思考内容（Reasoning / CoT）语义类型、四层识别静态部分（L0/L1/L2）与展示辅助。
 * 放在 protocol 包内，确保浏览器端（packages/ui）与服务端（packages/llm）共享同一套契约，
 * 不违反 scripts/check-dependencies.ts 的客户端依赖隔离规则。
 */
import type { ReasoningEffort } from "../agent-events";

/** 思考流来源形态：raw = 完整原始思维链，summary = 服务端已提炼的思考摘要。 */
export type ReasoningFormat = "raw" | "summary";

/** 模型级显式覆写配置：auto 按四层规则自动识别；raw / summary 强制锁定。 */
export const REASONING_MODES = ["auto", "raw", "summary"] as const;
export type ReasoningMode = (typeof REASONING_MODES)[number];

/** 展示摘要的生成来源：model = 专用小模型提炼，heuristic = 本地抽取降级，passthrough = 直通透传（已是摘要或短思考免压）。 */
export type ReasoningSummarySource = "model" | "heuristic" | "passthrough";

/** 摘要专用小模型的思考档位：disabled 表示优先关闭小模型自身思考，降低延迟与费用。 */
export type ReasoningSummaryEffort = "disabled" | ReasoningEffort;

/** 全局 CoT 压缩摘要配置（同时作用于普通对话、项目主控台与所有独立子线程）。 */
export interface ReasoningSummaryConfig {
  /** 是否启用对原始思维链（raw）的压缩摘要；开启时对 summary 模型仍自动直通不二次压缩。 */
  enabled: boolean;
  /** 专用摘要小模型（格式 "连接id/模型名"）；留空时按 maintenance -> fast -> 本地抽取降级。 */
  model?: string;
  /** 专用摘要小模型的思考档位；留空时按模型能力自动优选（DeepSeek 优先 disabled，支持 low 优先 low，否则 default）。 */
  effort?: ReasoningSummaryEffort;
}

/**
 * 供 L0/L1/L2 识别使用的最小连接字段，避免与 settings.ts 产生运行时循环引用。
 */
export interface ReasoningConnectionHint {
  preset: "deepseek" | "anthropic" | "custom";
  baseUrl?: string;
  name?: string;
}

const SUMMARY_MODEL_RE = /(^|[\s/:_-])(o[134](?:[-.]|$)|gpt-[56](?:[-.]|$)|codex|gemini-(?:2\.5|3)(?:[-.]|$)|claude-(?:opus|sonnet|haiku)?-?[45](?:[-.]|$))/i;
const RAW_MODEL_RE = /(^|[\s/:_-])(deepseek|qwq|qwen-?3(?:[-._:/\s]|$)|kimi.*think|k2.*think|glm-?z1|glm-?4\.[56]|minimax-?m1)/i;

/**
 * L0 → L1 → L2 静态判定模型思考输出形态。
 * 未命中时返回 "unknown"，由服务端运行时 L3（长度阈值 + 内容特征打分）兜底。
 */
export function inferModelReasoningFormat(
  option: { value?: string; modelId?: string; label?: string; reasoningMode?: ReasoningMode },
  connection?: ReasoningConnectionHint,
): ReasoningFormat | "unknown" {
  // L0：用户显式锁定的模型级形态优先
  if (option.reasoningMode === "raw" || option.reasoningMode === "summary") return option.reasoningMode;

  // L1：已知协议与内置预设
  if (option.value === "mock") return "summary";
  if (connection?.preset === "anthropic") return "summary";
  if (connection?.preset === "deepseek") return "raw";

  const baseUrl = (connection?.baseUrl ?? "").toLowerCase();
  if (connection?.preset === "custom" && baseUrl && URL.canParse(baseUrl)) {
    const host = new URL(baseUrl).hostname;
    const model = option.modelId ?? "";
    if (host === "api.openai.com" && /^gpt-6(?:\.2-(?:sol|astra)|\.1-terra|-luna)(?:-\d{4}-\d{2}-\d{2})?$/.test(model)) {
      return "summary";
    }
  }

  // L2：聚合网关/第三方订阅（如 OpenCode、OpenRouter）按模型 ID 族谱识别
  const modelKey = `${option.modelId ?? ""} ${option.label ?? ""}`.toLowerCase();
  if (SUMMARY_MODEL_RE.test(modelKey) || /claude-(?:4|5)/i.test(modelKey)) return "summary";
  if (RAW_MODEL_RE.test(modelKey)) return "raw";
  if (/ollama|11434/.test(baseUrl)) return "raw";

  return "unknown";
}

/**
 * 聊天主界面与子线程对话框统一使用的思考展示文本。
 * 存在压缩摘要时优先显示摘要；否则退回上游原话（适用于 summary 模型、短思考免压或旧历史数据）。
 */
export function displayReasoning(message: { reasoning?: string; reasoningSummary?: string } | undefined): string {
  if (!message) return "";
  return message.reasoningSummary?.trim() ? message.reasoningSummary : (message.reasoning ?? "");
}
