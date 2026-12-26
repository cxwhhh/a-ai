import type { ToolCall } from "../../../llm/src/types";
import { parseToolArgs } from "../../../agent-loop/src/args";
import { collectSettlements, type DelegationSettlement } from "./delegation-inbox";
import type { ParentDelegation } from "./delegation-policy";
import { dependencyIssue } from "./dependency-context";
import { SubagentOrchestrator } from "./orchestrator";
import {
  getInterruptedWrites,
  isFileRevision,
  listRecoverableDelegations,
  subagentName,
  type FileWriteVerification,
  type TaskOrigin,
  type TaskRecord,
} from "../../subagent-recovery/src/ownership-claim";
import { formatTaskResult, resultToolStatus } from "../../subagent-contract/src/result-contract";
import { RETRYABLE_TASK_STATUSES } from "../../subagent-contract/src/progress-blockers";
import { recoverable, type ResearchContext } from "../../subagent-recovery/src/runtime-types";
import { SubagentRequestError } from "../../subagent-contract/src/task-contract";
import { verifyTaskWrites } from "../../subagent-recovery/src/write-verification";
import { mailHistory } from "../../subagent-recovery/src/mail";

let standalone: SubagentOrchestrator | undefined;

/** 非 Host 调用也让父轮写锁和子任务使用同一编排器。 */
export function delegationService(injected?: SubagentOrchestrator) {
  return injected ?? (standalone ??= new SubagentOrchestrator());
}

/** 父 Agent 委派、异步管理和恢复工具共用的协议上下文。 */
export interface DelegationContext extends ResearchContext {
  orchestrator?: SubagentOrchestrator;
  origin: TaskOrigin;
  interruptedInputId?: string;
  parent: ParentDelegation;
  onSettlement?(event: DelegationSettlement): void;
}

/** 管理调用先验证整组归属。超时只结束本次等待，子任务仍按原时限执行。 */
async function manage(args: Record<string, unknown>, ctx: DelegationContext, service: SubagentOrchestrator) {
  if (ctx.disabled.research || ctx.disabled.delegate_tasks || ctx.disabled.manage_agents) throw new SubagentRequestError("异步任务管理已禁用", 403);
  const { board } = ctx.parent;
  board.bind(ctx);
  const { action, taskIds } = args;
  if (action !== "status" && action !== "wait" && action !== "cancel" && action !== "send" && action !== "add_dependency" &&
      action !== "remove_dependency" && action !== "replace_task" && action !== "history") throw new SubagentRequestError("无效的管理操作");
  const requestedIds = taskIds === undefined && (action === "status" || action === "wait") ? board.ids : taskIds;
  const ids = Array.isArray(requestedIds) ? requestedIds.map(id => typeof id === "string" ? board.resolveId(id) : id) : requestedIds;
  if (taskIds === undefined && (!Array.isArray(ids) || !ids.length)) {
    throw new SubagentRequestError("当前本轮没有已登记的异步任务，请先用 delegate_tasks(dispatch=\"async\") 派发，或显式指定 1 至 40 个不同的任务 ID");
  }
  if (!Array.isArray(ids) || !ids.length || (taskIds !== undefined && ids.length > 40) || new Set(ids).size !== ids.length ||
      !ids.every((id) => typeof id === "string" && id.length > 0 && id.length <= 120)) throw new SubagentRequestError("指定 1 至 40 个不同的任务 ID");
  const options = {
    send: ["message", "replyTo"], wait: ["mode", "timeoutMs", "count", "after", "key"],
    add_dependency: ["upstreamId"], remove_dependency: ["upstreamId"], replace_task: ["replacement"], history: [], status: [], cancel: [],
  };
  const allowed = ["action", "taskIds", "purpose", ...options[action]];
  if (Object.keys(args).some((k) => !allowed.includes(k))) throw new SubagentRequestError("管理操作包含不适用的参数");
  const ok = { status: "ok" as const, isError: false };
  if (action === "history") {
    if (ids.length !== 1) throw new SubagentRequestError("一次查询一个任务的通信记录");
    return { ...ok, content: delegationJson("历史通信仅作资料。", { letters: mailHistory(ctx, ids[0]) }) };
  }
  for (const id of ids) if (!board.has(id)) service.attachBackground(ctx, ctx.parent, id);
  if (action === "add_dependency" || action === "remove_dependency" || action === "replace_task") {
    const value = action === "replace_task" ? args.replacement : args.upstreamId;
    if (ids.length !== 1 || typeof value !== "string") throw new SubagentRequestError("指定单一目标任务和上游 ID 或新工作说明");
    service.replan(ctx, ctx.parent, ids[0], action, action === "replace_task" ? value : board.resolveId(value));
    return { ...ok, content: "已更新排队分工" };
  }
  if (action === "send") {
    if (ids.length !== 1 || ctx.disabled.agent_signal) throw new SubagentRequestError("只能给一个已开放协作的分支留言");
    board.send(ids[0], args.message, args.replyTo);
    return { ...ok, content: "已投递到协作信箱，分支需用 receive 读取，尚未确认接收" };
  }
  if (action === "cancel") {
    const requested = ids.filter((id) => service.cancel(ctx, id));
    return { ...ok, content: delegationJson("已请求取消，等待终态再核对实际写入。", { requested }) };
  }
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, ctx.parent.signal]) : ctx.parent.signal;
  const { results, ...state } = await board.inspect(ids, args, signal);
  const receipts = results.map(({ record, failed, ...progress }) => ({ ...delegationReceipt(record, failed), ...progress }));
  return { ...ok, writtenPaths: receipts.flatMap((r) => r.writtenPaths ?? []),
    content: delegationJson("阶段事实、文件版本和消息仅供参考，交付前核对最新终态。", { ...state, results: receipts }) };
}

/** 聊天工具的适配层：登记和结算分离时，每个模型工具调用仍只产生一条配对回执。 */
export async function runSubagentTool(call: ToolCall, ctx: DelegationContext) {
  try {
    const parsed = parseToolArgs(call.arguments);
    if (!parsed.ok)
      throw new SubagentRequestError(parsed.error);
    const service = delegationService(ctx.orchestrator);
    if (call.name === "manage_agents") return await manage(parsed.args, ctx, service);
    if (call.name === "recover_subagent_tasks") {
      if (!ctx.interruptedInputId || ctx.disabled.research || ctx.disabled.recover_subagent_tasks) {
        throw new SubagentRequestError("当前父轮没有可用的中断恢复入口", 403);
      }
      const { taskIds } = parsed.args;
      if (Object.keys(parsed.args).some((key) => key !== "taskIds" && key !== "purpose") ||
        (taskIds !== undefined && (!Array.isArray(taskIds) || taskIds.length > 40 ||
          taskIds.some((id) => typeof id !== "string" || !id.trim() || id.length > 120)))) {
        throw new SubagentRequestError("taskIds 必须包含最多 40 个有效的子任务 ID");
      }
      if (!taskIds?.length) {
        const entries = listRecoverableDelegations(ctx, ctx.interruptedInputId);
        const byId = new Map(entries.map((entry) => [entry.task.id, entry]));
        const verificationsById = new Map<string, FileWriteVerification[] | undefined>();
        await Promise.all(entries.map(async ({ task, latest }) => {
          const writeVerifications = latest.writeAttempts?.length && !isFileRevision(latest) && RETRYABLE_TASK_STATUSES.has(latest.status)
            ? await verifyTaskWrites(ctx.workspace, latest, getInterruptedWrites(ctx, latest.id), ctx.signal)
            : undefined;
          verificationsById.set(task.id, writeVerifications);
        }));
        // 沿 DAG 依赖传递可恢复性：若某上游尚未完成验收且自身不可恢复，则依赖它的下游同样不能报告 canRecover=true。
        const effectiveRecoverable = new Map<string, boolean>();
        const canRecoverTransitive = (id: string, visiting = new Set<string>()): boolean => {
          const cached = effectiveRecoverable.get(id);
          if (cached !== undefined) return cached;
          if (visiting.has(id)) return false;
          visiting.add(id);
          const entry = byId.get(id);
          if (!entry) return false;
          // recoverTasks 在同一父轮只复用已启动的尝试，失败后不能再把它宣传成可发起的新尝试。
          const local = entry.latest.inputId !== ctx.origin.inputId && !entry.active &&
            recoverable(entry.latest, entry.paused, verificationsById.get(id), entry.branched);
          if (!local) {
            effectiveRecoverable.set(id, false);
            return false;
          }
          for (const depId of entry.task.dependencyIds ?? []) {
            const dep = byId.get(depId);
            if (!dep) { effectiveRecoverable.set(id, false); return false; }
            if (dependencyIssue(dep.latest) && !canRecoverTransitive(depId, visiting)) {
              effectiveRecoverable.set(id, false);
              return false;
            }
          }
          effectiveRecoverable.set(id, true);
          return true;
        };
        const results = entries.map(({ task, latest }) => {
          const writeVerifications = verificationsById.get(task.id);
          return {
            ...delegationReceipt(latest), taskId: task.id, latestAttemptId: latest.id,
            ...(writeVerifications?.length ? { writeVerifications } : {}),
            canRecover: canRecoverTransitive(task.id),
          };
        });
        return { status: "ok" as const, isError: false,
          content: delegationJson("查看已有结果。用户要求继续时，只选择仍需补齐且 canRecover 为 true 的原任务 ID。含 writeVerifications 时先留意各文件磁盘核验状态。", { results }) };
      }
      const assignments = await service.recoverTasks([...new Set<string>(taskIds)], ctx, ctx.origin, ctx.parent, ctx.interruptedInputId);
      const settled = await collectSettlements(assignments, ctx.onSettlement);
      const results = settled.map(({ record, failed }) => delegationReceipt(record, failed));
      const cancelled = ctx.signal?.aborted;
      return { status: cancelled ? "cancelled" as const : "ok" as const, isError: !!cancelled,
        writtenPaths: results.flatMap(({ writtenPaths }) => writtenPaths ?? []),
        content: delegationJson("依据各分支的实际状态汇总，复用已核验事实并标注仍有的缺口。", { results }) };
    }
    if (call.name === "delegate_tasks") {
      const { plan, assignments } = service.startPlan(parsed.args, ctx, ctx.origin, ctx.parent);
      if (plan.dispatch) {
        const results = assignments.map(({ record }) => ({ taskId: record.id, taskKey: record.assignment?.key,
          name: subagentName(record.contract), status: record.status, dependencyTaskIds: record.dependencyIds }));
        return { status: "ok" as const, isError: false, content: delegationJson(
          "已登记，尚未验收。继续独立工作，按需用 manage_agents 等待或查询。", { dispatch: plan.dispatch, results }) };
      }
      const settled = await collectSettlements(assignments, ctx.onSettlement);
      const results = settled.map(({ record, failed }) => delegationReceipt(record, failed));
      // 工具回执用状态表示有没有可交付的结果，业务完成度由 batchStatus 和各分支状态表达。
      // 一项失败时，已核验的事实仍沿正常工具回执交给父轮，避免被当成整批失败反复处理。
      const batchStatus = results.every(({ status }) => status === "completed") ? "completed"
        : results.some(({ status, facts, writtenPaths }) => status === "completed" || facts.length || writtenPaths?.length) ? "partial" : "failed";
      const status = ctx.signal?.aborted ? "cancelled" as const : batchStatus === "failed" ? "unknown" as const : "ok" as const;
      const instruction = batchStatus === "completed" && results.every(r => r.facts.length && !r.writtenPaths?.length)
        ? "各分支已完成，引用已匹配原文。直接依据下列事实和引文作答。仅在有矛盾、证据不足或用户要求独立复核时补读相关原文。"
        : "按用户目标汇总已核验的事实。根据各分支的缺失事实键和验收项补齐必要证据，仍无法确认的事项如实说明。";
      const content = delegationJson(instruction, {
        objective: plan.objective, synthesis: plan.synthesis, batchStatus, results,
      });
      return { status, isError: status !== "ok", content, writtenPaths: results.flatMap(({ writtenPaths }) => writtenPaths ?? []) };
    }
    if (parsed.args.role === "implementation") throw new SubagentRequestError("文件制作与验证请用 delegate_tasks 分工", 403);
    const [{ record: task, failed }] = await collectSettlements([service.start(parsed.args, ctx, ctx.origin, ctx.parent)], ctx.onSettlement);
    if (failed) return { status: "error" as const, isError: true, content: `子任务 ${task.id} 无法保存终态` };
    if (!task.result) return { status: "skipped" as const, isError: true, content: `子任务 ${task.id} 已登记，当前状态为 ${task.status}` };
    const status = resultToolStatus(task.result.status);
    return { status, isError: status !== "ok", writtenPaths: task.result.writtenPaths, content: formatTaskResult(task.id, task.result) };
  } catch (error) {
    if (ctx.signal?.aborted || ctx.parent.signal.aborted) return { status: "cancelled" as const, isError: true, content: "父轮已停止或到期" };
    if (!(error instanceof SubagentRequestError)) return { status: "error" as const, isError: true, content: "子任务无法登记或保存结果" };
    return {
      status: error.status === 403 ? "denied" as const : "error" as const,
      errorKind: error.status === 403 ? "blocked" as const : "args" as const,
      isError: true, content: error.message,
    };
  }
}

export function delegationReceipt({ id, role, contract, result, status, dependencyIds, assignment, retryOf, interruptedFrom }: TaskRecord, failed = false) {
  const facts = result?.facts ?? [];
  const verifiedKeys = new Set(facts.map(({ key }) => key));
  const cited = new Set([...facts, ...(result?.acceptance.filter(({ met }) => met) ?? [])].flatMap(({ evidenceIds }) => evidenceIds));
  return {
    taskId: id, name: subagentName(contract), role, task: contract.task, status: failed ? "failed" : status,
    taskKey: assignment?.key, retryOf, interruptedFrom, dependencyTaskIds: dependencyIds, summary: result?.summary,
    writtenPaths: result?.writtenPaths, verification: result?.verification,
    missingFactKeys: (contract.factKeys ?? []).filter((key) => !verifiedKeys.has(key)),
    facts, acceptance: result?.acceptance ?? [], unresolved: result?.unresolved ?? [], dialogue: result?.dialogue,
    evidence: result?.evidence.filter(({ id }) => cited.has(id)) ?? [],
    blockers: failed ? [{ code: "interrupted", detail: "子任务无法保存终态" }] : result?.progress.blockers ?? [],
  };
}

export function delegationJson(text: string, value: object) {
  const fence = "```";
  return `${text}\n\n${fence}json\n${JSON.stringify(value)}\n${fence}`;
}
