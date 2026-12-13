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

let standalone: SubagentOrchestrator | undefined;

/** 父 Agent 调用子任务工具（research / delegate_tasks / recover_subagent_tasks）的协议上下文。 */
export interface DelegationContext extends ResearchContext {
  orchestrator?: SubagentOrchestrator;
  origin: TaskOrigin;
  interruptedInputId?: string;
  parent: ParentDelegation;
  onSettlement?(event: DelegationSettlement): void;
}

/** 聊天工具的适配层：把主对话发起的委派、分工与受控恢复工具调用转交给编排器，并统一格式化回执。 */
export async function runSubagentTool(call: ToolCall, ctx: DelegationContext) {
  try {
    const parsed = parseToolArgs(call.arguments);
    if (!parsed.ok) 
      throw new SubagentRequestError(parsed.error);
    const service = ctx.orchestrator ?? (standalone ??= new SubagentOrchestrator());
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
            recoverable(entry.latest, entry.paused, verificationsById.get(id));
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
      const settled = await collectSettlements(assignments, ctx.onSettlement);
      const results = settled.map(({ record, failed }) => delegationReceipt(record, failed));
      // 工具回执用状态表示有没有可交付的结果，业务完成度由 batchStatus 和各分支状态表达。
      // 一项失败时，已核验的事实仍沿正常工具回执交给父轮，避免被当成整批失败反复处理。
      const batchStatus = results.every(({ status }) => status === "completed") ? "completed"
        : results.some(({ status, facts, writtenPaths }) => status === "completed" || facts.length || writtenPaths?.length) ? "partial" : "failed";
      const status = ctx.signal?.aborted ? "cancelled" as const : batchStatus === "failed" ? "unknown" as const : "ok" as const;
      const content = delegationJson("按用户目标汇总已核验的事实。根据各分支的缺失事实键和验收项补齐必要证据；仍无法确认的事项如实说明。", {
        objective: plan.objective, synthesis: plan.synthesis, batchStatus, results,
      });
      return { status, isError: status !== "ok", content, writtenPaths: results.flatMap(({ writtenPaths }) => writtenPaths ?? []) };
    }
    if (parsed.args.role === "implementation") throw new SubagentRequestError("文件制作与验证请用 delegate_tasks 分工", 403);
    const [{ record: task, failed }] = await collectSettlements([service.start(parsed.args, ctx, ctx.origin, ctx.parent)], ctx.onSettlement);
    if (failed) return { status: "error" as const, isError: true, content: `子任务 ${task.id} 无法保存终态` };
    if (!task.result) return { status: "skipped" as const, isError: true, content: `子任务 ${task.id} 已登记，当前状态为 ${task.status}` };
    const status = resultToolStatus(task.result.status);
    return { status, isError: status !== "ok", content: formatTaskResult(task.id, task.result) };
  } catch (error) {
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
