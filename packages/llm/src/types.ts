/**
 * 模型接口 —— A.ai 与任何大模型之间唯一的契约。
 *
 * 消息格式参照 OpenAI Chat Completions（role / content / tool_calls），
 * 这样云端 API、Ollama、vLLM 等 OpenAI 兼容服务都能直接对接。
 * 接入新模型 = 新建一个实现 LLMProvider 的类，然后在 ./index.ts 里注册。
 */

import type { ModelReasoningEffort } from "../../protocol/src/lib/reasoning-effort";
import type { ReasoningFormat } from "../../protocol/src/lib/reasoning";

export type Role = "system" | "user" | "assistant" | "tool";

export interface ToolCall {
  id: string;
  name: string;
  /** JSON 字符串，与 OpenAI 一致 */
  arguments: string;
}

export interface ChatMessage {
  role: Role;
  content: string;
  /** assistant 的思考过程（推理模型才有；只用于展示，不再发回给模型） */
  reasoning?: string;
  /** assistant 发起的工具调用 */
  toolCalls?: ToolCall[];
  /** role=tool 时，对应哪一次调用 */
  toolCallId?: string;
  /**
   * assistant：模型原始返回的内容块（只有部分 provider 有，格式由 provider 自己定）。
   * Claude 的思考块带签名，下次请求要原样发回，所以整条回复原样存着（见 providers/anthropic.ts）
   */
  raw?: unknown;
}

/** JSON Schema（只用到常见子集） */
export type JSONSchema = {
  type: "object" | "string" | "number" | "integer" | "boolean" | "array";
  description?: string;
  properties?: Record<string, JSONSchema>;
  required?: string[];
  enum?: string[];
  items?: JSONSchema;
};

export interface ToolSpec {
  name: string;
  description: string;
  parameters: JSONSchema;
}

/** 仅供本地轨迹使用。领取时采样，避免把后续调低的上限误当作超发。 */
export interface CapacitySample {
  queued: boolean;
  queueMs: number;
  active: number;
  limit: number;
  firstTokenMs?: number;
}

export interface ChatRequest {
  /** 由并发控制层消费并移除，不传入模型请求。 */
  onCapacity?: (sample: CapacitySample) => void;
  messages: ChatMessage[];
  tools?: ToolSpec[];
  temperature?: number;
  /** 子任务预留本次输出额度。未指定时沿用适配器默认。 */
  maxOutputTokens?: number;
  signal?: AbortSignal;
}

/** 一次模型调用消耗的 token 数（API 计费和“用量”页面都靠它） */
export interface Usage {
  inputTokens: number; // 本次请求发给模型的全部 token（= 上下文占用）
  outputTokens: number; // 模型生成的 token（含思考）
  cacheHitTokens?: number; // 输入中命中缓存的部分（DeepSeek: prompt_cache_hit_tokens，更便宜）
  cacheWriteTokens?: number; // 输入中新建缓存的部分，仅在提供方上报时存在
  reasoningTokens?: number; // 输出中用于思考的部分
  /** true = API 没返回用量（本地模型、中途停止），这是按字数估算的 */
  estimated?: boolean;
}

/** 适配器可供轨迹查看的白名单选项，不包含地址、凭据、消息和提供方原始内容。 */
export interface ModelRequestOptions {
  protocol: "openai-compatible" | "openai-responses" | "anthropic" | "mock";
  model: string;
  temperature?: number;
  thinking?: "enabled" | "disabled" | "adaptive";
  reasoningEffort?: ModelReasoningEffort;
  reasoningFormat?: ReasoningFormat | "unknown";
  maxOutputTokens?: number;
  sendReasoning?: boolean;
  includeUsage?: boolean;
  serverFallback?: boolean;
}

/**
 * 流式输出的五种块：
 * - reasoning：思考过程增量（如 DeepSeek-R1 的 reasoning_content、Claude 的 thinking）
 * - text：回答文字增量
 * - tool_call_delta：工具参数的增量（可选）。只给界面实时显示“正在写的代码”，执行以 tool_call 为准
 * - tool_call：一个“完整”的工具调用（参数拼好之后再发出）
 * - done：本轮结束；usage 可选 —— 大多数 API 在流的最后一块里返回用量（OpenAI 需要 stream_options.include_usage）
 */
export type StreamChunk =
  | { type: "reasoning"; delta: string; format?: ReasoningFormat }
  | { type: "text"; delta: string }
  | { type: "tool_call_delta"; index: number; name: string; delta: string }
  | { type: "tool_call"; call: ToolCall }
  | { type: "raw"; raw: unknown } // 原始回复，agent 存进 assistant 消息的 raw 字段
  | { type: "done"; finishReason?: "stop" | "tool_calls" | "length" | string; usage?: Usage };

export interface LLMProvider {
  /** 本地配额标识，不进入模型请求。 */
  readonly connectionId?: string;
  readonly maxConcurrency?: number;
  /** 显示用的名字，例如 "mock" / "deepseek-chat" */
  readonly id: string;
  /** 可选。旧适配器只有 stream 时，轨迹仍能记录 A.ai 发起的请求。 */
  requestOptions?(req: ChatRequest): ModelRequestOptions;
  /** 唯一必须实现的方法 */
  stream(req: ChatRequest): AsyncIterable<StreamChunk>;
}
