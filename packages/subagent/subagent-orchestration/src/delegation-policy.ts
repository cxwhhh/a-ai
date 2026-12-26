import type { TaskRecord } from "../../subagent-recovery/src/ownership-claim";
import { SubagentRequestError, type TaskContract } from "../../subagent-contract/src/task-contract";
import { MAX_TASK_TIMEOUT_MS, ROLES, budgetLimits, EXECUTION_TOOLS } from "../../subagent-contract/src/role-budget";
import { TaskBoard } from "./task-board";

const WEB_ONLY_TOOLS = new Set(["web_search", "web_fetch"]);

/** 只接受顶层委派。默认沿用调研角色，声明的角色和额度由执行层最终裁决。 */
export function admitDelegation(task: TaskContract, disabled: Record<string, string>, contextWindow: number, depth = 0) {
  if (disabled.research) throw new SubagentRequestError("当前运行已禁用子 Agent", 403);
  if (depth !== 0) throw new SubagentRequestError("子 Agent 无权再次委派", 403);
  const role = task.role ?? "research";
  const definition = ROLES[role];
  const disallowed = task.tools?.filter((name) => !(definition.tools as readonly string[]).includes(name)) ?? [];
  if (disallowed.length) {
    // 返回具体越界工具、角色允许集合与修复建议，避免父模型在笼统 403 上盲改重试形成死循环。
    const label = task.name ? `子任务「${task.name}」` : "该子任务";
    const hints: string[] = [];
    if (role !== "implementation" && disallowed.some((name) => EXECUTION_TOOLS.has(name))) {
      hints.push(`若需写入或运行本地脚本，请改用 role="implementation" 并声明 writePaths；若只需只读分析，请移除写入/执行工具并由父 Agent 落盘。`);
    }
    if (role === "implementation" && disallowed.some((name) => WEB_ONLY_TOOLS.has(name))) {
      hints.push(`若需联网检索，请拆分为role="research" 分支，或移除联网工具 / 直接省略 tools。`);
    }
    if (!hints.length) hints.push("可直接省略 tools，由系统按当前角色与沙箱自动开放可用工具。");
    throw new SubagentRequestError(
      `${label}（role=${role}）请求的工具超出子 Agent 角色范围：${disallowed.join("、")}。该角色允许：${definition.tools.join("、")}。${hints.join("")}`,
      403,
    );
  }
  return { role, definition, limits: budgetLimits(role, task.budget ?? {}, contextWindow) };
}

// 对外保留原解析函数和上限，计划编译由独立模块承担。
export { MAX_DELEGATION_ASSIGNMENTS, parseDelegationPlan } from "./plan-compiler";

type ProposedTask = Pick<TaskRecord, "id" | "contract" | "assignment" | "dependencyIds">;

/** 只合并判断依据完全一致的独立只读分工。保留路径大小写、上下文顺序和验收要求，避免误判。 */
function workSignature({ contract: c, assignment, dependencyIds }: ProposedTask) {
  if (!c.factKeys?.length || c.role === "implementation" || c.writePaths?.length || assignment?.channel || dependencyIds?.length) return;
  const normalize = (s: string) => s.normalize("NFKC").trim().replace(/\s+/g, " ");
  return JSON.stringify([c.role, normalize(c.task), c.acceptance?.map(normalize), c.plan?.map(normalize),
    c.paths, c.hosts, c.contextMessages, c.contextFiles, c.contextArtifacts, assignment?.tools ?? c.tools]);
}

/** 同一父轮的只读调用先认领再执行。去重键由执行层按工具、参数和事实归属决定。 */
export class DelegatedLookups {
  private readonly owners = new Map<string, string>();

  claim(signature: string, taskId: string) {
    const owner = this.owners.get(signature);
    if (owner && owner !== taskId) return false;
    this.owners.set(signature, taskId);
    return true;
  }
}

/** 一轮共享委派截止时间。派出第一项时开始计时，后续委派沿用同一截止时间。 */
export class ParentDelegation {
  readonly board = new TaskBoard();
  private readonly signatures = new Map<string, string>();
  readonly lookups = new DelegatedLookups();
  private readonly owners = new Map<string, string>();
  private readonly lifetime = new AbortController();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly background = new Map<ParentDelegation, () => void>();
  private deadline?: ReturnType<typeof setTimeout>;

  constructor(private readonly timeoutMs = MAX_TASK_TIMEOUT_MS) {}

  get signal() { return this.lifetime.signal; }

  assertOpen() {
    if (this.signal.aborted) throw new SubagentRequestError("父轮已经结束，不能再委派子任务", 409);
  }

  track(finished: Promise<unknown>) {
    this.deadline ??= setTimeout(() => {
      this.lifetime.abort(new DOMException("父轮等待子任务达到时间上限", "TimeoutError"));
    }, this.timeoutMs).unref();
    this.pending.add(finished);
    const remove = () => { this.pending.delete(finished); };
    void finished.then(remove, remove);
  }

  /** 后台组独立计时。正常交付才移交给 Host，取消、异常或生成器提前关闭都要等清理。 */
  ownBackground(group: ParentDelegation, finished: Promise<unknown>[], handoff: () => void) {
    this.background.set(group, handoff);
    void Promise.allSettled(finished).then(() => {
      this.background.delete(group);
      return group.close();
    });
  }

  async close(detach = false) {
    clearTimeout(this.deadline);
    const transfer = detach && !this.signal.aborted;
    if (transfer) for (const handoff of this.background.values()) handoff();
    const children = transfer ? [] : [...this.background.keys()].map((group) => group.close());
    this.background.clear();
    this.lifetime.abort();
    await Promise.allSettled([...this.pending, ...children]);
  }

  validate(records: ProposedTask[], statusOf?: (id: string) => string | undefined) {
    const owners = new Map(this.owners);
    for (const { id, contract } of records) {
      for (const key of contract.factKeys ?? []) {
        const owner = owners.get(key);
        if (owner && owner !== id) {
          if (!this.owners.has(key)) throw new SubagentRequestError(`事实 ${key} 已分配给本轮的另一子任务，请合并同批重复分工`, 409);
          const status = statusOf?.(owner) ?? "unknown";
          const hint = this.board.has(owner)
            ? `用 manage_agents({"action":"status","taskIds":["${owner}"]}) 回读已核验事实`
            : "回读原委派回执中的已核验事实";
          const retry = status === "partial" || status === "timed-out" ? "。仍有缺口时，在后续轮次按恢复条件重试原任务" : "";
          throw new SubagentRequestError(`事实 ${key} 已分配给本轮的另一子任务 taskId=${owner} status=${status}，请${hint}，不要重复派发同名事实${retry}`, 409);
        }
        owners.set(key, id);
      }
    }
    // 只登记没有上游的独立任务，不额外保留历史消息或证据。
    const signatures = new Map(this.signatures);
    for (const task of records) {
      const signature = workSignature(task);
      if (!signature) continue;
      const existing = signatures.get(signature);
      if (existing && existing !== task.id) {
        throw new SubagentRequestError(`已有相同范围和验收要求的分工 taskId=${existing} status=${statusOf?.(existing) ?? "unknown"}，请回读已有结果或明确不同的任务目标，勿换键重派`, 409);
      }
      signatures.set(signature, task.id);
    }
  }

  assign(records: ProposedTask[]) {
    for (const record of records) {
      const signature = workSignature(record);
      if (signature) this.signatures.set(signature, record.id);
    }
    for (const { id, contract } of records) {
      for (const key of contract.factKeys ?? []) this.owners.set(key, id);
    }
  }
}
