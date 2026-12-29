import { createHash, randomUUID } from "node:crypto";
import type { ChatMessage, ToolCall, Usage } from "../../../llm/src/types";
import { ModelStreamInterrupted, requireModelEnd } from "../../../llm/src/stream";
import { createReasoningSummarizer, FINALIZE_WAIT_MS } from "../../../llm/src/reasoning-summary";
import { logUsage } from "../../../application/usage/src/usage";
import type { SubagentTraceKind, TraceToolResult } from "../../../conversation-trace/src/types";
import { normalizeArgs, parseToolArgs } from "../../../agent-loop/src/args";
import { estimateRequest, estimateUsage } from "../../../context-engine/src/context";
import type { StoredMessage } from "../../../protocol/src/lib/shared";
import { DEFAULT_MODEL_CONTEXT_WINDOW } from "../../../protocol/src/lib/settings";
import type { ApprovalRequest } from "../../../tool-runtime/src/types";
import { requestOperationApproval, type ApprovalNotice } from "../../../permissions/src/approvals";
import { FILE_TOOLS, type CapabilityScope } from "../../subagent-guardrails/src/capability-scope";
import { compactChildHistory } from "./child-maintenance";
import { buildInitialMessages } from "./child-prompt";
import { boundedContext, READ_EVIDENCE_SPEC, readEvidence, type selectContext } from "../../subagent-guardrails/src/context-boundary";
import { beforeRepeatedTail, StreamRepetition, ToolRepetition } from "../../subagent-guardrails/src/loop-guard";
import { beginRetryBackoff, beginVerification, inspectWorkflowTask, park, resumeAfterBackoff, type Lease } from "../../subagent-recovery/src/workflow-store";
import { checkpointTask, getInterruptedWrites, isFileRevision, settleTask } from "../../subagent-recovery/src/ownership-claim";
import type { FileWriteVerification, TaskFileWrite, TaskRecord } from "../../subagent-recovery/src/ownership-claim";
import { emptyProgress, stopReason, waitForCleanup, type Blocker, type ProgressKind, type TaskWatchdog, type TerminalTaskStatus } from "../../subagent-contract/src/progress-blockers";
import { cleanSubagentSummary, savedToolExcerpts, type TaskResult, type TaskVerification } from "../../subagent-contract/src/result-contract";
import { TokenBudget, WRITE_TOOLS } from "../../subagent-contract/src/role-budget";
import { abortable, MAX_TOOL_RECEIPT_CHARS, type ChildChat, type PendingApprovalStore, type ResearchContext } from "../../subagent-recovery/src/runtime-types";
import { codeOutcome, documentExcerpt, executeScopedTool, lookupSignature, resultSource } from "./scoped-tool-executor";

export interface RunSubagentTaskInput {
  record: TaskRecord;
  lease?: Lease;
  ctx: ResearchContext;
  scope: CapabilityScope;
  inherited: ReturnType<typeof selectContext>;
  extraRules: string;
  signal: AbortSignal;
  watchdog: TaskWatchdog;
  chat: ChildChat;
  pendingApprovals: PendingApprovalStore;
  prior?: TaskRecord;
  followup?: boolean;
  verifiedWrites?: readonly FileWriteVerification[];
}

const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);
const RETRYABLE_ERROR_CODES = new Set(["ECONNRESET", "ETIMEDOUT", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_BODY_TIMEOUT"]);

function isRetryableModelError(error: unknown): boolean {
  if (error instanceof ModelStreamInterrupted || (error instanceof Error && error.name === "FirstTokenTimeoutError")) return true;
  if (!error || typeof error !== "object") return false;
  const record = error as { status?: unknown; statusCode?: unknown; code?: unknown; cause?: { code?: unknown } };
  const status = typeof record.status === "number" ? record.status : record.statusCode;
  if (typeof status === "number" && RETRYABLE_HTTP_STATUSES.has(status)) return true;
  const code = record.code ?? record.cause?.code;
  return typeof code === "string" && RETRYABLE_ERROR_CODES.has(code);
}

function collectNestedOutputs(content: string, writtenPaths: Set<string>, artifactIds: Set<string>) {
  const match = /```(?:json)?\s*([\s\S]*?)```/.exec(content);
  try {
    const parsed = JSON.parse(match ? match[1] : content) as { results?: unknown };
    if (!Array.isArray(parsed?.results)) return;
    for (const item of parsed.results) {
      if (!item || typeof item !== "object") continue;
      const rec = item as { writtenPaths?: unknown; artifactIds?: unknown };
      if (Array.isArray(rec.writtenPaths)) for (const p of rec.writtenPaths) if (typeof p === "string" && p) writtenPaths.add(p);
      if (Array.isArray(rec.artifactIds)) for (const aid of rec.artifactIds) if (typeof aid === "string" && aid) artifactIds.add(aid);
    }
  } catch { /* 非结构化回执忽略。 */ }
}

/**
 * V2 子任务执行引擎：
 * - 自由 Markdown/文本交付 + 客观产物元数据（writtenPaths / artifactIds / verification）；
 * - 彻底移除强制 JSON/quote/factKeys 门禁、二次审稿 reviewCandidate 与 2.5s 流式同步落盘；
 * - 保留流式防复读、轮内压缩、瞬时故障退避重试、审批等待挂起、动态写锁与终态落库。
 */
export async function runSubagentTask(input: RunSubagentTaskInput): Promise<TaskRecord> {
  const {
    record, ctx, scope, inherited, extraRules, signal, watchdog, chat,
    pendingApprovals, prior, followup = false, verifiedWrites,
  } = input;
  const { contract, limits, id, parentCallId } = record;
  const traceKind: SubagentTraceKind = scope.revisionPath ? "revision" : followup ? "followup" : scope.access;
  const window = ctx.contextWindow ?? DEFAULT_MODEL_CONTEXT_WINDOW;
  const evidence = [...inherited.evidence];
  const excerpts = new Map(inherited.excerpts);
  const previousToolText = savedToolExcerpts(prior?.messages);
  const cachedEvidence: { id: string; excerpt: string }[] = [];
  for (const proof of prior?.evidence ?? []) {
    if (!proof.tool || !scope.find(proof.tool)) continue;
    try {
      if (FILE_TOOLS.has(proof.tool)) scope.readPath(proof.source);
      if (proof.tool === "web_fetch") scope.checkUrl(new URL(proof.source));
    } catch { continue; }
    const excerpt = previousToolText.get(proof.id);
    if (!excerpt) continue;
    evidence.push(proof);
    excerpts.set(proof.id, excerpt);
    if (cachedEvidence.length < 6) cachedEvidence.push({ id: proof.id, excerpt: excerpt.slice(0, 300) });
  }
  const evidenceIds = [...previousToolText.keys(), ...evidence.map(({ id: eid }) => eid)];
  const stepOffset = Math.max(0, ...evidenceIds.map((item) => Number(/^E(\d+)\./.exec(item)?.[1] ?? 0)));
  const historyLength = chat.messages.length;
  const priorMessageCount = chat.messages.length - (followup ? 1 : 0);
  const progress = emptyProgress();
  const budget = new TokenBudget(limits.tokens, limits.unlimitedTokens);
  const toolRepetition = new ToolRepetition();
  const allowedTools = [...scope.specs];
  const output = (text: string) => ctx.onOutput?.(text + "\n");

  let activeLease = input.lease;
  let parked = 0;
  let wake: (() => void) | undefined;
  const suspend = (kind: "approval" | "message" | "final_input") => {
    if (!parked) wake = park(ctx, id, activeLease, kind);
    parked++;
    const resume = watchdog.pause();
    return () => { try { if (!--parked && !signal.aborted) wake?.(); } finally { resume(); } };
  };
  const confirm = async (call: ToolCall, request: ApprovalRequest) => {
    const approvalPolicy = scope.find(call.name)?.meta?.approvalPolicy;
    const resume = suspend("approval");
    try {
      if (ctx.confirm) {
        const fallbackNotice: ApprovalNotice = { approvalId: `${id}:${call.id}`, command: request.command, reason: request.reason };
        let activeNotice: ApprovalNotice | undefined = fallbackNotice;
        pendingApprovals.set(id, fallbackNotice);
        const onPending = (notice: ApprovalNotice | undefined) => {
          if (notice) {
            activeNotice = notice;
            pendingApprovals.set(id, notice);
          } else {
            if (activeNotice && pendingApprovals.get(id) === activeNotice) pendingApprovals.delete(id);
            activeNotice = undefined;
          }
        };
        try { return await ctx.confirm(record, call, request, signal, onPending, approvalPolicy); }
        finally {
          if (activeNotice && pendingApprovals.get(id) === activeNotice) pendingApprovals.delete(id);
        }
      }
      const mode = ctx.resolveCommandApproval?.(id) ?? record.contract.commandApproval ?? ctx.commandApproval;
      if (!mode) return false;
      return await requestOperationApproval({
        ...ctx, tool: `child:${call.name}`, approvalPolicy, mode, request, signal,
        opened: (notice) => pendingApprovals.set(id, notice),
        closed: () => pendingApprovals.delete(id),
      });
    } finally { resume(); }
  };

  let receivedGuidance = 0;
  let answeredGuidance = 0;
  let candidate: string | undefined;
  const fileWrites = new Map<string, TaskFileWrite>();
  if (!followup && prior && !isFileRevision(prior)) {
    const verifiedByPath = new Map((verifiedWrites ?? []).map((item) => [item.path, item.status]));
    for (const previous of getInterruptedWrites(ctx, prior.id)) {
      const verifiedStatus = verifiedByPath.get(previous.path);
      if (verifiedStatus === "matches-expected") {
        fileWrites.set(previous.path, { path: previous.path, beforeHash: previous.expectedHash, expectedHash: previous.expectedHash });
      } else if (verifiedStatus === "matches-before" || !verifiedByPath.size) {
        fileWrites.set(previous.path, previous);
      }
    }
  }
  const writtenPaths = new Set<string>(verifiedWrites?.filter(({ status }) => status === "matches-expected").map(({ path }) => path) ?? []);
  const artifactIds = new Set<string>();
  const pendingSummaries: Promise<void>[] = [];
  const verification: TaskVerification[] = [];
  let executionFailed = false;
  const hasRunner = Boolean(scope.find("run_command") || scope.find("run_python"));
  const previousCheck = prior?.result?.verification?.at(-1);
  const inheritedPending = scope.access === "workspace" && !followup && !scope.revisionPath &&
    Boolean(prior?.verificationPending || (previousCheck && (previousCheck.exitCode !== 0 || previousCheck.timedOut)));

  const writes = () => ({
    fileWrite: scope.revisionPath ? fileWrites.get(scope.revisionPath) : undefined,
    fileWrites: fileWrites.size ? [...fileWrites.values()] : undefined,
    writtenPaths: writtenPaths.size ? [...writtenPaths] : undefined,
    artifactIds: artifactIds.size ? [...artifactIds] : undefined,
    verificationPending: executionFailed || undefined,
    verification: verification.length ? verification.slice(-8) : undefined,
  });

  let lastStreamCheckpointAt = 0;
  const checkpoint = () => {
    const unansweredMessages = chat.messages.slice(historyLength).filter(({ role }) => role === "user").slice(answeredGuidance);
    if (!checkpointTask(ctx, id, {
      progress, evidence, messages: chat.messages, pendingMessages: chat.pending,
      unansweredMessages, candidate, ...writes(),
    }, activeLease)) {
      throw new Error("子任务所属会话已关闭");
    }
    lastStreamCheckpointAt = Date.now();
  };
  chat.save = checkpoint;

  // 思考与正文流式输出按 1200ms 节流落盘，使前端 900ms 轮询可实时展开查看思考过程且保持极低 SQLite 写频。
  const advance = (kind: ProgressKind) => {
    if (signal.aborted) return;
    watchdog.progress();
    const now = Date.now();
    progress.lastProgressAt = now;
    progress.lastProgressKind = kind;
    if ((kind === "reasoning" || kind === "text") && now - lastStreamCheckpointAt >= 1200) {
      checkpoint();
    }
    if (kind === "text") progress.lastOutputAt = now;
  };

  const { messages, referenceIndex, prefixCount } = buildInitialMessages({
    record, extraRules, scope, inherited, followup, prior,
    verificationPending: inheritedPending,
    chatMessages: chat.messages, priorMessageCount, cachedEvidence, previousToolText, excerpts, verifiedWrites,
  });
  const maintenanceEnv = { record, ctx, window, budget, progress, signal, watchdog, excerpts, checkpoint };

  let summary = "";
  let status: TerminalTaskStatus = "failed";
  let blocker: Blocker | undefined;
  let latestReply = "";
  const unresolved: string[] = [];
  let drainedOnce = false;
  let nestedDelegationFailed = false;

  // 结束前补收尚未等待的二级异步子任务：既在正常 completed 路径执行，也在非 aborted 异常/步数退出路径执行，并如实记录失败项。
  const drainPendingDelegations = async () => {
    if (drainedOnce || signal.aborted || !ctx.drainDelegations) return;
    drainedOnce = true;
    const resumeDrain = watchdog.pause();
    try {
      const drained = await ctx.drainDelegations();
      for (const item of drained) {
        for (const p of item.writtenPaths ?? []) writtenPaths.add(p);
        for (const aid of item.artifactIds ?? []) artifactIds.add(aid);
        if (item.status !== "completed") {
          nestedDelegationFailed = true;
          const reason = item.summary ? `：${item.summary.replace(/\s+/g, " ").trim().slice(0, 120)}` : "";
          unresolved.push(`二级异步子任务 ${item.taskId} 未完成（${item.status}）${reason}`);
        }
      }
    } finally {
      resumeDrain();
    }
  };

  const hasPartialResult = () => Boolean(evidence.length || summary.trim() || writtenPaths.size || artifactIds.size);
  const workflowExpired = () => {
    const deadline = activeLease ? inspectWorkflowTask(ctx, id)?.task.deadline : undefined;
    return deadline !== undefined && Date.now() >= deadline;
  };

  try {
    status = await runSteps();
  } catch (error) {
    if (signal.aborted) ({ status, blocker } = stopReason(signal, hasPartialResult()));
    else if (workflowExpired()) {
      status = "timed-out";
      blocker = { code: "timeout", detail: "子任务达到截止时间" };
    } else if (error instanceof Error && error.name === "FirstTokenTimeoutError") {
      status = "timed-out";
      blocker = { code: "timeout", detail: error.message };
    } else {
      status = hasPartialResult() ? "partial" : "failed";
      blocker = { code: "model", detail: "子任务执行中断，请查看对应轨迹或重试" };
    }
  }

  if (!signal.aborted && !workflowExpired() && ctx.drainDelegations && !drainedOnce) {
    try { await drainPendingDelegations(); } catch { /* 收口失败不掩盖主终态 */ }
  }
  if (status === "completed" && !signal.aborted) {
    if (workflowExpired()) {
      status = "timed-out";
      blocker = { code: "timeout", detail: "子任务达到截止时间" };
    } else {
      beginVerification(ctx, id, activeLease);
    }
  }
  if (signal.aborted && (status === "completed" || signal.reason?.name === "AbortError" || signal.reason?.name === "TimeoutError")) {
    ({ status, blocker } = stopReason(signal, hasPartialResult()));
  }
  if (status === "completed" && executionFailed) {
    status = "partial";
    blocker = { code: "tool", detail: "最近一次命令或脚本执行未通过，请查看 verification 退出码" };
  }
  if (status === "completed" && nestedDelegationFailed) {
    status = "partial";
    blocker = { code: "tool", detail: "部分二级异步子任务未完成，请查看 unresolved 明细" };
  }
  if (blocker) progress.blockers.push(blocker);
  chat.save = undefined;
  chat.messages.push(...chat.pending.splice(0));
  const guidance = chat.messages.slice(historyLength).filter((message) => message.role === "user").map(({ content }) => content);
  const unanswered = guidance.length - answeredGuidance;
  if (unanswered) {
    if (status === "completed") status = "partial";
    unresolved.push(`有 ${unanswered} 条给子 Agent 的补充尚未回答`);
  }
  const dialogue = guidance.length ? { messages: guidance, reply: latestReply || undefined, unanswered } : undefined;
  const result: TaskResult = {
    status,
    summary: cleanSubagentSummary(summary),
    evidence,
    unresolved,
    progress,
    dialogue,
    writtenPaths: writtenPaths.size ? [...writtenPaths] : undefined,
    artifactIds: artifactIds.size ? [...artifactIds] : undefined,
    verification: verification.length ? verification.slice(-8) : undefined,
  };
  // 结算前仅对仍在途的异步思考摘要做短宽限等待（工具期间已完成的为 0ms），用户停止时直接收尾。
  if (pendingSummaries.length && !signal.aborted) {
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled(pendingSummaries),
      new Promise<void>((resolve) => {
        graceTimer = setTimeout(resolve, FINALIZE_WAIT_MS);
        graceTimer.unref?.();
      }),
    ]);
    if (graceTimer) clearTimeout(graceTimer);
  }
  if (!settleTask(ctx, id, result, chat.messages, writes(), activeLease, signal.reason?.name === "HostShutdown")) {
    throw new Error("子任务结算记录已失效");
  }
  return {
    ...record, status, progress, evidence, messages: chat.messages, result,
    writeAttempts: fileWrites.size ? [...fileWrites.keys()] : undefined, updatedAt: Date.now(),
  };

  async function runSteps(): Promise<TerminalTaskStatus> {
    signal.throwIfAborted();
    output(`子任务 ${id} 已开始（${scope.access}）`);
    let compactedSteps = 0;
    let failedSteps = 0;
    let truncations = 0;
    let fixReminded = 0;
    const stepMaxOutput = window;
    const maxCallArgsChars = scope.access === "workspace" ? 200_000 : 32_000;
    const needsHistoricalRead = Boolean(prior && evidence.some(({ id: eid }) => previousToolText.has(eid)));

    for (let step = 1; step <= limits.steps; step++) {
      signal.throwIfAborted();
      let last = step === limits.steps || progress.toolCalls >= limits.toolCalls;
      let tools = last ? undefined : (scope.toolsFor ? scope.toolsFor(chat.messages) : allowedTools);

      if (!last && step < limits.steps && compactedSteps < 3 && budget.inputRoom >= 2_048) {
        const compactCeiling = Math.floor(Math.min(window, budget.inputRoom) * 0.72);
        if (estimateRequest(messages, tools) > compactCeiling) {
          const compacted = await compactChildHistory(maintenanceEnv, messages, prefixCount, step, tools, 0);
          signal.throwIfAborted();
          if (compacted) compactedSteps++;
        }
      }

      const stepGuidance = chat.pending.map(({ content }): ChatMessage => ({ role: "user", content: `【用户直接补充】${content}` }));
      const ready = [...messages, ...stepGuidance];
      const fit = (inputLimit: number) => {
        const prepared = boundedContext(ready, tools, inputLimit);
        if (!tools || (!prepared.compactedEvidence && !needsHistoricalRead && !compactedSteps) || tools.includes(READ_EVIDENCE_SPEC)) {
          return prepared;
        }
        tools = [...tools, READ_EVIDENCE_SPEC];
        return boundedContext(ready, tools, inputLimit);
      };
      const prepareStep = (maxOutput: number) => {
        const requestedOutput = Math.min(maxOutput, scope.access === "workspace" ? 2_048 : 1_024);
        const inputLimit = Math.min(window - requestedOutput, budget.inputRoom - requestedOutput + 128);
        const prepared = fit(inputLimit);
        const outputLimit = Math.min(maxOutput, window - prepared.tokens);
        return { prepared, reserved: prepared.tokens <= inputLimit ? budget.reserve(prepared.tokens, outputLimit, 0) : null };
      };

      let attempt = last ? undefined : prepareStep(stepMaxOutput);
      if (last) {
        tools = undefined;
        ready.push({
          role: "user",
          content: "现在直接交付最终结果。简洁总结已完成的工作、实际改动/交付的文件或产物、验证结果及未解决问题，不要再调用工具。",
        });
        attempt = prepareStep(stepMaxOutput);
      }
      if (!attempt?.reserved) {
        const prepared = fit(Math.min(window - 128, budget.inputRoom));
        attempt = { prepared, reserved: prepared.tokens <= window - 128 ? budget.reserve(prepared.tokens) : null };
      }
      const { prepared, reserved } = attempt;
      if (!prepared || !reserved) {
        blocker = { code: "budget", detail: "子任务剩余的上下文或 token 预算不足以发起下一次请求" };
        return hasPartialResult() ? "partial" : "blocked";
      }

      const maxRetries = Math.max(0, Math.min(5, ctx.retryPolicy?.maxRetries ?? 2));
      const baseDelayMs = Math.max(1, ctx.retryPolicy?.baseDelayMs ?? 500);
      const maxDelayMs = Math.max(baseDelayMs, ctx.retryPolicy?.maxDelayMs ?? 4_000);
      chat.messages.push(...chat.pending.splice(0));
      receivedGuidance += stepGuidance.length;
      messages.push(...stepGuidance);
      progress.steps = step;

      const calls: ToolCall[] = [];
      let text = "";
      let reasoning = "";
      let raw: unknown;
      let finishReason: string | undefined;
      let retriesUsed = 0;
      let retriedFirstToken = false;
      let activeReserved = reserved;
      let assistant!: StoredMessage;
      const trace = ctx.trace;
      let observedId: string | undefined;

      for (;;) {
        const t0 = Date.now();
        assistant = { id: randomUUID(), role: "assistant", content: "", createdAt: t0 };
        chat.messages.push(assistant);
        checkpoint();
        const reqOpts = ctx.provider.requestOptions?.({ messages: prepared.messages, tools, signal });
        const providerLimit = reqOpts?.maxOutputTokens;
        const room = Math.min(activeReserved.output, window - prepared.tokens);
        const request = {
          messages: prepared.messages, tools, signal,
          ...(!limits.unlimitedTokens || room < 4096 || (providerLimit !== undefined && providerLimit > room) ? { maxOutputTokens: room } : {}),
        };
        const observed = trace?.recorder.request(ctx.provider, request, {
          phase: "research", subagentKind: traceKind, step: trace.step, childStep: step, parentId: parentCallId, taskId: id,
          referenceIndex,
          agent: { stepBudget: limits.steps, contextWindow: window },
        });
        observedId = observed?.id;
        // 每个子线程按自身实际使用的 provider 判定思考形态（raw vs summary），不套用主对话结论。
        const safeCheckpoint = () => {
          try { checkpoint(); } catch { /* 收尾或停止时会统一保存 */ }
        };
        const summarizer = createReasoningSummarizer({
          enabled: ctx.reasoningSummary?.enabled !== false,
          provider: ctx.reasoningSummary?.provider,
          formatHint: reqOpts?.reasoningFormat,
          cacheKey: ctx.provider.connectionId && reqOpts?.model ? `${ctx.provider.connectionId}:${reqOpts.model}` : ctx.provider.id,
          signal,
          onRawStart: () => {
            assistant.reasoningFormat = "raw";
            safeCheckpoint();
          },
          onSummary: ({ delta, replace, format }) => {
            assistant.reasoningFormat = format;
            assistant.reasoningSummary = replace ? delta : (assistant.reasoningSummary ?? "") + delta;
            safeCheckpoint();
          },
          onPassthrough: (_delta, format) => {
            assistant.reasoningFormat = format;
          },
          onUsage: (u) => {
            logUsage(ctx.userId, ctx.sessionId, "reasoning_summary", u, Date.now());
          },
        });
        let finalizePromise: Promise<void> | null = null;
        const targetAssistant = assistant;
        const triggerFinalizeThinking = () => {
          if (finalizePromise) return;
          const reqId = observedId;
          finalizePromise = summarizer.finish().then((res) => {
            targetAssistant.reasoningFormat = res.format;
            targetAssistant.reasoningSummarySource = res.source;
            if (res.summary !== undefined) targetAssistant.reasoningSummary = res.summary;
            if (reqId) {
              trace?.recorder.recordReasoningSummary?.(reqId, {
                summary: res.summary,
                format: res.format,
                source: res.source,
              });
            }
            if (chat.save) safeCheckpoint();
          }).catch(() => {});
          pendingSummaries.push(finalizePromise);
        };
        calls.length = 0;
        text = "";
        reasoning = "";
        raw = undefined;
        let usage: Usage | undefined;
        finishReason = undefined;
        let readComplete = false;
        let streamError: unknown;
        let argumentDraft = "";
        let retrying = false;
        let retryWaitMs = 0;
        const earlierSummary = summary;
        const textRepetition = new StreamRepetition();
        const reasoningRepetition = new StreamRepetition();
        const argumentRepetitions = new Map<number, StreamRepetition>();
        const stopTextLoop = (count: number) => {
          summary = beforeRepeatedTail(text, count) || earlierSummary;
          watchdog.stopLoop("repeated-output", "正文持续重复同一段内容，已停止子任务");
        };
        const stream = (observed?.stream ?? requireModelEnd(ctx.provider.stream(request), signal))[Symbol.asyncIterator]();
        try {
          while (true) {
            const next = await abortable(stream.next(), signal);
            if (next.done) {
              readComplete = true;
              const repeated = textRepetition.repeatedTail();
              if (repeated) stopTextLoop(repeated);
              else if (reasoningRepetition.repeatedTail()) watchdog.stopLoop("repeated-output", "模型推理持续重复，已停止子任务");
              else if ([...argumentRepetitions.values()].some((item) => item.repeatedTail())) {
                watchdog.stopLoop("repeated-output", "模型持续重复工具参数，已停止子任务");
              }
              break;
            }
            const chunk = next.value;
            if (chunk.type === "text") {
              if (reasoning && !finalizePromise) triggerFinalizeThinking();
              text += chunk.delta;
              const repeated = textRepetition.append(chunk.delta);
              if (repeated) { stopTextLoop(repeated); break; }
              if (chunk.delta.trim()) {
                summary = text;
                assistant.content = text;
                advance("text");
              }
            } else if (chunk.type === "reasoning") {
              reasoning += chunk.delta;
              assistant.reasoning = reasoning;
              summarizer.push(chunk.delta, chunk.format);
              if (reasoningRepetition.append(chunk.delta)) {
                watchdog.stopLoop("repeated-output", "模型推理持续重复，已停止子任务");
                break;
              }
              if (chunk.delta.trim()) advance("reasoning");
            } else if (chunk.type === "tool_call_delta") {
              if (reasoning && !finalizePromise) triggerFinalizeThinking();
              if (argumentDraft.length < maxCallArgsChars) argumentDraft += chunk.delta.slice(0, maxCallArgsChars - argumentDraft.length);
              if (chunk.delta.trim()) {
                let detector = argumentRepetitions.get(chunk.index);
                if (!detector) {
                  if (argumentRepetitions.size >= 64) { finishReason = "length"; break; }
                  argumentRepetitions.set(chunk.index, detector = new StreamRepetition());
                }
                if (detector.append(chunk.delta)) {
                  watchdog.stopLoop("repeated-output", "模型持续重复工具参数，已停止子任务");
                  break;
                }
                advance("tool-call");
              }
            } else if (chunk.type === "tool_call") {
              if (reasoning && !finalizePromise) triggerFinalizeThinking();
              if (chunk.call.arguments.length > maxCallArgsChars) { finishReason = "length"; break; }
              calls.push({ ...chunk.call, arguments: normalizeArgs(chunk.call.arguments) });
              advance("tool-call");
            } else if (chunk.type === "raw") raw = chunk.raw;
            else if (chunk.type === "done") { usage = chunk.usage; finishReason = chunk.finishReason; }
            if (calls.length > 64) { finishReason = "length"; break; }
          }
        } catch (error) {
          streamError = error;
          const firstTimeout = error instanceof Error && error.name === "FirstTokenTimeoutError";
          if ((!firstTimeout || !retriedFirstToken) && !signal.aborted && !calls.length && retriesUsed < maxRetries && isRetryableModelError(error) && !budget.exhausted()) {
            const baseWait = Math.min(maxDelayMs, baseDelayMs * 2 ** retriesUsed);
            const waitMs = baseWait + Math.floor(baseWait * 0.1 * Math.random());
            const deadline = activeLease ? inspectWorkflowTask(ctx, id)?.task.deadline : undefined;
            if (deadline === undefined || Date.now() + waitMs < deadline - 50) {
              retryWaitMs = waitMs;
              retriedFirstToken ||= firstTimeout;
              retrying = true;
            }
          }
          if (!retrying) throw error;
        } finally {
          if (!readComplete && stream.return) await waitForCleanup(stream.return(undefined).catch(() => {}), signal);
          if (retrying) {
            summarizer.abort();
            if (chat.messages.at(-1) === assistant) chat.messages.pop();
            const outText = text + reasoning + argumentDraft;
            const measured = usage ?? (outText ? { ...estimateUsage("", outText), inputTokens: prepared.tokens } : undefined);
            activeReserved.settle(measured ?? { inputTokens: 0, outputTokens: 0 });
            if (measured) {
              progress.inputTokens += measured.inputTokens;
              progress.outputTokens += measured.outputTokens;
              progress.estimated ||= measured.estimated === true;
              logUsage(ctx.userId, ctx.sessionId, "chat", measured, t0);
            }
            checkpoint();
          } else {
            triggerFinalizeThinking();
            const estimated = estimateUsage("", text + reasoning + calls.map((call) => call.arguments).join(""));
            const measured = usage ?? { ...estimated, inputTokens: prepared.tokens };
            assistant.durationMs = Date.now() - t0;
            assistant.usage = measured;
            activeReserved.settle(measured);
            progress.inputTokens += measured.inputTokens;
            progress.outputTokens += measured.outputTokens;
            progress.estimated ||= measured.estimated === true;
            logUsage(ctx.userId, ctx.sessionId, "chat", measured, t0);
            checkpoint();
          }
        }
        if (!retrying) break;
        signal.throwIfAborted();
        if (workflowExpired()) throw streamError;
        if (activeLease && !beginRetryBackoff(ctx, id, activeLease, retryWaitMs)) throw streamError;
        retriesUsed++;
        const resumeWatchdog = watchdog.pause();
        try {
          await abortable(new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, retryWaitMs);
            timer.unref?.();
          }), signal);
        } finally {
          resumeWatchdog();
        }
        signal.throwIfAborted();
        if (workflowExpired()) throw streamError;
        if (activeLease) {
          const nextLease = resumeAfterBackoff(ctx, id);
          if (!nextLease) throw streamError;
          activeLease = nextLease;
        }
        const nextReserved = budget.reserve(prepared.tokens, Math.min(activeReserved.output, window - prepared.tokens));
        if (!nextReserved) throw streamError;
        activeReserved = nextReserved;
      }

      signal.throwIfAborted();
      if (finishReason === "length" && !last && tools?.length && truncations++ < 2 && step + 1 < limits.steps && !budget.exhausted()) {
        messages.push({ role: "user", content: "上次响应被截断，未执行工具。请分小步调用必要工具继续推进。" });
        continue;
      }
      if (finishReason === "length" || finishReason === "refusal" || budget.exhausted()) {
        blocker = finishReason === "length" ? { code: "truncated", detail: "模型输出被截断" }
          : finishReason === "refusal" ? { code: "model", detail: "模型未完成回答" }
          : { code: "budget", detail: "子任务 token 预算已用完" };
        return hasPartialResult() ? "partial" : "blocked";
      }

      if (!calls.length || last) {
        if (calls.length) {
          blocker = { code: "budget", detail: "工具额度已用完，模型未能及时收尾" };
          return hasPartialResult() ? "partial" : "blocked";
        }
        if (!text.trim()) {
          blocker = { code: "model", detail: "模型返回了空内容" };
          return hasPartialResult() ? "partial" : "failed";
        }
        summary = text;
        assistant.content = cleanSubagentSummary(text);
        candidate = text;
        if (receivedGuidance) {
          latestReply = assistant.content;
          answeredGuidance = receivedGuidance;
        }
        checkpoint();
        if (chat.pending.length && step < limits.steps) {
          messages.push({ role: "assistant", content: text, ...(reasoning ? { reasoning } : {}), raw });
          continue;
        }
        // 仅在最近一次命令/脚本明确失败且仍有预算时提醒修复，不误伤纯静态文件/文档/分析任务。
        if (executionFailed && hasRunner && !last && step < limits.steps && progress.toolCalls < limits.toolCalls &&
            budget.inputRoom >= 1_536 && fixReminded < 2) {
          fixReminded++;
          messages.push(
            { role: "assistant", content: text, ...(reasoning ? { reasoning } : {}), raw },
            { role: "user", content: "最近一次命令或脚本执行未通过。请根据报错继续修复并复测；若确因外部环境阻塞无法修复，请直接说明原因。" },
          );
          continue;
        }
        // 结束前补收尚未等待的二级异步子任务，防止 TaskScheduler.launch finally 中 childParent.close() 提前强杀。
        await drainPendingDelegations();
        return "completed";
      }

      if (new Set(calls.map((call) => call.id)).size !== calls.length) {
        blocker = { code: "model", detail: "同一步返回了重复的工具调用 ID" };
        return hasPartialResult() ? "partial" : "failed";
      }

      // 回传给模型时必须保留完整原始 reasoning（DeepSeek 思考模式 + 工具调用缺失会报 400）。
      messages.push({ role: "assistant", content: text, ...(reasoning ? { reasoning } : {}), toolCalls: calls, raw });
      assistant.content = text;
      assistant.toolCalls = calls;
      checkpoint();

      const remaining = limits.toolCalls - progress.toolCalls;
      let hasNewResult = false;
      const runCall = async (call: ToolCall, index: number) => {
        const createdAt = Date.now();
        const toolMessage = { role: "tool" as const, toolCallId: call.id, createdAt };
        const remember = (response: ChatMessage & Pick<StoredMessage, "createdAt" | "durationMs" | "status" | "isError" | "errorKind">, newResult = false) => {
          chat.messages.push({ ...response, id: randomUUID() });
          if (newResult) advance("tool-result");
          checkpoint();
          return response;
        };
        if (index >= remaining) {
          return remember({ ...toolMessage, status: "skipped", content: "本子任务的工具调用额度已用完，此调用没有执行。" });
        }
        signal.throwIfAborted();
        progress.toolCalls++;
        output(`正在执行 ${call.name}（第 ${step} 步）`);
        let traceId: string | undefined;
        const parsed = parseToolArgs(call.arguments);
        if (call.name === READ_EVIDENCE_SPEC.name) {
          try {
            if (!tools?.includes(READ_EVIDENCE_SPEC)) throw new Error("本步未开放证据回读");
            if (!parsed.ok) throw new Error(parsed.error);
            hasNewResult = true;
            return remember({ ...toolMessage, status: "ok", content: readEvidence(parsed.args, excerpts, window) }, true);
          } catch (error) {
            return remember({ ...toolMessage, status: "denied", isError: true, content: (error as Error).message }, true);
          }
        }
        let signature = parsed.ok ? lookupSignature(call.name, parsed.args) : JSON.stringify([call.name, call.arguments]);
        const toolOutput = new StreamRepetition();
        const delegates = call.name === "delegate_tasks" || call.name === "manage_agents";
        const runsCode = call.name === "run_command" || call.name === "run_python";
        const executeTool = () => {
          if (delegates) {
            if (!scope.find(call.name) || !ctx.runDelegation) {
              return Promise.resolve<TraceToolResult>({
                content: "当前工作线程未开放二级委派能力", isError: true, status: "denied", errorKind: "blocked",
              });
            }
            return ctx.runDelegation(call, signal, `${id}:${assistant.id}:${call.id}`);
          }
          return executeScopedTool(call, ctx, scope, signal, {
            taskId: id,
            confirm: (req) => confirm(call, req),
            onLookup: (normalized) => { signature = normalized; },
            checkpointFileWrite: (filePath, beforeHash, expectedHash) => {
              fileWrites.set(filePath, { path: filePath, beforeHash, expectedHash });
              checkpoint();
            },
            fileCommitted: (filePath) => {
              writtenPaths.add(filePath);
              checkpoint();
            },
            onArtifact: (artifact) => {
              artifactIds.add(artifact.id);
              if (artifact.file) writtenPaths.add(artifact.file);
              checkpoint();
            },
            onOutput: (delta) => {
              if (signal.aborted) return;
              if (toolOutput.append(delta)) watchdog.stopLoop("repeated-output", "工具持续重复同一段输出，已停止子任务");
              else if (delta.trim()) advance("tool-output");
            },
          });
        };
        const resume = runsCode || delegates ? watchdog.pause() : undefined;
        let result: TraceToolResult;
        let release: (() => void) | undefined;
        try {
          if (runsCode) release = await ctx.acquireCommand?.();
          signal.throwIfAborted();
          result = trace && observedId
            ? await trace.recorder.tool(call, { step: trace.step, childStep: step, parentId: observedId, taskId: id }, signal, executeTool, (value) => { traceId = value; })
            : await executeTool();
        } finally { release?.(); resume?.(); }

        if (delegates && !result.isError) collectNestedOutputs(result.content, writtenPaths, artifactIds);
        if (WRITE_TOOLS.has(call.name) && !result.isError) {
          const target = resultSource(call, result.content);
          if (target && target !== call.name) writtenPaths.add(target);
        }
        if (runsCode) {
          const execution = codeOutcome(result.content);
          executionFailed = Boolean(result.isError || !execution || execution.exitCode !== 0 || execution.timedOut);
          if (execution) {
            verification.push({
              command: call.name === "run_command" && parsed.ok ? String(parsed.args.command).slice(0, 240) : "run_python",
              ...execution,
            });
          }
          if (!result.isError) {
            try {
              const published = (JSON.parse(result.content) as { outputs?: unknown })?.outputs;
              if (Array.isArray(published)) {
                for (const file of published) {
                  if (typeof file === "string" && file.startsWith("output/")) writtenPaths.add(file);
                }
              }
            } catch { /* 非 JSON 输出忽略 */ }
          }
        }
        signal.throwIfAborted();
        const details = { ...toolMessage, status: result.status, isError: result.isError, errorKind: result.errorKind, durationMs: Date.now() - createdAt };
        const evidenceId = `E${stepOffset + step}.${index + 1}`;
        const document = !result.isError && call.name === "read_document" ? documentExcerpt(result.content, parsed.ok ? parsed.args.offset : undefined) : undefined;
        // 文件工具已按当前窗口生成完整 JSON，固定截取会让页尾的续读游标丢失。
        const content = document?.text ?? (call.name === "read_file" && !result.isError
          ? result.content : result.content.slice(0, MAX_TOOL_RECEIPT_CHARS));
        const resultKey = createHash("sha256")
          .update(JSON.stringify([signature, result.status, result.isError, writtenPaths.size]))
          .update(result.content.trim()).digest("hex");
        const previous = toolRepetition.previous(resultKey);
        if (previous !== undefined) {
          output(`重复结果 · ${call.name}`);
          return remember({
            ...details,
            content: previous ? `[${previous}] 与此前查询结果相同，沿用此结果。` : "同一调用返回了相同的错误，请换一种方式继续。",
          });
        }
        hasNewResult = true;
        toolRepetition.record(resultKey, result.isError ? "" : evidenceId);
        if (!result.isError) {
          evidence.push({ id: evidenceId, kind: "tool", source: resultSource(call, result.content), tool: call.name, childStep: step, callId: call.id, traceId });
          excerpts.set(evidenceId, content);
        }
        const response = remember({ ...details, content: result.isError ? content : `[${evidenceId}]\n${content}${document?.next ?? ""}` }, true);
        output(`${result.isError ? "✗" : "✓"} ${call.name}`);
        return response;
      };

      const hasSerial = calls.some(({ name }) => WRITE_TOOLS.has(name) || name === "run_python" || name === "run_command" || name === "create_artifact" || name === "deploy_app" || name === "delegate_tasks" || name === "manage_agents" || name === "write_stdin" || name === "stop_terminal");
      const work = hasSerial
        ? (async () => {
          const results: PromiseSettledResult<Awaited<ReturnType<typeof runCall>>>[] = [];
          for (const [index, call] of calls.entries()) {
            if (signal.aborted) break;
            results.push(...await Promise.allSettled([runCall(call, index)]));
            if (results.at(-1)?.status === "rejected") break;
          }
          return results;
        })()
        : Promise.allSettled(calls.map(runCall));
      const responses = await waitForCleanup(work, signal);
      signal.throwIfAborted();
      for (const response of responses ?? []) {
        if (response.status === "rejected") throw response.reason;
        const { role, toolCallId, content } = response.value;
        messages.push({ role, toolCallId, content });
      }
      failedSteps = responses?.some((r) => r.status === "fulfilled" && r.value.status === "ok") ? 0 : failedSteps + 1;
      if (failedSteps >= 12 || toolRepetition.endStep(hasNewResult)) {
        watchdog.stopLoop("tool-loop", failedSteps >= 12 ? "连续 12 轮工具均未成功" : "连续 6 轮工具只得到重复结果");
        signal.throwIfAborted();
      }
    }
    return hasPartialResult() ? "partial" : "failed";
  }
}
