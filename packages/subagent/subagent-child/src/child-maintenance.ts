import type { ChatMessage, ToolSpec, Usage } from "../../../llm/src/types";
import { requireModelEnd } from "../../../llm/src/stream";
import { logUsage } from "../../../application/usage/src/usage";
import { estimateRequest, estimateUsage } from "../../../context-engine/src/context";
import { estimateTokens } from "../../../protocol/src/lib/tokens";
import { CHILD_COMPACTION_PROMPT, planChildCompaction, validateChildCompaction } from "../../subagent-guardrails/src/context-boundary";
import type { TaskRecord } from "../../subagent-recovery/src/ownership-claim";
import { waitForCleanup, type TaskProgress, type TaskWatchdog } from "../../subagent-contract/src/progress-blockers";
import type { TokenBudget } from "../../subagent-contract/src/role-budget";
import { abortable, type ResearchContext } from "../../subagent-recovery/src/runtime-types";
import { isCapacityBound, withStreamTimeout } from "../../subagent-orchestration/src/capacity";

const MAX_COMPACT_CHARS = 8_000;
const CHILD_COMPACT_TIMEOUT_MS = 45_000;

export interface ChildMaintenanceContext {
  record: TaskRecord;
  ctx: ResearchContext;
  window: number;
  budget: TokenBudget;
  progress: TaskProgress;
  signal: AbortSignal;
  watchdog: TaskWatchdog;
  excerpts: ReadonlyMap<string, string>;
  checkpoint(): void;
}

/**
 * 为较长的子任务独立生成阶段工作态，只替换模型请求工作序列，持久化聊天记录与证据原文保持完整。
 * 优先走维护专用模型（settings.subagentModels.maintenance），失败时安全降级回上下文裁剪。
 */
export async function compactChildHistory(
  env: ChildMaintenanceContext,
  messages: ChatMessage[],
  prefixCount: number,
  step: number,
  currentTools: ToolSpec[] | undefined,
  keep = 0,
): Promise<boolean> {
  const { record, ctx, window, budget, progress, signal, watchdog, excerpts, checkpoint } = env;
  const { contract, limits, id, parentCallId } = record;
  const plan = planChildCompaction(messages, prefixCount);
  if (!plan) return false;
  const before = estimateRequest(messages, currentTools);
  const maxCompactOutput = Math.min(1_024, Math.max(256, Math.floor(window / 4)));
  const compactInputLimit = Math.min(window - maxCompactOutput - 128, budget.inputRoom - maxCompactOutput - keep);
  if (compactInputLimit < 512) return false;
  const taskGoal = contract.task.slice(0, 600);
  const promptTokens = estimateTokens(CHILD_COMPACTION_PROMPT) + estimateTokens(taskGoal) + 64;
  const payloadTokenBudget = Math.max(256, compactInputLimit - promptTokens);
  const totalCharBudget = Math.max(400, Math.floor(payloadTokenBudget * 1.1));
  const perItemMax = Math.max(120, Math.min(2_000, Math.floor(totalCharBudget / Math.max(1, plan.part.length))));
  const clipPartText = (text: string, max: number) => text.length <= max ? text
    : `${text.slice(0, Math.ceil(max * 0.7))}\n…（已省略 ${text.length - max} 字）…\n${text.slice(-Math.floor(max * 0.3))}`;
  let serialized = JSON.stringify(plan.part.map(({ role, content, toolCalls, toolCallId }) => ({
    role,
    content: clipPartText(content, perItemMax),
    toolCalls: toolCalls?.map(({ name, arguments: args }) => ({ name, arguments: args.slice(0, Math.min(600, perItemMax)) })),
    toolCallId,
  })));
  const compactMessages: ChatMessage[] = [
    { role: "system", content: CHILD_COMPACTION_PROMPT },
    { role: "user", content: `任务目标：${taskGoal}\n\n较早执行记录：\n${serialized}` },
  ];
  for (let round = 0; round < 3 && estimateRequest(compactMessages) > compactInputLimit && serialized.length > 400; round++) {
    const currentTokens = estimateRequest(compactMessages);
    const ratio = Math.max(0.35, (compactInputLimit * 0.88) / currentTokens);
    serialized = clipPartText(serialized, Math.max(400, Math.floor(serialized.length * ratio)));
    compactMessages[1] = { role: "user", content: `任务目标：${taskGoal}\n\n较早执行记录：\n${serialized}` };
  }
  const preparedTokens = estimateRequest(compactMessages);
  const reserved = preparedTokens <= window - 128
    ? budget.reserve(preparedTokens, Math.min(maxCompactOutput, window - preparedTokens), keep)
    : null;
  if (!reserved) return false;
  const provider = ctx.maintenanceProvider ?? ctx.provider;
  const bound = isCapacityBound(provider);
  const compactSignal = bound ? signal : AbortSignal.any([signal, AbortSignal.timeout(CHILD_COMPACT_TIMEOUT_MS)]);
  const request = { messages: compactMessages, ...(limits.unlimitedTokens ? {} : { maxOutputTokens: Math.min(reserved.output, maxCompactOutput) }), signal: compactSignal };
  if (bound) withStreamTimeout(request, CHILD_COMPACT_TIMEOUT_MS);
  const observed = ctx.trace?.recorder.request(provider, request, {
    phase: "compact", subagentKind: "compact", step: ctx.trace.step, childStep: step, parentId: parentCallId, taskId: id,
    referenceIndex: null,
    agent: { stepBudget: limits.steps, contextWindow: window },
  });
  const startedAt = Date.now();
  const stream = (observed?.stream ?? requireModelEnd(provider.stream(request), compactSignal))[Symbol.asyncIterator]();
  let text = "";
  let reasoning = "";
  let usage: Usage | undefined;
  let complete = false;
  let valid = true;
  try {
    watchdog.progress();
    while (true) {
      const next = await abortable(stream.next(), compactSignal);
      if (next.done) { complete = true; break; }
      const chunk = next.value;
      if (chunk.type === "text") {
        text += chunk.delta;
        if (chunk.delta.trim()) watchdog.progress();
      }
      if (chunk.type === "reasoning") {
        reasoning += chunk.delta;
        if (chunk.delta.trim()) watchdog.progress();
      }
      if (chunk.type === "done") {
        usage = chunk.usage;
        valid = chunk.finishReason !== "length" && chunk.finishReason !== "refusal";
      }
      if (!valid || text.length > MAX_COMPACT_CHARS || chunk.type === "tool_call" || chunk.type === "tool_call_delta") return false;
    }
    if (compactSignal.aborted || !valid || !text.trim()) return false;
    const verifiedState = validateChildCompaction(text, excerpts);
    const stateMessage: ChatMessage = {
      role: "user",
      content: `【子任务阶段工作态】以下是更早步骤的压缩摘要（原工具证据仍可用 read_evidence 按编号回读）：\n${verifiedState}`,
    };
    const candidateMessages = [...plan.prefix, stateMessage, ...plan.preservedGuidance, ...plan.tail];
    if (estimateRequest(candidateMessages, currentTools) >= before) return false;
    messages.splice(0, messages.length, ...candidateMessages);
    return true;
  } catch {
    return false;
  } finally {
    if (!complete && stream.return) await waitForCleanup(stream.return(undefined).catch(() => {}), compactSignal);
    const measured = usage ?? { ...estimateUsage("", text + reasoning), inputTokens: preparedTokens };
    reserved.settle(measured);
    progress.inputTokens += measured.inputTokens;
    progress.outputTokens += measured.outputTokens;
    progress.estimated ||= measured.estimated === true;
    logUsage(ctx.userId, ctx.sessionId, "compact", measured, startedAt);
    checkpoint();
  }
}
