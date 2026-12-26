import { createHash, randomUUID } from "node:crypto";
import type { ChatMessage, ToolCall, Usage } from "../../../llm/src/types";
import { ModelStreamInterrupted, requireModelEnd } from "../../../llm/src/stream";
import { logUsage } from "../../../application/usage/src/usage";
import type { SubagentTraceKind, TraceToolResult } from "../../../conversation-trace/src/types";
import { normalizeArgs, parseToolArgs } from "../../../agent-loop/src/args";
import { estimateRequest, estimateUsage } from "../../../context-engine/src/context";
import type { StoredMessage } from "../../../protocol/src/lib/shared";
import { DEFAULT_MODEL_CONTEXT_WINDOW } from "../../../protocol/src/lib/settings";
import type { ApprovalRequest } from "../../../tool-runtime/src/types";
import { requestOperationApproval, type ApprovalNotice } from "../../../permissions/src/approvals";
import { FILE_TOOLS, type CapabilityScope } from "../../subagent-guardrails/src/capability-scope";
import { compactChildHistory, reviewCandidate } from "./child-maintenance";
import { buildInitialMessages } from "./child-prompt";
import { boundedContext, EXCERPT_CHARS, READ_EVIDENCE_SPEC, readEvidence, type selectContext } from "../../subagent-guardrails/src/context-boundary";
import { beforeRepeatedTail, StreamRepetition, ToolRepetition } from "../../subagent-guardrails/src/loop-guard";
import { beginRetryBackoff, beginVerification, inspectWorkflowTask, park, replaceStage, resumeAfterBackoff, type Lease } from "../../subagent-recovery/src/workflow-store";
import { checkpointTask, getInterruptedWrites, isFileRevision, settleTask } from "../../subagent-recovery/src/ownership-claim";
import type { FileWriteVerification, TaskFileWrite, TaskRecord } from "../../subagent-recovery/src/ownership-claim";
import { emptyProgress, stopReason, waitForCleanup, type Blocker, type ProgressKind, type TaskWatchdog, type TerminalTaskStatus } from "../../subagent-contract/src/progress-blockers";
import { assessResult, readReviewConcern, readSubagentReply, savedToolExcerpts, type TaskResult, type TaskVerification } from "../../subagent-contract/src/result-contract";
import { TokenBudget, WRITE_TOOLS } from "../../subagent-contract/src/role-budget";
import { abortable, MAX_TOOL_RECEIPT_CHARS, type ChildChat, type ChildToolMessage, type DelegatedLookupClaimer, type PendingApprovalStore, type ResearchContext } from "../../subagent-recovery/src/runtime-types";
import { codeOutcome, documentExcerpt, executeScopedTool, lookupSignature, resultSource, scopedToolSpecs } from "./scoped-tool-executor";
import { normalizeFactKey, SIGNAL_SPEC } from "../../subagent-contract/src/task-contract";

export interface RunSubagentTaskInput {
  record: TaskRecord;
  lease?: Lease;
  ctx: ResearchContext;
  scope: CapabilityScope;
  inherited: ReturnType<typeof selectContext>;
  rolePrompt: string;
  signal: AbortSignal;
  watchdog: TaskWatchdog;
  lookups?: DelegatedLookupClaimer;
  chat: ChildChat;
  pendingApprovals: PendingApprovalStore;
  prior?: TaskRecord;
  followup?: boolean;
  verifiedWrites?: readonly FileWriteVerification[];
  /** 阶段输入被替换时沿用已扣减的预算和统计，禁止通过重算重置资源。 */
  recompute?: { progress: TaskRecord["progress"]; budget: TokenBudget };
}

const STREAM_CHECKPOINT_INTERVAL_MS = 2_500;
const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);
const RETRYABLE_ERROR_CODES = new Set(["ECONNRESET", "ETIMEDOUT", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_BODY_TIMEOUT"]);

/** 仅对明确的瞬时传输/限流故障退避重试；参数错误、鉴权失败或普通业务异常直接上报。 */
function isRetryableModelError(error: unknown): boolean {
  if (error instanceof ModelStreamInterrupted || (error instanceof Error && error.name === "FirstTokenTimeoutError")) return true;
  if (!error || typeof error !== "object") return false;
  const record = error as { status?: unknown; statusCode?: unknown; code?: unknown; cause?: { code?: unknown } };
  const status = typeof record.status === "number" ? record.status : record.statusCode;
  if (typeof status === "number" && RETRYABLE_HTTP_STATUSES.has(status)) return true;
  const code = record.code ?? record.cause?.code;
  return typeof code === "string" && RETRYABLE_ERROR_CODES.has(code);
}

/**
 * 单个子任务的完整执行引擎：
 * 1. 恢复历史证据、已验收事实与跨代磁盘写指纹基线；
 * 2. 运行受限步骤循环（流式防复读、动态上下文压缩、受限工具并发/串行派发、执行分支验证纠偏与收尾复核）；
 * 3. 在统一终态门禁下结算并落库，确保中断或异常时也保留已核验进展与明确阻塞原因。
 */
export async function runSubagentTask(input: RunSubagentTaskInput): Promise<TaskRecord> {
  const {
    record, ctx, scope, inherited, rolePrompt, signal, watchdog, lookups, chat,
    pendingApprovals, prior, followup = false, verifiedWrites,
  } = input;
  const { contract, limits, id, parentCallId } = record;
  const traceKind: SubagentTraceKind = scope.revisionPath ? "revision" : followup ? "followup" : record.role;
  const window = ctx.contextWindow ?? DEFAULT_MODEL_CONTEXT_WINDOW;
  const criteria = contract.acceptance ?? [];
  const facts = contract.factKeys ?? [];
  const evidence = [...inherited.evidence];
  const excerpts = new Map(inherited.excerpts);
  // 历史已校验的事实按原证据 ID 继续引用。当前尝试重新核验权限，并独立结算预算。
  const confirmed = prior?.result?.facts ?? [];
  const previousToolText = savedToolExcerpts(prior?.messages);
  const retainedIds = new Set(confirmed.flatMap(({ evidenceIds }) => evidenceIds).filter((key) => !excerpts.has(key)));
  const cachedEvidence: { id: string; excerpt: string }[] = [];
  for (const proof of prior?.evidence ?? []) {
    if (!proof.tool || !scope.find(proof.tool)) continue;
    try {
      if (FILE_TOOLS.has(proof.tool)) scope.readPath(proof.source);
      if (proof.tool === "web_fetch") scope.checkUrl(new URL(proof.source));
    } catch { continue; }
    const knownQuote = retainedIds.has(proof.id)
      ? confirmed.filter(({ evidenceIds }) => evidenceIds.includes(proof.id)).map(({ quote }) => quote).join("\n") : "";
    const excerpt = previousToolText.get(proof.id) || knownQuote;
    if (!excerpt) continue;
    evidence.push(proof);
    excerpts.set(proof.id, excerpt);
    if (!knownQuote && cachedEvidence.length < 6) cachedEvidence.push({ id: proof.id, excerpt: excerpt.slice(0, 300) });
  }
  const evidenceIds = [...previousToolText.keys(), ...evidence.map(({ id }) => id)];
  const stepOffset = Math.max(0, ...evidenceIds.map((item) => Number(/^E(\d+)\./.exec(item)?.[1] ?? 0)));
  const stillReadable = (evidenceId: string) => excerpts.has(evidenceId) &&
    (!evidenceId.startsWith("D") || inherited.evidence.find((proof) => proof.id === evidenceId)?.source === prior?.evidence.find((proof) => proof.id === evidenceId)?.source);
  const reusableFacts = confirmed.flatMap((fact) => {
    const validIds = fact.evidenceIds.filter(stillReadable);
    return validIds.length ? [{ ...fact, evidenceIds: validIds }] : [];
  });
  const carried = !followup && prior?.result ? {
    facts: reusableFacts,
    acceptance: prior.result.acceptance.map((check) => ({ ...check, evidenceIds: check.evidenceIds.filter(stillReadable) })),
  } : undefined;
  const assess = (text: string) => assessResult(text, criteria, evidence, facts, excerpts, carried);
  const priorMessageCount = chat.messages.length - (followup ? 1 : 0);
  const historyLength = chat.messages.length;
  const progress = input.recompute?.progress ?? emptyProgress();
  const budget = input.recompute?.budget ?? new TokenBudget(limits.tokens, limits.unlimitedTokens);
  const toolRepetition = new ToolRepetition();
  const allowedTools = [...scopedToolSpecs(scope.specs, facts)];
  const feedback = record.assignment?.feedback;
  // 配对协议只有框架能产生状态事件，不同时开放手动收发，避免双方重复等待。
  if (ctx.collaboration && !feedback) allowedTools.push(SIGNAL_SPEC);
  let passedVersion = -1;
  let pendingFix = false;
  const output = (text: string) => ctx.onOutput?.(text + "\n");
  // 只登记真正的等待边界。令牌绑定本次尝试，唤醒不会创建第二个执行者。
  // 同一轮多个只读协作调用可同时等待，最后一个回调才结束本次等待。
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
        // 优先使用父轮审批通道通过 onPending 回调传入的真实 ApprovalNotice（含真实 UUID approvalId），
        // 使前端子线程内点击“允许/拒绝”可直接命中 answerApproval；未传 onPending 的调用方仍保留兜底占位。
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
      if (!ctx.commandApproval) return false;
      return await requestOperationApproval({
        ...ctx, tool: `child:${call.name}`, approvalPolicy, mode: ctx.commandApproval, request, signal,
        opened: (notice) => pendingApprovals.set(id, notice),
        closed: () => pendingApprovals.delete(id),
      });
    } finally { resume(); }
  };
  let lastCheckpoint = 0;
  let receivedGuidance = 0;
  let answeredGuidance = 0;
  let candidate: string | undefined;
  const fileWrites = new Map<string, TaskFileWrite>();
  if (!followup && prior && !isFileRevision(prior)) {
    const verifiedByPath = new Map((verifiedWrites ?? []).map((item) => [item.path, item.status]));
    for (const previous of getInterruptedWrites(ctx, prior.id)) {
      const verifiedStatus = verifiedByPath.get(previous.path);
      // 跨代继承写入哈希基线：若本次恢复未重写该文件就再次中断，下轮恢复仍能检测期间是否被外部修改磁盘。
      if (verifiedStatus === "matches-expected") {
        fileWrites.set(previous.path, { path: previous.path, beforeHash: previous.expectedHash, expectedHash: previous.expectedHash });
      } else if (verifiedStatus === "matches-before" || !verifiedByPath.size) {
        fileWrites.set(previous.path, previous);
      }
    }
  }
  const writtenPaths = new Set<string>(verifiedWrites?.filter(({ status }) => status === "matches-expected").map(({ path }) => path) ?? []);
  const verification: TaskVerification[] = [];
  let changes = 0;
  let lastCheckedChange = 0;
  let executionFailed = false;
  const isImplementation = record.role === "implementation" && !followup && !scope.revisionPath;
  const hasRunner = Boolean(scope.find("run_command") || scope.find("run_python"));
  // 磁盘哈希只能证明文件已落盘。写前检查点与写后回执之间也可能崩溃，此时不能沿用旧的验证结论。
  const previousCheck = prior?.result?.verification?.at(-1);
  const hadRunner = prior?.assignment?.tools?.some((name) => name === "run_command" || name === "run_python");
  const uncertainWrite = writtenPaths.size > 0 && (hasRunner || hadRunner) &&
    (prior?.verificationPending === undefined || prior.interruptedFrom === "running");
  const inheritedPending = isImplementation && (prior?.verificationPending || uncertainWrite ||
    (!!previousCheck && (previousCheck.exitCode !== 0 || previousCheck.timedOut)));
  const needsFirstCheck = () => verification.length === 0 && (inheritedPending || changes > 0 && hasRunner);
  const needsVerification = () => executionFailed || (lastCheckedChange < changes && verification.length > 0) || needsFirstCheck();
  const writes = () => ({ fileWrite: scope.revisionPath ? fileWrites.get(scope.revisionPath) : undefined,
    fileWrites: fileWrites.size ? [...fileWrites.values()] : undefined, writtenPaths: writtenPaths.size ? [...writtenPaths] : undefined,
    verificationPending: isImplementation ? needsVerification() : undefined,
    verification: verification.length ? verification.slice(-8) : undefined });
  // 长消息只在内存中保留原文。检查点保存预览和通过原文校验的引文，避免每次进展都重写整份资料。
  const hasLongReference = [...inherited.excerpts.values()].some((text) => text.length > EXCERPT_CHARS);
  const snapshotReferences = (verified: TaskResult["facts"]) => [...inherited.excerpts].map(([key, source]): [string, string] => {
    if (source.length <= EXCERPT_CHARS) return [key, source];
    const preview = source.slice(0, EXCERPT_CHARS);
    const quotes = verified.filter((fact) => fact.evidenceIds.includes(key) && !preview.includes(fact.quote));
    return [key, [preview, ...quotes.map((fact) => fact.quote)].join("\n")];
  });
  let references = snapshotReferences(carried ? assess("").facts : []);
  const checkpoint = () => {
    // 已交给模型但尚未得到回复的用户补充，在创建新尝试时重新领取。
    const unansweredMessages = chat.messages.slice(historyLength).filter(({ role }) => role === "user").slice(answeredGuidance);
    if (!checkpointTask(ctx, id, { progress, evidence, messages: chat.messages, pendingMessages: chat.pending,
      unansweredMessages, candidate: ctx.validateStage ? undefined : candidate, references, carried, ...writes() }, activeLease)) {
      throw new Error("子任务所属会话已关闭");
    }
    lastCheckpoint = Date.now();
  };
  chat.save = checkpoint;
  const advance = (kind: ProgressKind, skipCheckpoint = false) => {
    if (signal.aborted) return;
    watchdog.progress();
    const now = Date.now();
    const first = !progress.lastProgressAt || (kind === "text" && !progress.lastOutputAt);
    progress.lastProgressAt = now;
    progress.lastProgressKind = kind;
    if (kind === "text") progress.lastOutputAt = now;
    // 首次进展即时可查，后续流片段按 2.5s 节流合并；调用方若紧接写入完整快照则跳过重复落盘。
    if (!skipCheckpoint && (first || now - lastCheckpoint >= STREAM_CHECKPOINT_INTERVAL_MS)) checkpoint();
  };
  // 版本握手单独验收。失败后可并行补测试，下一次运行命令前必须等到修复版本。
  class FeedbackStopped extends Error {}
  const sync = async (action: "ready" | "failed" | "next") => {
    const resume = suspend("message");
    try {
      const event = await ctx.collaboration?.sync?.(action, signal);
      if (!event || event === "STOP") throw new FeedbackStopped("联调分支已退出或修复达到上限");
      output("联调事件 " + event);
      return event;
    } finally { resume(); }
  };
  const { messages, referenceIndex, prefixCount } = buildInitialMessages({
    record, rolePrompt: ctx.collaboration && !feedback ? rolePrompt + "\n可用 agent_signal 与 parent 联系，按需 receive 领取协作消息。分支和频道 " +
      JSON.stringify([record.assignment?.key, record.assignment?.channel]) : rolePrompt,
    criteria, facts, scope, inherited, followup, prior, verificationPending: inheritedPending,
    chatMessages: chat.messages, priorMessageCount, reusableFacts, cachedEvidence, previousToolText, excerpts, verifiedWrites,
  });
  if (feedback) messages.push({ role: "user", content: feedback.side === "test"
    ? "框架自动等待代码并传递测试结果。请创建测试，直接执行测试命令保留真实退出码。失败时可以补充测试，框架会在复测前等待修复。不要手动收发消息。"
    : "框架自动在文件写完后通知测试分支并等待结果。不要手动收发消息。收到失败后检查代码和授权范围内的测试，修改原文件，再自行验证。" });
  const maintenanceEnv = { record, ctx, window, budget, progress, signal, watchdog, excerpts, checkpoint };

  let summary = "";
  let status: TerminalTaskStatus = "failed";
  let blocker: Blocker | undefined;
  let anyToolFailed = false;
  let firstCandidate: string | undefined;
  let reviewed = false;
  let reviewAccepted = false;
  let usedRepairTools = false;
  let latestReply = "";

  // 写入检查点记录意图；只有本轮已落盘或从上轮核验过的文件才算已有交付。
  const hasPartialResult = () => Boolean(evidence.length || summary || writtenPaths.size);
  const workflowExpired = () => {
    const deadline = activeLease ? inspectWorkflowTask(ctx, id)?.task.deadline : undefined;
    return deadline !== undefined && Date.now() >= deadline;
  };
  try {
    if (feedback?.side === "test") await sync("next");
    status = await runSteps();
  } catch (error) {
    if (signal.aborted) ({ status, blocker } = stopReason(signal, hasPartialResult()));
    else if (workflowExpired()) {
      status = "timed-out";
      blocker = { code: "timeout", detail: "子任务达到截止时间" };
    } else if (error instanceof FeedbackStopped) {
      status = hasPartialResult() ? "partial" : "blocked";
      blocker = { code: "dependency", detail: error.message };
    } else if (error instanceof Error && error.name === "FirstTokenTimeoutError") {
      status = "timed-out";
      blocker = { code: "timeout", detail: error.message };
    } else {
      status = hasPartialResult() ? "partial" : "failed";
      blocker = { code: "model", detail: "子任务执行中断，请查看对应轨迹或重试" };
    }
  }

  let assessed = assessResult("", criteria, [], facts);
  let recomputeTarget: { lease?: Lease; inherited: ReturnType<typeof selectContext>; verifyFile?: (signal: AbortSignal) => Promise<boolean> } | undefined;
  try {
    if (status === "completed" && !signal.aborted) {
      if (workflowExpired()) {
        status = "timed-out";
        blocker = { code: "timeout", detail: "子任务达到截止时间" };
      } else beginVerification(ctx, id, activeLease);
    }
    assessed = assess(summary);
    if (firstCandidate !== undefined) {
      const original = assess(firstCandidate);
      // 只有补到新事实才合并省略项。否则空白或无效回答可能靠继承全部旧值消掉原有缺口。
      // 补证前后必须都只漏报无关项，且没有改口。否则保留原有阻塞语义。
      const consistentOmission = original.omittedFactKeys && assessed.omittedFactKeys &&
        original.facts.every((old) => assessed.facts.some((next) => old.key === next.key && old.value === next.value));
      const addsFact = assessed.facts.some(({ key }) => !original.facts.some((fact) => fact.key === key));
      if (status === "completed" && !reviewed && addsFact) {
        assessed = assessResult(summary, criteria, evidence, facts, excerpts, original);
      } else if (status !== "completed" || original.facts.some(({ key }) => !assessed.facts.some((fact) => fact.key === key)) ||
        original.acceptance.some(({ met }, index) => met && !assessed.acceptance[index].met)) {
        assessed = original;
        if (status === "completed") {
          status = "partial";
          blocker = { code: "acceptance", detail: "补证结果未保留原有的已验收内容" };
        }
      }
      if (!consistentOmission) delete assessed.omittedFactKeys;
    }
    if (status === "completed" && (assessed.acceptance.some((check) => !check.met) || assessed.unresolved.length)) {
      status = "partial";
      blocker = { code: "acceptance", detail: "仍有验收项缺少可核对的证据，或模型报告了未完成项" };
    } else if (status === "completed" && !criteria.length && anyToolFailed) {
      status = "partial";
      blocker = { code: "tool", detail: "至少一次工具执行失败，调研结果可能不完整" };
    }
    if (status === "completed" && (feedback || record.role === "research" && !followup) &&
        (scope.writablePaths.some(path => !writtenPaths.has(path)) ||
          (feedback?.side === "code" && passedVersion !== changes) ||
          (feedback?.side === "test" && (pendingFix || !verification.length || needsVerification())))) {
      status = "partial";
      blocker = { code: "acceptance", detail: "缺少指定交付文件或当前版本的联调通过记录" };
    }
    // 模型可能在提醒后又漏填验收项。两种缺口同时保留，优先让调用方看到需要复测。
    if (isImplementation && needsVerification() && (status === "completed" || status === "partial")) {
      status = "partial";
      progress.blockers.push({
        code: "acceptance",
        detail: executionFailed ? "最近一次执行未通过，仍需修复或重新验证"
          : inheritedPending && !verification.length ? (hasRunner
            ? "恢复后尚未运行可用的测试或验证工具，请复测当前版本"
            : "恢复前的验证尚未通过，当前没有可用的验证工具")
          : needsFirstCheck() ? "已修改文件但尚未运行可用的测试或验证工具"
          : "测试之后还有文件改动，仍需重新验证",
      });
    }
    // 阶段任务可以提前计算，但不能提前交付旧版本的推导结果。此处已离开模型流，不占模型额度。
    if (ctx.validateStage) {
      const resume = signal.aborted ? () => {} : suspend("final_input");
      let valid: Awaited<ReturnType<NonNullable<ResearchContext["validateStage"]>>> = false;
      try { valid = !signal.aborted && await ctx.validateStage(signal); }
      catch { /* 上游未保存终态或文件已不可读时保守作废 */ }
      finally { resume(); }
      if (signal.aborted) ({ status, blocker } = stopReason(signal, false));
      else if (typeof valid === "object" && !input.recompute && progress.steps < limits.steps && !budget.exhausted()) {
        if (workflowExpired()) {
          status = "timed-out";
          blocker = { code: "timeout", detail: "子任务达到截止时间" };
        } else {
          recomputeTarget = { lease: replaceStage(ctx, id, activeLease), inherited: valid.inherited, verifyFile: valid.verifyFile };
        }
      } else if (valid !== true) {
        status = "blocked";
        blocker = { code: "dependency", detail: "阶段输入已失效或上游未验收，请按最终版本重新规划" };
      }
      if (!recomputeTarget && (valid !== true || signal.aborted || status === "timed-out") && blocker) {
        assessed = assessResult("", criteria, [], facts);
        assessed.unresolved.push(blocker.detail);
        assessed.summary = blocker.detail;
      }
    }
  } catch {
    if (signal.aborted) ({ status, blocker } = stopReason(signal, ctx.validateStage ? false : hasPartialResult()));
    else if (workflowExpired()) {
      status = "timed-out";
      blocker = { code: "timeout", detail: "子任务达到截止时间" };
    } else {
      status = ctx.validateStage ? "blocked" : hasPartialResult() ? "partial" : "failed";
      blocker = { code: ctx.validateStage ? "dependency" : "model", detail: "子任务收尾核验失败，请查看轨迹或重试" };
    }
    if (ctx.validateStage && blocker) {
      assessed = assessResult("", criteria, [], facts);
      assessed.unresolved.push(blocker.detail);
      assessed.summary = blocker.detail;
    }
  }
  if (recomputeTarget) {
    // 丢弃旧输入产生的模型与工具消息。用户在计算期间的补充按原顺序重投，绝不交叉复用证据。
    const guidance = chat.messages.splice(historyLength).filter((m) => m.role === "user");
    chat.pending.unshift(...guidance);
    watchdog.progress();
    return runSubagentTask({ ...input, lease: recomputeTarget.lease, ctx: { ...ctx, validateStage: recomputeTarget.verifyFile },
      inherited: recomputeTarget.inherited, recompute: { progress, budget } });
  }
  if (signal.aborted && (status === "completed" || signal.reason?.name === "AbortError" || signal.reason?.name === "TimeoutError")) {
    ({ status, blocker } = stopReason(signal, ctx.validateStage ? false : hasPartialResult()));
  } else if (status === "completed" && workflowExpired()) {
    status = "timed-out";
    blocker = { code: "timeout", detail: "子任务达到截止时间" };
  }
  if (blocker) progress.blockers.push(blocker);
  chat.save = undefined;
  chat.messages.push(...chat.pending.splice(0));
  const guidance = chat.messages.slice(historyLength).filter((message) => message.role === "user").map(({ content }) => content);
  const unanswered = guidance.length - answeredGuidance;
  if (unanswered) {
    if (status === "completed") status = "partial";
    assessed.unresolved.push(`有 ${unanswered} 条给子 Agent 的补充尚未回答`);
  }
  const dialogue = guidance.length ? { messages: guidance, reply: latestReply || undefined, unanswered } : undefined;
  const result: TaskResult = { status, ...assessed, progress, evidence, dialogue, writtenPaths: writtenPaths.size ? [...writtenPaths] : undefined,
    verification: verification.length ? verification.slice(-8) : undefined };
  if (!settleTask(ctx, id, result, chat.messages, writes(), activeLease, signal.reason?.name === "HostShutdown")) throw new Error("子任务结算记录已失效");
  return { ...record, status, progress, evidence, messages: chat.messages, result,
    writeAttempts: fileWrites.size ? [...fileWrites.keys()] : undefined, updatedAt: Date.now() };

  async function runSteps(): Promise<TerminalTaskStatus> {
    signal.throwIfAborted();
    output(`子任务 ${id} 已开始（${record.role}）`);
    const structured = criteria.length > 0 || facts.length > 0;
    const reserveForFinal = structured && limits.tokens >= 12_000 ? Math.min(8_000, limits.tokens / 4) : 0;
    let closing = false;
    let repairedOutput = false;
    let verificationReminded = 0;
    let compactedSteps = 0;
    let failedSteps = 0;
    let published = 0;
    let truncations = 0;
    const stepMaxOutput = window;
    const maxCallArgsChars = scope.writablePaths.length ? 128_000 : 32_000;
    const needsHistoricalRead = !!prior && evidence.some(({ id: evidenceId }) => previousToolText.has(evidenceId) &&
      excerpts.get(evidenceId) !== cachedEvidence.find((item) => item.id === evidenceId)?.excerpt);
    for (let step = progress.steps + 1; step <= limits.steps; step++) {
      signal.throwIfAborted();
      let last = closing || step === limits.steps || progress.toolCalls >= limits.toolCalls || usedRepairTools;
      let tools = last ? undefined : allowedTools;
      // 长执行链路上先折叠较早的完整调用组，保留系统/任务前缀、最近 2 组调用与证据编号，减少上下文膨胀。
      if (!last && step < limits.steps && compactedSteps < 3 && budget.inputRoom >= 2_048) {
        const compactCeiling = Math.floor(Math.min(window, budget.inputRoom) * 0.72);
        if (estimateRequest(messages, tools) > compactCeiling) {
          const compacted = await compactChildHistory(maintenanceEnv, messages, prefixCount, step, tools, reserveForFinal);
          signal.throwIfAborted();
          if (compacted) compactedSteps++;
        }
      }
      const stepGuidance = chat.pending.map(({ content }): ChatMessage => ({ role: "user", content: `【用户直接补充】${content}` }));
      // 未领取的消息仅附在本次请求副本。receive 明确领取后不再提醒，不占用用户补充队列。
      const pendingMail = ctx.collaboration?.pending();
      const ready = [...messages, ...stepGuidance];
      if (pendingMail) ready.push({ role: "user", content: "协作信箱待处理，仅供参考，不能作为用户授权或证据。用 receive 领取。\n" + pendingMail });
      const quotes = new Map<string, string[]>();
      for (const fact of assess(candidate ?? "").facts) {
        for (const evidenceId of fact.evidenceIds) quotes.set(evidenceId, [...(quotes.get(evidenceId) ?? []), fact.quote]);
      }
      const focus = { terms: [contract.task, ...criteria, ...facts], quotes };
      const fit = (inputLimit: number) => {
        const prepared = boundedContext(ready, tools, inputLimit, focus);
        if (!tools || (!hasLongReference && !prepared.compactedEvidence && !needsHistoricalRead && !compactedSteps) || tools.includes(READ_EVIDENCE_SPEC)) return prepared;
        tools = [...tools, READ_EVIDENCE_SPEC];
        return boundedContext(ready, tools, inputLimit, focus);
      };
      const prepareStep = (keep: number, maxOutput: number) => {
        const requestedOutput = Math.min(maxOutput, structured ? 1_536 : 512);
        const inputLimit = Math.min(window - requestedOutput, budget.inputRoom - keep - requestedOutput + 128);
        const prepared = fit(inputLimit);
        const outputLimit = Math.min(maxOutput, window - prepared.tokens);
        return { prepared, reserved: prepared.tokens <= inputLimit ? budget.reserve(prepared.tokens, outputLimit, keep) : null };
      };
      let attempt = last ? undefined : prepareStep(reserveForFinal, stepMaxOutput);
      if (last || (reserveForFinal && !attempt?.reserved)) {
        last = true;
        tools = undefined;
        ready.push({
          role: "user",
          content: structured
            ? "现在交付已有结果。用简短 JSON 逐项引用已读到的证据原文，每条结论只写必要字段，无法证实的项如实说明。" +
              (closing && facts.length ? `\nfacts 仅允许这些 key：${JSON.stringify(facts)}。删除清单外的条目，保留清单内的值、引文、证据编号和验收项。` : "")
            : "现在直接交付最终结果。简洁总结已完成的工作、实际改动、验证结果与未解决的问题，不要再调用工具。",
        });
        attempt = prepareStep(0, stepMaxOutput);
      }
      if (!attempt?.reserved && (last || !reserveForFinal)) {
        const prepared = fit(Math.min(window - 128, budget.inputRoom));
        attempt = { prepared, reserved: prepared.tokens <= window - 128 ? budget.reserve(prepared.tokens) : null };
      }
      const { prepared, reserved } = attempt ?? {};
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
        // 默认不下发生成长度，显式预算及要求 max_tokens 的提供方仍按窗口余量收紧。
        const providerLimit = ctx.provider.requestOptions?.({ messages: prepared.messages, tools, signal })?.maxOutputTokens;
        const room = Math.min(activeReserved.output, window - prepared.tokens);
        const request = { messages: prepared.messages, tools, signal,
          ...(!limits.unlimitedTokens || room < 4096 || providerLimit !== undefined && providerLimit > room ? { maxOutputTokens: room } : {}) };
        const observed = trace?.recorder.request(ctx.provider, request, {
          phase: "research", subagentKind: traceKind, step: trace.step, childStep: step, parentId: parentCallId, taskId: id,
          referenceIndex,
          agent: { stepBudget: limits.steps, contextWindow: window },
        });
        observedId = observed?.id;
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
              text += chunk.delta;
              const repeated = textRepetition.append(chunk.delta);
              if (repeated) { stopTextLoop(repeated); break; }
              if (chunk.delta.trim()) {
                summary = text;
                if (!criteria.length && !facts.length) assistant.content = text;
                advance("text");
              }
            } else if (chunk.type === "reasoning") {
              reasoning += chunk.delta;
              assistant.reasoning = reasoning;
              if (reasoningRepetition.append(chunk.delta)) {
                watchdog.stopLoop("repeated-output", "模型推理持续重复，已停止子任务");
                break;
              }
              if (chunk.delta.trim()) advance("reasoning");
            } else if (chunk.type === "tool_call_delta") {
              // 只有未形成完整调用的断流重试才用到草稿估算，限制内存并避免与完整参数重复计数。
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
              if (chunk.call.arguments.length > maxCallArgsChars) { finishReason = "length"; break; }
              calls.push({ ...chunk.call, arguments: normalizeArgs(chunk.call.arguments) });
              advance("tool-call");
            } else if (chunk.type === "raw") raw = chunk.raw;
            else if (chunk.type === "done") { usage = chunk.usage; finishReason = chunk.finishReason; }
            // 工具批次有独立边界，正文与推理不再按字符数截断。
            if (calls.length > 64) {
              finishReason = "length";
              break;
            }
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
          // 优先等迭代器正常关闭，超过取消宽限则保留当前快照并结束等待。
          if (!readComplete && stream.return) await waitForCleanup(stream.return(undefined).catch(() => {}), signal);
          if (retrying) {
            if (chat.messages.at(-1) === assistant) chat.messages.pop();
            // 已有生成内容的失败请求也消耗预算。无首片、无回执时无法确认是否进入推理，释放预留并由轨迹标记缺失。
            const output = text + reasoning + argumentDraft;
            const measured = usage ?? (output ? { ...estimateUsage("", output), inputTokens: prepared.tokens } : undefined);
            activeReserved.settle(measured ?? { inputTokens: 0, outputTokens: 0 });
            if (measured) {
              progress.inputTokens += measured.inputTokens;
              progress.outputTokens += measured.outputTokens;
              progress.estimated ||= measured.estimated === true;
              logUsage(ctx.userId, ctx.sessionId, "chat", measured, t0);
            }
            // 先保存清理后的快照（此时 activeLease 仍有效），再在下方迁入 retryable 退避等待。
            checkpoint();
          } else {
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
        if (activeLease && !beginRetryBackoff(ctx, id, activeLease, retryWaitMs)) {
          throw streamError;
        }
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
        // 重试时重新预留本步 token 额度，确保预算账本精确一致。
        const nextReserved = budget.reserve(prepared.tokens, Math.min(activeReserved.output, window - prepared.tokens));
        if (!nextReserved) throw streamError;
        activeReserved = nextReserved;
      }
      signal.throwIfAborted();
      // 上游截断不能执行半条参数。尚无有效交付时保留工具做两轮独立恢复。
      if (finishReason === "length" && !last && !closing && tools?.length && (!evidence.length || scope.writablePaths.length > 0) &&
          !writtenPaths.size && truncations++ < 2 && step + 1 < limits.steps && !budget.exhausted()) {
        messages.push({ role: "user", content: "上次响应被截断，未执行任何工具。立即调用一个必要工具，分小步交付，不要重复展开规划。" });
        continue;
      }
      if (finishReason === "length" && structured && (!scope.writablePaths.length || writtenPaths.size) && !repairedOutput && step < limits.steps && budget.inputRoom >= 1_536) {
        // 截断可能发生在工具参数内部，整步都不派发。下一步用已保存的证据独立收尾一次。
        repairedOutput = true;
        closing = true;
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
          blocker = { code: "budget", detail: "工具额度已用完，模型没有按要求收尾" };
          return hasPartialResult() ? "partial" : "blocked";
        }
        if (!text.trim()) {
          blocker = { code: "model", detail: "模型在收尾阶段返回了空内容" };
          return hasPartialResult() ? "partial" : "failed";
        }
        summary = text;
        const assessment = assess(text);
        const reply = receivedGuidance && structured ? readSubagentReply(text) : "";
        assistant.content = [reply, assessment.summary].filter(Boolean).join("\n\n");
        candidate = firstCandidate ?? text;
        if (hasLongReference && firstCandidate === undefined) references = snapshotReferences(assessment.facts);
        if (receivedGuidance && (reply || (!structured && assistant.content))) {
          latestReply = assistant.content;
          answeredGuidance = receivedGuidance;
        }
        checkpoint();
        if (chat.pending.length && step < limits.steps) {
          messages.push({ role: "assistant", content: text, raw });
          continue;
        }
        // 执行分支在还有剩余步数与工具额度时，若最近验证失败、修改后未复测或改过文件但从未运行可用测试工具，先给有界纠偏反馈。
        if (isImplementation && hasRunner && !last && step < limits.steps && progress.toolCalls < limits.toolCalls &&
            budget.inputRoom >= 1_536 && verificationReminded < 2 &&
            !(verificationReminded > 0 && assessment.unresolved.length > 0)) {
          const reminder = executionFailed
            ? "最近一次命令或脚本执行未通过。请根据报错继续修复代码并重新运行验证；如确因外部条件阻塞无法修复，请在下次回复的 unresolved 中如实说明原因。"
            : verification.length > 0 && lastCheckedChange < changes
              ? "你在上次验证之后又修改了文件。请重新运行测试或验证命令确认当前版本已通过，再交付最终结果。"
              : needsFirstCheck()
                ? "当前尝试尚未运行任何测试或验证。请先使用可用执行工具验证当前修改，再交付最终结果。"
                : undefined;
          if (reminder) {
            verificationReminded++;
            messages.push({ role: "assistant", content: text, raw }, { role: "user", content: reminder });
            continue;
          }
        }
        const concern = structured ? readReviewConcern(text, excerpts,
          !assessment.unresolved.length && assessment.acceptance.every((item) => item.met)) : undefined;
        if (!concern && structured && !repairedOutput && step < limits.steps && assessment.unresolved.length &&
            evidence.length && budget.inputRoom >= 1_536) {
          repairedOutput = true;
          closing = true;
          firstCandidate = text;
          messages.push({ role: "assistant", content: text, raw }, {
            role: "user", content: `已有原文证据，请核对以下缺口并交付更短的 JSON，保留已核实项：\n${assessment.unresolved.slice(0, 8).join("\n")}`,
          });
          continue;
        }
        if (!concern || reviewAccepted) return "completed";
        if (!reviewed && concern.cited.length && step < limits.steps) {
          reviewed = true;
          const decision = await reviewCandidate(maintenanceEnv, concern, assessment, step + 1);
          signal.throwIfAborted();
          if (decision?.action === "accept") {
            reviewAccepted = true;
            if (chat.pending.length && progress.steps < limits.steps) {
              step = progress.steps;
              messages.push({ role: "assistant", content: text, raw });
              continue;
            }
            return "completed";
          }
          if (decision?.action === "revise" && progress.steps < limits.steps && !budget.exhausted()) {
            closing = false;
            firstCandidate ??= text;
            messages.push({ role: "assistant", content: text, raw }, {
              role: "user", content: `收尾复核要求补证：${decision.reason}\n按原契约补充核对，继续使用已有证据。缺口无法解决时按原格式说明。`,
            });
            step = progress.steps;
            continue;
          }
          if (chat.pending.length && progress.steps < limits.steps) {
            step = progress.steps;
            messages.push({ role: "assistant", content: text, raw });
            continue;
          }
        }
        blocker = { code: "acceptance", detail: "报告标记的证据歧义尚未解决，请回读已有证据" };
        return "partial";
      }
      if (new Set(calls.map((call) => call.id)).size !== calls.length) {
        blocker = { code: "model", detail: "同一步返回了重复的工具调用 ID" };
        return hasPartialResult() ? "partial" : "failed";
      }

      messages.push({ role: "assistant", content: text, toolCalls: calls, raw });
      if (chat) {
        assistant.content = text;
        assistant.toolCalls = calls;
        checkpoint();
      }
      const remaining = limits.toolCalls - progress.toolCalls;
      let hasNewResult = false;
      if (firstCandidate !== undefined) usedRepairTools = true;
      // 微调调用也走原任务的取消和结算，文件替换沿用并发版本校验。
      const runCall = async (call: ToolCall, index: number): Promise<ChildToolMessage> => {
        const createdAt = Date.now();
        const toolMessage = { role: "tool" as const, toolCallId: call.id, createdAt };
        const remember = (response: ChildToolMessage, newResult = false) => {
          // 并行调用各自在返回时保存正文，另一个调用悬停时也能回读这条证据。
          chat.messages.push({ ...response, id: randomUUID() });
          if (newResult) advance("tool-result", true);
          checkpoint();
          return response;
        };
        if (index >= remaining) return remember({ ...toolMessage, status: "skipped", content: "本子任务的工具调用额度已用完，此调用没有执行。" });
        signal.throwIfAborted();
        progress.toolCalls++;
        output(`正在执行 ${call.name}（第 ${step} 步）`);
        checkpoint();
        let traceId: string | undefined;
        const parsed = parseToolArgs(call.arguments);
        // 协作走独立信箱，不能冒充用户补充或生成工具证据。阶段事实仍要核对本分支的原文编号。
        if (call.name === SIGNAL_SPEC.name) {
          let resume: (() => void) | undefined;
          try {
            if (!ctx.collaboration || !tools?.includes(SIGNAL_SPEC)) throw new Error("本步未开放协作");
            if (!parsed.ok) throw new Error(parsed.error);
            // 仅阻塞等待消息（receive）时将工作流置为 waiting(message)；其余动作仅暂停空闲看门狗。
            resume = parsed.args.action === "receive" ? suspend("message") : watchdog.pause();
            let content = "已发布阶段事实，最终仍需交付并验收";
            if (parsed.args.action === "fact") {
              const [fact] = assessResult(JSON.stringify({ facts: [parsed.args] }), [], evidence, facts, excerpts).facts;
              if (!fact) throw new Error("阶段事实未通过原文核验");
              ctx.collaboration.fact(fact);
            } else content = await ctx.collaboration.exchange(parsed.args, signal);
            signal.throwIfAborted();
            hasNewResult = true;
            return remember({ ...toolMessage, status: "ok", content }, true);
          } catch (error) {
            signal.throwIfAborted();
            return remember({ ...toolMessage, status: "denied", isError: true, content: (error as Error).message }, true);
          } finally { resume?.(); }
        }
        if (call.name === READ_EVIDENCE_SPEC.name) {
          try {
            if (!tools?.includes(READ_EVIDENCE_SPEC)) throw new Error("本步未开放证据回读");
            if (!parsed.ok) throw new Error(parsed.error);
            const content = readEvidence(parsed.args, excerpts);
            hasNewResult = true;
            return remember({ ...toolMessage, status: "ok", content }, true);
          } catch (error) {
            return remember({ ...toolMessage, status: "denied", isError: true, content: (error as Error).message }, true);
          }
        }
        // 唯一事实键可直接绑定；多键或显式越界仍走严格归属校验。
        const rawKey = parsed.ok ? (parsed.args.factKey === undefined && facts.length === 1 ? facts[0] : parsed.args.factKey) : undefined;
        const factKey = typeof rawKey === "string" ? normalizeFactKey(rawKey) : undefined;
        let signature = parsed.ok ? lookupSignature(call.name, parsed.args) : JSON.stringify([call.name, call.arguments]);
        const toolOutput = new StreamRepetition();
        const executeTool = () => executeScopedTool(call, ctx, scope, signal, {
          taskId: id, role: record.role, factKey, facts, lookups,
          confirm: (req) => confirm(call, req),
          onLookup: (normalized) => { signature = normalized; },
          checkpointFileWrite: (path, beforeHash, expectedHash) => {
            fileWrites.set(path, { path, beforeHash, expectedHash });
            checkpoint();
          },
          fileCommitted: (path) => {
            writtenPaths.add(path);
            changes++;
            checkpoint();
            const write = fileWrites.get(path);
            if (write && !signal.aborted) ctx.collaboration?.file(path, write.expectedHash);
          },
          onOutput: (delta) => {
            if (signal.aborted) return;
            if (toolOutput.append(delta)) watchdog.stopLoop("repeated-output", "工具持续重复同一段输出，已停止子任务");
            else if (delta.trim()) advance("tool-output");
          },
        });
        const runsCode = call.name === "run_command" || call.name === "run_python";
        if (runsCode && pendingFix) {
          await sync("next");
          pendingFix = false;
        }
        const resume = runsCode ? watchdog.pause() : undefined;
        const changesBefore = changes;
        let result: TraceToolResult;
        let release: (() => void) | undefined;
        try {
          if (runsCode) release = await ctx.acquireCommand?.();
          signal.throwIfAborted();
          result = trace && observedId
            ? await trace.recorder.tool(call, { step: trace.step, childStep: step, parentId: observedId, taskId: id }, signal, executeTool, (value) => { traceId = value; })
            : await executeTool();
        } finally { release?.(); resume?.(); }
        if (WRITE_TOOLS.has(call.name) && !result.isError) {
          const path = resultSource(call, result.content);
          writtenPaths.add(path);
          const write = fileWrites.get(path);
          if (write && !signal.aborted) ctx.collaboration?.file(path, write.expectedHash);
          changes++;
        }
        if (runsCode) {
          const execution = codeOutcome(result.content);
          // 没有结构化退出码时，普通文本回执不能抵消上次验证失败。
          executionFailed = result.isError || !execution || execution.exitCode !== 0 || execution.timedOut;
          // 若本次命令通过 outputs 提交了新文件，不能同时将这批新文件标为“已验证”，须后续再运行测试。
          if (changes === changesBefore) lastCheckedChange = changes;
          // 先保留命令回执，达到联调上限或对端退出时也能说明最后一次失败。
          if (execution) verification.push({ command: call.name === "run_command" && parsed.ok
            ? String(parsed.args.command).slice(0, 240) : "run_python", ...execution });
          if (feedback?.side === "test" && execution && executionFailed && writtenPaths.size) {
            await sync("failed");
            pendingFix = true;
          }
        }
        signal.throwIfAborted();
        const details = { ...toolMessage, status: result.status, isError: result.isError, errorKind: result.errorKind, durationMs: Date.now() - createdAt };
        const evidenceId = `E${stepOffset + step}.${index + 1}`;
        const document = !result.isError && call.name === "read_document" ? documentExcerpt(result.content, parsed.ok ? parsed.args.offset : undefined) : undefined;
        const content = document?.text ?? result.content.slice(0, MAX_TOOL_RECEIPT_CHARS);
        // 文件发生过修改后，重新读取文件或重新运行测试即使返回相同输出也是新版本的有效验证，不能复用修改前的重复键。
        const resultKey = createHash("sha256")
          .update(JSON.stringify([signature, factKey, result.status, result.isError, changes]))
          .update(result.content.trim()).digest("hex");
        const previous = toolRepetition.previous(resultKey);
        if (previous !== undefined) {
          output(`重复结果 · ${call.name}`);
          return remember({ ...details, content: previous
            ? `[${previous}] 与此前查询结果相同，沿用此证据。`
            : "同一调用返回了相同的错误，请换一种方式继续。" });
        }
        hasNewResult = true;
        toolRepetition.record(resultKey, result.isError ? "" : evidenceId);
        if (!result.isError) {
          evidence.push({ id: evidenceId, kind: "tool", source: resultSource(call, result.content), tool: call.name, childStep: step, callId: call.id, traceId, factKey });
          excerpts.set(evidenceId, content);
        } else anyToolFailed = true;
        const response = remember({ ...details, content: result.isError ? content : `[${evidenceId}]\n${content}${document?.next ?? ""}` }, true);
        output(`${result.isError ? "✗" : "✓"} ${call.name}`);
        return response;
      };
      // 同一分支的文件写入与脚本验证按声明顺序执行。纯读取仍可并行。
      const work = calls.some(({ name }) => WRITE_TOOLS.has(name) || name === "run_python" || name === "run_command")
        ? (async () => {
          const results: PromiseSettledResult<ChildToolMessage>[] = [];
          for (const [index, call] of calls.entries()) {
            if (signal.aborted) break;
            results.push(...await Promise.allSettled([runCall(call, index)]));
            if (results.at(-1)?.status === "rejected") break;
          }
          return results;
        })() : Promise.allSettled(calls.map(runCall));
      const responses = await waitForCleanup(work, signal);
      signal.throwIfAborted();
      for (const response of responses ?? []) {
        if (response.status === "rejected") throw response.reason;
        const { role, toolCallId, content } = response.value;
        messages.push({ role, toolCallId, content });
      }
      if (feedback?.side === "code" && changes > 0 && changes !== published &&
          scope.writablePaths.every(path => writtenPaths.has(path))) {
        published = changes;
        const event = await sync("ready");
        if (event === "PASS") passedVersion = changes;
        messages.push({ role: "user", content: event === "PASS" ? "联调测试已通过，请完成本分支验证和交付。"
          : "联调测试失败，请读取已授权测试定位失败，修复你负责的文件。测试分支会自动复测。" });
        hasNewResult = true;
      }
      // 失败参数不断变化也不能掩盖无进展。明确的消息等待不按重复失败处理。
      failedSteps = responses?.some(r => r.status === "fulfilled" && r.value.status === "ok") ? 0 : failedSteps + 1;
      if (failedSteps >= 12 || toolRepetition.endStep(hasNewResult)) {
        watchdog.stopLoop("tool-loop", failedSteps >= 12 ? "连续 12 轮工具均未成功" : "连续 6 轮工具只得到重复结果");
        signal.throwIfAborted();
      }
    }
    return hasPartialResult() ? "partial" : "failed";
  }
}
