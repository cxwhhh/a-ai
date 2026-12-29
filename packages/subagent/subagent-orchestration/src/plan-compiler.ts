import { parseTaskContract, SubagentRequestError, type TaskContract } from "../../subagent-contract/src/task-contract";
import type { SubagentAccess } from "../../subagent-contract/src/role-budget";

/** 单次分工计划允许的最大子任务数（与中断恢复上限保持一致）。 */
export const MAX_DELEGATION_ASSIGNMENTS = 40;

const VALID_ID = /^[a-zA-Z0-9_-]{1,64}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export interface CompiledPlan {
  objective: string;
  dispatch: "async" | undefined;
  tasks: TaskContract[];
  taskKeys: string[];
  dependencies: number[][];
  external: string[][];
  order: number[];
}

/**
 * V2 极简计划编译器：
 * - 支持 tasks 或兼容字段 assignments；
 * - 支持 id 或兼容字段 taskKey；
 * - dependsOn 同时接受同批任务 id 与本轮已派发的异步 taskId；
 * - 只做必要校验、DAG 环检测与拓扑排序，彻底移除 factKeys / channel / feedbackTo / startWhen / fallbackKey。
 */
export function parseDelegationPlan(raw: Record<string, unknown>, options?: { defaultAccess?: SubagentAccess }): CompiledPlan {
  for (const key of Object.keys(raw)) {
    if (!["objective", "tasks", "assignments", "dispatch", "purpose", "reason", "synthesis"].includes(key)) {
      throw new SubagentRequestError(`未知分工计划字段：${key}`);
    }
  }
  const objective = typeof raw.objective === "string" ? raw.objective.trim() : "";
  if (!objective || objective.length > 4_000) {
    throw new SubagentRequestError("分工计划需要 1 至 4000 字的 objective");
  }
  const dispatch = raw.dispatch === undefined || raw.dispatch === "all" ? undefined : raw.dispatch;
  if (dispatch !== undefined && dispatch !== "async") {
    throw new SubagentRequestError("dispatch 只能是 all 或 async");
  }
  const list = raw.tasks ?? raw.assignments;
  if (!Array.isArray(list) || !list.length) {
    throw new SubagentRequestError("分工计划需要至少一个子任务（tasks）");
  }
  if (list.length > MAX_DELEGATION_ASSIGNMENTS) {
    throw new SubagentRequestError(`单次分工计划最多包含 ${MAX_DELEGATION_ASSIGNMENTS} 个子任务`);
  }

  const rawEntries = list.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new SubagentRequestError("子任务参数必须是对象");
    }
    const { id, taskKey, dependsOn = [], dependsOnIds = [], ...rest } = item as Record<string, unknown>;
    const key = String(id ?? taskKey ?? `t${index + 1}`).trim();
    if (!VALID_ID.test(key)) {
      throw new SubagentRequestError(`子任务标识 ${key} 无效：须为 1 至 64 位字母、数字、下划线或短横线`);
    }
    if (!Array.isArray(dependsOn) || !dependsOn.every((dep) => typeof dep === "string" && dep.trim())) {
      throw new SubagentRequestError("dependsOn 必须是字符串数组");
    }
    if (!Array.isArray(dependsOnIds) || !dependsOnIds.every((dep) => typeof dep === "string" && dep.trim())) {
      throw new SubagentRequestError("dependsOnIds 必须是字符串数组");
    }
    const allDeps = Array.from(new Set([...dependsOn, ...dependsOnIds].map((dep) => dep.trim())));
    if (allDeps.length > 16) {
      throw new SubagentRequestError(`子任务「${key}」直接依赖最多 16 项`);
    }
    return { key, deps: allDeps, contract: parseTaskContract(rest, options) };
  });

  const byKey = new Map<string, number>();
  rawEntries.forEach(({ key }, index) => {
    if (byKey.has(key)) throw new SubagentRequestError(`子任务标识 ${key} 重复`);
    byKey.set(key, index);
  });

  const downstream: number[][] = rawEntries.map(() => []);
  const dependencies: number[][] = rawEntries.map(() => []);
  const external: string[][] = rawEntries.map(() => []);

  for (let i = 0; i < rawEntries.length; i++) {
    const { key, deps } = rawEntries[i];
    for (const dep of deps) {
      const localIndex = byKey.get(dep);
      if (localIndex !== undefined) {
        if (localIndex === i) throw new SubagentRequestError(`子任务 ${key} 不能依赖自身`);
        dependencies[i].push(localIndex);
        downstream[localIndex].push(i);
      } else if (VALID_ID.test(dep) || UUID_PATTERN.test(dep)) {
        external[i].push(dep);
      } else {
        throw new SubagentRequestError(`dependsOn 引用了无效标识：${dep}`);
      }
    }
  }

  const outstanding = dependencies.map((items) => items.length);
  const order = rawEntries.flatMap((_, index) => (outstanding[index] === 0 ? [index] : []));
  for (let i = 0; i < order.length; i++) {
    for (const next of downstream[order[i]]) {
      if (--outstanding[next] === 0) order.push(next);
    }
  }
  if (order.length !== rawEntries.length) {
    throw new SubagentRequestError("分工存在循环依赖，请检查 id 和 dependsOn");
  }

  return {
    objective,
    dispatch,
    tasks: rawEntries.map((entry) => entry.contract),
    taskKeys: rawEntries.map((entry) => entry.key),
    dependencies,
    external,
    order,
  };
}

export class PlanCompiler {
  static compile<T>(
    input: Record<string, unknown>,
    disabled: Record<string, string>,
    resolve: (id: string) => T,
    options?: { defaultAccess?: SubagentAccess },
  ) {
    if (disabled.delegate_tasks) throw new SubagentRequestError("当前运行已禁用任务分工", 403);
    const plan = parseDelegationPlan(input, options);
    if (plan.dispatch === "async" && disabled.manage_agents) {
      throw new SubagentRequestError("异步任务管理已禁用", 403);
    }
    const external = plan.external.map((ids) => ids.map(resolve));
    const readOnly = plan.tasks.every((t) => t.access !== "workspace");
    return { plan, external, readOnly };
  }
}
