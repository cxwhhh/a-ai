import type { LLMProvider } from "./types";
import { MockProvider } from "./providers/mock";
import { OpenAICompatibleProvider } from "./providers/openai-compatible";
import { AnthropicProvider } from "./providers/anthropic";
import { OpenAIResponsesProvider } from "./providers/openai-responses";
import { openAIReasoningProtocol, reasoningOptions, resolveReasoningSummaryModel, resolveSubagentModel, type Settings, type SubagentModelTier } from "../../protocol/src/lib/settings";
import { inferModelReasoningFormat } from "../../protocol/src/lib/reasoning";

export * from "./types";
export * from "./reasoning-summary";

/**
 * 根据设置里选中的模型，创建对应的 provider。
 *   "mock"                 → MockProvider（不联网演示）
 *   "连接id/模型名"         → 按连接和模型使用 Chat Completions、Claude Messages 或 OpenAI Responses
 * 新增一种协议（比如 Anthropic 原生协议）= 写一个新 provider 类，在这里加一个分支。
 */
export function getProvider(s: Pick<Settings, "connections" | "currentModel"> & Partial<Pick<Settings, "reasoningEffort">>): LLMProvider {
  if (!s.currentModel || s.currentModel === "mock") return new MockProvider();
  const slash = s.currentModel.indexOf("/");
  const connId = s.currentModel.slice(0, slash);
  const model = s.currentModel.slice(slash + 1);
  const c = s.connections.find((x) => x.id === connId);
  if (!c) throw new Error("所选模型的连接已被删除，请在输入框下方重新选择模型");
  if (!c.apiKey) throw new Error(`连接「${c.name}」还没有填写 API Key（设置 → 模型）`);
  if (!c.baseUrl) throw new Error(`连接「${c.name}」还没有填写 Base URL（设置 → 模型）`);
  const selection = s.reasoningEffort ?? "default";
  if (!reasoningOptions(s, s.currentModel).includes(selection)) throw new Error("该模型不支持所选思考强度");
  const effort = selection === "default" ? undefined : selection;
  const options = { baseUrl: c.baseUrl, apiKey: c.apiKey, model, label: `${c.name} · ${model}`, effort };
  const configured = (provider: LLMProvider) => Object.assign(provider, { connectionId: c.id, maxConcurrency: c.maxConcurrency });
  // Claude 用 Anthropic 自己的协议（官方 SDK），不走 OpenAI 兼容
  if (c.preset === "anthropic") return configured(new AnthropicProvider(options));
  const protocol = openAIReasoningProtocol(c, model);
  if (protocol === "openai-responses") return configured(new OpenAIResponsesProvider({ ...options, source: s.currentModel }));
  // 只有原生 DeepSeek 需要显式开启思考并回传思考正文。标准 OpenAI 档位用 reasoning_effort。
  const deepSeekEffort = c.preset === "deepseek" && effort !== undefined;
  const entry = c.models.find((m) => m.id === model);
  const reasoningFormat = inferModelReasoningFormat({ value: s.currentModel, modelId: model, label: entry?.displayName, reasoningMode: entry?.reasoningMode }, c);
  return configured(new OpenAICompatibleProvider({
    ...options,
    sendReasoning: c.sendReasoning || deepSeekEffort,
    thinking: deepSeekEffort ? "enabled" : c.thinking === "default" ? undefined : c.thinking,
    completionTokenLimit: protocol === "openai-compatible",
    reasoningFormat,
  }));
}

/**
 * 构造专门用于 CoT 增量压缩摘要的独立 LLMProvider：
 * - 优先使用 settings.reasoningSummary.model，未设置则按 maintenance -> fast 自动回退；
 * - 显式关闭思考（effort === "disabled"）时对 DeepSeek/兼容连接发 thinking: "disabled" 且不传 reasoning_effort；
 * - 始终关闭 sendReasoning，且不绑定父连接并发池，防止与并行子线程死锁；
 * - 缺失配置或鉴权不完整时返回 undefined，调用方静默降级到本地抽取摘要。
 */
export function getReasoningSummaryProvider(
  s: Pick<Settings, "connections" | "subagentModels" | "reasoningSummary">,
): LLMProvider | undefined {
  const resolved = resolveReasoningSummaryModel(s);
  if (!resolved || resolved.model === "mock") return undefined;
  const slash = resolved.model.indexOf("/");
  if (slash <= 0) return undefined;
  const connId = resolved.model.slice(0, slash);
  const model = resolved.model.slice(slash + 1);
  const c = s.connections.find((x) => x.id === connId);
  if (!c || !c.apiKey || !c.baseUrl) return undefined;
  const supported = reasoningOptions(s, resolved.model);
  const isDisabled = resolved.effort === "disabled";
  const effort = resolved.effort !== "disabled" && resolved.effort !== "default" && supported.includes(resolved.effort)
    ? resolved.effort
    : undefined;
  const label = `摘要 · ${c.name} · ${model}`;
  const base = { baseUrl: c.baseUrl, apiKey: c.apiKey, model, label };
  if (c.preset === "anthropic") {
    const claudeEffort = effort ?? (supported.includes("low") ? "low" : undefined);
    return new AnthropicProvider({ ...base, effort: claudeEffort });
  }
  const protocol = openAIReasoningProtocol(c, model);
  if (protocol === "openai-responses") {
    const respEffort = effort ?? (supported.includes("low") ? "low" : undefined);
    return new OpenAIResponsesProvider({ ...base, effort: respEffort, source: `summary:${resolved.model}` });
  }
  const deepSeekThinking = c.preset === "deepseek"
    ? (isDisabled ? "disabled" : effort ? "enabled" : c.thinking === "default" ? undefined : c.thinking)
    : (isDisabled ? "disabled" : c.thinking === "default" ? undefined : c.thinking);
  return new OpenAICompatibleProvider({
    ...base,
    effort: isDisabled ? undefined : effort,
    sendReasoning: false,
    thinking: deepSeekThinking,
    completionTokenLimit: protocol === "openai-compatible",
  });
}

/** 构造按子 Agent 算力档位/维护任务解析模型与思考强度的函数；连接缺失或鉴权字段不完整时返回 undefined，安全回退主模型。 */
export function makeSubagentResolver(
  settings: Pick<Settings, "connections" | "subagentModels">,
  models: (s: Pick<Settings, "connections" | "currentModel"> & Partial<Pick<Settings, "reasoningEffort">>) => LLMProvider = getProvider,
) {
  if (!settings.subagentModels) return undefined;
  return (tier: SubagentModelTier): { provider: LLMProvider; contextWindow?: number; model?: string; effort?: Settings["reasoningEffort"] } | undefined => {
    const resolved = resolveSubagentModel(settings, tier);
    if (!resolved) return undefined;
    try {
      return {
        provider: models({ connections: settings.connections, currentModel: resolved.model, reasoningEffort: resolved.effort }),
        contextWindow: resolved.contextWindow,
        model: resolved.model,
        effort: resolved.effort,
      };
    } catch {
      return undefined;
    }
  };
}
