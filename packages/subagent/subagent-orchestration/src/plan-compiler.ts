import { createHash } from "node:crypto";
import { normalizeFactKey, parseTaskContract, SubagentRequestError } from "../../subagent-contract/src/task-contract";

/** 单次分工计划允许的最大子任务数（与中断恢复上限保持一致，防止幻觉一次性拉起上百并发流）。 */
export const MAX_DELEGATION_ASSIGNMENTS = 40;

/** 每次提交的计划独立校验。跨批上游在登记时从本轮句柄解析，事实归属仍由父轮统一检查。 */
export function parseDelegationPlan(raw: Record<string, unknown>) {
  for (const key of Object.keys(raw)) {
    if (!["objective", "reason", "synthesis", "assignments", "purpose", "dispatch", "backgroundWrites"].includes(key)) {
      throw new SubagentRequestError(`未知分工计划字段：${key}`);
    }
  }
  const { objective, reason = "按独立交付物分工", synthesis = "按目标归并已验收结果并列出缺口", assignments } = raw;
  // 只有明确声明分支通信时才自动选择本轮异步模式，绝不推导后台执行或写权限。
  const interactive = Array.isArray(assignments) && assignments.some(a => a?.channel !== undefined);
  const dispatch = raw.dispatch === undefined ? (interactive ? "async" : undefined) : raw.dispatch === "all" ? undefined : raw.dispatch;
  if (dispatch !== undefined && dispatch !== "async" && dispatch !== "background") throw new SubagentRequestError("无效的派发方式");
  if (raw.backgroundWrites !== undefined && (dispatch !== "background" || typeof raw.backgroundWrites !== "boolean")) {
    throw new SubagentRequestError("backgroundWrites 只用于后台计划");
  }
  if (typeof objective !== "string" || typeof reason !== "string" || typeof synthesis !== "string" ||
      [objective, reason, synthesis].some((text) => !text.trim() || text.length > 2_000)) {
    throw new SubagentRequestError("分工计划需要整体目标、分工理由和汇总方式");
  }
  if (!Array.isArray(assignments) || !assignments.length) {
    throw new SubagentRequestError("分工计划需要至少一个任务");
  }
  if (assignments.length > MAX_DELEGATION_ASSIGNMENTS) {
    throw new SubagentRequestError(`单次分工计划最多包含 ${MAX_DELEGATION_ASSIGNMENTS} 个子任务`);
  }
  const entries = assignments.map((assignment: unknown, index) => {
    if (!assignment || typeof assignment !== "object" || Array.isArray(assignment)) {
      throw new SubagentRequestError("子任务参数必须是对象");
    }
    const { taskKey = "t" + (index + 1), feedbackTo, requiredFactKeys, dependsOn, dependsOnIds = [], channel, priority = 0, startWhen, fallbackKey, ...contract } = assignment as Record<string, unknown>;
    // task 是唯一必需的业务描述。权限、指定键、显式空数组和非法值均交给原校验器。
    if (contract.role === undefined) contract.role = "research";
    const writer = contract.role === "implementation" || Array.isArray(contract.writePaths) && contract.writePaths.length > 0;
    if (typeof contract.task === "string") {
      const goal = contract.task.trim().slice(0, 440);
      if (contract.plan === undefined) contract.plan = [goal];
      if (contract.acceptance === undefined) contract.acceptance = ["用实际证据核验任务交付：" + goal];
      if (!writer && contract.factKeys === undefined) {
        const digest = createHash("sha256").update(contract.task.trim()).digest("hex").slice(0, 12);
        contract.factKeys = ["result:" + digest];
      }
    }
    if (typeof priority !== "number" || !Number.isInteger(priority) || priority < 0 || priority > 3) throw new SubagentRequestError("优先级必须为 0 至 3 的整数");
    if (startWhen !== undefined || fallbackKey !== undefined) {
      if (dispatch !== "async" || channel || writer || !Array.isArray(dependsOn) ||
        dependsOn.length !== 1 || !Array.isArray(dependsOnIds) || dependsOnIds.length ||
        (fallbackKey !== undefined && (!validTaskKey(fallbackKey) || startWhen !== undefined))) {
        throw new SubagentRequestError("阶段或备用分工需要一个批内上游，限无频道的异步只读任务");
      }
    }
    const stage = parseStage(startWhen);
    if (channel !== undefined && (dispatch !== "async" || !validTaskKey(channel) || !taskKey || taskKey === "parent")) {
      throw new SubagentRequestError("频道需要 async、有效频道名和独立 taskKey");
    }
    if (dispatch === "background" && writer && raw.backgroundWrites !== true) {
      throw new SubagentRequestError("后台写入需要显式声明 backgroundWrites 并通过审批", 403);
    }
    if (!Array.isArray(dependsOnIds) || (dependsOnIds.length && dispatch !== "async") ||
        !dependsOnIds.every(validTaskKey) || new Set(dependsOnIds).size !== dependsOnIds.length ||
        dependsOnIds.length + (Array.isArray(dependsOn) ? dependsOn.length : 0) > 8) throw new SubagentRequestError("跨批依赖仅限本轮 async，直接依赖合计最多 8 个");
    if (!validTaskKey(taskKey)) throw new SubagentRequestError("taskKey 必须是 1 至 64 位字母、数字、下划线或短横线");
    if (dependsOn !== undefined && (!Array.isArray(dependsOn) || dependsOn.length > 8 ||
        !dependsOn.every(validTaskKey) || new Set(dependsOn).size !== dependsOn.length)) {
      throw new SubagentRequestError("dependsOn 最多包含 8 个互不重复的有效 taskKey");
    }
    return { taskKey, feedbackTo, writer, requiredFactKeys, channel, priority, stage, fallbackKey, dependsOnIds: dependsOnIds as string[], dependsOn: [...((dependsOn ?? []) as string[])], contract: parseTaskContract(contract) };
  });
  const tasks = entries.map(({ contract }) => contract);

  const errors: string[] = [];
  for (const [index, task] of tasks.entries()) {
    const missing: string[] = [];
    if (!task.role) missing.push("role");
    if (!task.plan?.length) missing.push("plan");
    if (!task.acceptance?.length) missing.push("acceptance");
    if (!entries[index].writer && !task.factKeys?.length) missing.push("factKeys（只读任务不可显式留空）");
    if (missing.length) {
      const label = entries[index].taskKey ?? task.name ?? `#${index + 1}`;
      errors.push(`分工「${label}」缺少必填项（每项分工需要角色、步骤、验收项，只读角色还需负责的事实键）：${missing.join("、")}`);
    }
  }
  if (errors.length) throw new SubagentRequestError(errors.join("\n"));
  const keys = tasks.flatMap((task) => task.factKeys ?? []);
  if (new Set(keys).size !== keys.length || new Set(tasks.map(({ task }) => task.normalize("NFKC").replace(/\s+/g, "").toLowerCase())).size !== tasks.length) {
    throw new SubagentRequestError("同一主题或事实出现重复分工，请合并后明确唯一负责人", 409);
  }
  const requestKeys = tasks.flatMap(({ idempotencyKey }) => idempotencyKey ? [idempotencyKey] : []);
  if (new Set(requestKeys).size !== requestKeys.length) throw new SubagentRequestError("分工的幂等键必须互不相同", 409);
  const byKey = new Map<string, number>();
  entries.forEach(({ taskKey }, index) => {
    if (byKey.has(taskKey)) throw new SubagentRequestError(`分工标识 ${taskKey} 重复`);
    byKey.set(taskKey, index);
  });
  // 只推导精确文件的生产者，不解析自然语言猜测路径。显式依赖和阶段策略优先。
  for (const entry of entries) {
    if (entry.contract.role !== "review" || entry.dependsOnIds.length || entry.channel || entry.stage || entry.fallbackKey || entry.requiredFactKeys) continue;
    const inputs = [...(entry.contract.paths ?? []), ...(entry.contract.contextFiles ?? [])];
    for (const other of entries) {
      if (other !== entry && !entry.dependsOn.includes(other.taskKey) && other.contract.writePaths?.some(path => inputs.includes(path))) entry.dependsOn.push(other.taskKey);
    }
    if (entry.dependsOn.length > 8) throw new SubagentRequestError("审阅依赖超过 8 项，请拆分审阅");
  }
  const feedback = new Map<number, { peer: string; side: "code" | "test" }>();
  for (const [i, entry] of entries.entries()) {
    if (entry.feedbackTo === undefined) continue;
    const j = validTaskKey(entry.feedbackTo) ? byKey.get(entry.feedbackTo) : undefined;
    if (dispatch === "background" || j === undefined || j === i || [i, j].some(k => {
      const e = entries[k];
      return feedback.has(k) || e.contract.role !== "implementation" || e.channel || e.dependsOn.length ||
        e.dependsOnIds.length || e.taskKey === "parent" || !e.contract.writePaths?.length;
    })) throw new SubagentRequestError("feedbackTo 仅支持 all 或 async，必须指向同批独立编码任务，双方各自声明 writePaths，不设频道和前置依赖");
    feedback.set(i, { peer: entries[j].taskKey, side: "test" });
    feedback.set(j, { peer: entry.taskKey, side: "code" });
  }
  const downstream: number[][] = entries.map(() => []);
  const dependencies = entries.map(({ taskKey, dependsOn }, index) => dependsOn.map((key) => {
    const upstream = byKey.get(key);
    if (upstream === undefined) throw new SubagentRequestError(`dependsOn 引用了不存在的分工 ${key}`);
    if (upstream === index) throw new SubagentRequestError(`分工 ${taskKey} 不能依赖自身`);
    downstream[upstream].push(index);
    return upstream;
  }));
  // 从没有上游的任务开始编号。无法排入的分工形成了循环或依赖该循环，整批登记前即退回。
  const outstanding = dependencies.map((items) => items.length);
  const order = entries.flatMap((_, index) => outstanding[index] === 0 ? [index] : []);
  for (let i = 0; i < order.length; i++) {
    for (const next of downstream[order[i]]) {
      if (--outstanding[next] === 0) order.push(next);
    }
  }
  if (order.length !== tasks.length) throw new SubagentRequestError("分工存在循环依赖，请检查 taskKey 和 dependsOn");
  const scheduling = entries.map(({ priority, stage, fallbackKey }, i) => {
    const source = entries[dependencies[i][0]];
    if (stage) {
      const keys = stage.mode === "fact" ? source.contract.factKeys : source.contract.writePaths;
      if (!keys?.includes(stage.key) || source.stage) throw new SubagentRequestError("阶段输入未由直接上游声明或尚属临时版本");
    }
    if (typeof fallbackKey === "string") {
      const backup = byKey.get(fallbackKey);
      if (backup === undefined || backup === i || backup === dependencies[i][0] || dependencies[backup].length ||
          entries[backup].dependsOnIds.length || source.dependsOn.length || source.dependsOnIds.length ||
          entries[backup].writer || source.writer) {
        throw new SubagentRequestError("备用分支必须是不同的独立只读分工，不能跳过写入");
      }
    }
    // 事实选择器只缩小最终交接范围，不能提前启动，也不改变阶段、备用或协作的语义。
    const requested = entries[i].requiredFactKeys;
    let requiredFactKeys: string[] | undefined;
    if (requested !== undefined) {
      if (dispatch !== "async" || dependencies[i].length !== 1 || entries[i].dependsOnIds.length ||
        stage || fallbackKey || entries[i].channel || entries[i].writer ||
        source.writer || source.stage || source.channel || source.fallbackKey ||
        !Array.isArray(requested) || !requested.length || requested.length > 8 || !requested.every((key) => typeof key === "string")) {
        throw new SubagentRequestError("requiredFactKeys 需要一个批内只读上游，限无频道、无阶段或备用的异步只读分工");
      }
      requiredFactKeys = requested.map(normalizeFactKey).sort();
      if (new Set(requiredFactKeys).size !== requiredFactKeys.length || requiredFactKeys.some((key) => !source.contract.factKeys?.includes(key))) {
        throw new SubagentRequestError("requiredFactKeys 必须互异且由直接上游声明");
      }
    }
    return { priority, stage, feedback: feedback.get(i), requiredFactKeys, fallbackKey: fallbackKey as string | undefined };
  });
  return { objective: objective.trim(), reason: reason.trim(), synthesis: synthesis.trim(), tasks, dispatch: dispatch as "async" | "background" | undefined,
    scheduling, external: entries.map((entry) => entry.dependsOnIds), channels: entries.map((entry) => entry.channel),
    taskKeys: entries.map(({ taskKey }) => taskKey as string | undefined), dependencies, order };
}

function parseStage(value: unknown): { mode: "fact" | "artifact"; key: string } | undefined {
  if (value === undefined) return;
  if (value && typeof value === "object" && "mode" in value && "key" in value && Object.keys(value).length === 2 &&
    (value.mode === "fact" || value.mode === "artifact") && typeof value.key === "string" && value.key.trim()) {
    return { mode: value.mode, key: value.key };
  }
  throw new SubagentRequestError("startWhen 需要 mode 和 key");
}

function validTaskKey(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(value);
}


/** 批内解析与跨批引用先全部通过，登记、文件权限、预算和写序校验在随后同一事务完成。 */
export class PlanCompiler {
  static compile<T>(input: Record<string, unknown>, disabled: Record<string, string>, resolve: (id: string) => T) {
    if (disabled.delegate_tasks) throw new SubagentRequestError("当前运行已禁用任务分工", 403);
    const plan = parseDelegationPlan(input);
    if (plan.dispatch && disabled.manage_agents) throw new SubagentRequestError("异步任务管理已禁用", 403);
    if (disabled.agent_signal && (plan.channels.some(Boolean) || plan.scheduling.some(s => s.feedback))) throw new SubagentRequestError("分支通信已禁用", 403);
    const external = plan.external.map((ids) => ids.map(resolve));
    // 只读试点按整批选择，不能在同一计划中把写入分支交给另一台引擎。
    const readOnly = plan.dispatch !== "background" && plan.tasks.every((t) => t.role !== "implementation" && !t.writePaths?.length);
    return { plan, external, readOnly };
  }
}
