import { SubagentRequestError, taskWriteScope, type TaskContract } from "../../subagent-contract/src/task-contract";
import { MAX_TASK_TIMEOUT_MS, budgetLimits, normalizeAccess } from "../../subagent-contract/src/role-budget";
import { TaskBoard } from "./task-board";

/** V2 极简准入：默认仅允许一层委派（maxDepth=0）；项目一等公民工作线程允许 maxDepth=1（最多二级派生）。 */
export function admitDelegation(task: TaskContract, disabled: Record<string, string>, contextWindow: number, depth = 0, maxDepth = 0) {
  if (disabled.delegate_tasks) throw new SubagentRequestError("当前运行已禁用子 Agent", 403);
  if (depth > maxDepth) throw new SubagentRequestError("子 Agent 无权再次委派", 403);
  const access = task.access ?? normalizeAccess(task.role, Boolean(taskWriteScope(task)?.length));
  return {
    access,
    limits: budgetLimits(access, task.budget ?? {}, contextWindow),
  };
}

export { MAX_DELEGATION_ASSIGNMENTS, parseDelegationPlan } from "./plan-compiler";

/** 一轮共享委派截止时间。派出第一项时开始计时，后续委派沿用同一截止时间。 */
export class ParentDelegation {
  readonly board = new TaskBoard();
  private readonly lifetime = new AbortController();
  private readonly pending = new Set<Promise<unknown>>();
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

  async close() {
    clearTimeout(this.deadline);
    this.lifetime.abort();
    await Promise.allSettled([...this.pending]);
  }
}
