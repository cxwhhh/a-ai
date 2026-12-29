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
import { RETRYABLE_TASK_STATUSES } from "../../subagent-contract/src/progress-blockers";
import { recoverable, type ResearchContext } from "../../subagent-recovery/src/runtime-types";
import { SubagentRequestError } from "../../subagent-contract/src/task-contract";
import { verifyTaskWrites } from "../../subagent-recovery/src/write-verification";

let standalone: SubagentOrchestrator | undefined;

export function delegationService(injected?: SubagentOrchestrator) {
  return injected ?? (standalone ??= new SubagentOrchestrator());
}

export interface DelegationContext extends ResearchContext {
  orchestrator?: SubagentOrchestrator;
  origin: TaskOrigin;
  interruptedInputId?: string;
  parent: ParentDelegation;
  onSettlement?(event: DelegationSettlement): void;
}

/** 极简异步管理：仅保留 status / wait / cancel / send 四个核心动作。 */
async function manage(args: Record<string, unknown>, ctx: DelegationContext, service: SubagentOrchestrator) {
  if (ctx.disabled.delegate_tasks || ctx.disabled.manage_agents) {
    throw new SubagentRequestError("异步任务管理已禁用", 403);
  }
  const { board } = ctx.parent;
  board.bind(ctx);
  const { action, taskIds } = args;
  if (action !== "status" && action !== "wait" && action !== "cancel" && action !== "send") {
    throw new SubagentRequestError("action 只能是 status、wait、cancel 或 send");
  }
  const requestedIds = taskIds === undefined && (action === "status" || action === "wait") ? board.ids : taskIds;
  const ids = Array.isArray(requestedIds)
    ? requestedIds.map((id) => (typeof id === "string" ? board.resolveId(id) : id))
    : requestedIds;
  if (taskIds === undefined && (!Array.isArray(ids) || !ids.length)) {
    throw new SubagentRequestError("当前本轮没有已登记的异步任务，请先调用 delegate_tasks(dispatch=\"async\")");
  }
  if (!Array.isArray(ids) || !ids.length || ids.length > 40 || new Set(ids).size !== ids.length ||
      !ids.every((id) => typeof id === "string" && id.length > 0 && id.length <= 120)) {
    throw new SubagentRequestError("请指定 1 至 40 个不同的任务 ID");
  }
  const ok = { status: "ok" as const, isError: false };
  if (action === "send") {
    if (ids.length !== 1 || typeof args.message !== "string" || !args.message.trim()) {
      throw new SubagentRequestError("send 需要指定单一任务 ID 和非空 message");
    }
    service.sendMessage(ctx, ids[0], args.message);
    return { ...ok, content: "已发送补充引导，子任务将在下一步读取。" };
  }
  if (action === "cancel") {
    const requested = ids.filter((id) => service.cancel(ctx, id));
    return { ...ok, content: delegationJson("已请求取消以下子任务。", { requested }) };
  }
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, ctx.parent.signal]) : ctx.parent.signal;
  const { results, outcome } = await board.inspect(ids, args, signal);
  const receipts = results.map(({ record, failed }) => delegationReceipt(record, failed));
  return {
    ...ok,
    writtenPaths: receipts.flatMap((r) => r.writtenPaths ?? []),
    artifactIds: [...new Set(receipts.flatMap((r) => r.artifactIds ?? []))],
    content: delegationJson("当前异步任务状态如下。", { outcome, results: receipts }),
  };
}

/** 聊天工具适配层：delegate_tasks、manage_agents、recover_subagent_tasks。 */
export async function runSubagentTool(call: ToolCall, ctx: DelegationContext) {
  try {
    const parsed = parseToolArgs(call.arguments);
    if (!parsed.ok) throw new SubagentRequestError(parsed.error);
    const service = delegationService(ctx.orchestrator);

    if (call.name === "manage_agents") return await manage(parsed.args, ctx, service);

    if (call.name === "recover_subagent_tasks") {
      if (!ctx.interruptedInputId || ctx.disabled.delegate_tasks || ctx.disabled.recover_subagent_tasks) {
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
        const effectiveRecoverable = new Map<string, boolean>();
        const canRecoverTransitive = (id: string, visiting = new Set<string>()): boolean => {
          const cached = effectiveRecoverable.get(id);
          if (cached !== undefined) return cached;
          if (visiting.has(id)) return false;
          visiting.add(id);
          const entry = byId.get(id);
          if (!entry) return false;
          const local = entry.latest.inputId !== ctx.origin.inputId && !entry.active &&
            recoverable(entry.latest, entry.paused, verificationsById.get(id), entry.branched);
          if (!local) { effectiveRecoverable.set(id, false); return false; }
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
            ...delegationReceipt(latest),
            taskId: task.id,
            latestAttemptId: latest.id,
            ...(writeVerifications?.length ? { writeVerifications } : {}),
            canRecover: canRecoverTransitive(task.id),
          };
        });
        return {
          status: "ok" as const,
          isError: false,
          content: delegationJson("查看已有中断记录。用户要求继续时，仅传入仍需恢复且 canRecover 为 true 的任务 ID。", { results }),
        };
      }
      const assignments = await service.recoverTasks([...new Set<string>(taskIds)], ctx, ctx.origin, ctx.parent, ctx.interruptedInputId);
      const settled = await collectSettlements(assignments, ctx.onSettlement);
      const results = settled.map(({ record, failed }) => delegationReceipt(record, failed));
      const cancelled = ctx.signal?.aborted;
      return {
        status: cancelled ? "cancelled" as const : "ok" as const,
        isError: !!cancelled,
        writtenPaths: results.flatMap(({ writtenPaths }) => writtenPaths ?? []),
        artifactIds: [...new Set(results.flatMap(({ artifactIds }) => artifactIds ?? []))],
        content: delegationJson("恢复执行已结算，请汇总结果并标注仍有的缺口。", { results }),
      };
    }

    if (call.name === "delegate_tasks") {
      const { plan, assignments } = service.startPlan(parsed.args, ctx, ctx.origin, ctx.parent);
      if (plan.dispatch === "async") {
        const results = assignments.map(({ record }) => ({
          taskId: record.id,
          id: record.assignment?.key,
          name: subagentName(record.contract),
          access: record.contract.access ?? record.role,
          status: record.status,
          dependencyTaskIds: record.dependencyIds,
        }));
        return {
          status: "ok" as const,
          isError: false,
          content: delegationJson("已异步派发。可继续独立工作，需要时调用 manage_agents 查询、等待、发消息或取消。", {
            dispatch: "async",
            results,
          }),
        };
      }
      const settled = await collectSettlements(assignments, ctx.onSettlement);
      const results = settled.map(({ record, failed }) => delegationReceipt(record, failed));
      const batchStatus = results.every(({ status }) => status === "completed") ? "completed"
        : results.some(({ status, summary, writtenPaths, artifactIds }) =>
          status === "completed" || Boolean(summary) || Boolean(writtenPaths?.length) || Boolean(artifactIds?.length))
          ? "partial"
          : "failed";
      const status = ctx.signal?.aborted ? "cancelled" as const : batchStatus === "failed" ? "unknown" as const : "ok" as const;
      const content = delegationJson(
        batchStatus === "completed"
          ? "各子任务已完成，请结合实际产出文件/产物和验证结果向用户汇报。"
          : "部分子任务未完全成功，请保留已完成成果，并如实说明未完成或失败的部分。",
        { objective: plan.objective, batchStatus, results },
      );
      return {
        status,
        isError: status !== "ok",
        content,
        writtenPaths: results.flatMap(({ writtenPaths }) => writtenPaths ?? []),
        artifactIds: [...new Set(results.flatMap(({ artifactIds }) => artifactIds ?? []))],
      };
    }

    throw new SubagentRequestError(`不支持的子 Agent 工具：${call.name}，请统一使用 delegate_tasks`);
  } catch (error) {
    if (ctx.signal?.aborted || ctx.parent.signal.aborted) {
      return { status: "cancelled" as const, isError: true, content: "父轮已停止或到期" };
    }
    if (!(error instanceof SubagentRequestError)) {
      return { status: "error" as const, isError: true, content: "子任务无法登记或执行失败" };
    }
    return {
      status: error.status === 403 ? "denied" as const : "error" as const,
      errorKind: error.status === 403 ? "blocked" as const : "args" as const,
      isError: true,
      content: error.message,
    };
  }
}

export function delegationReceipt(
  { id, role, contract, result, status, dependencyIds, assignment, retryOf, interruptedFrom }: TaskRecord,
  failed = false,
) {
  return {
    taskId: id,
    id: assignment?.key,
    name: subagentName(contract),
    access: contract.access ?? role,
    modelTier: contract.modelTier,
    task: contract.task,
    status: failed ? "failed" : status,
    retryOf,
    interruptedFrom,
    dependencyTaskIds: dependencyIds,
    summary: result?.summary,
    writtenPaths: result?.writtenPaths,
    artifactIds: result?.artifactIds,
    verification: result?.verification,
    unresolved: result?.unresolved ?? [],
    dialogue: result?.dialogue,
    blockers: failed ? [{ code: "interrupted", detail: "子任务无法保存终态" }] : result?.progress.blockers ?? [],
  };
}

export function delegationJson(text: string, value: object) {
  const fence = "```";
  return `${text}\n\n${fence}json\n${JSON.stringify(value)}\n${fence}`;
}
