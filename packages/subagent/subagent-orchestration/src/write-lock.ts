import path from "node:path";
import type { TaskOwner, TaskRecord } from "../../subagent-recovery/src/ownership-claim";
import type { RunningTask } from "../../subagent-recovery/src/runtime-types";
import { SubagentRequestError } from "../../subagent-contract/src/task-contract";

/** 锁以工作区相对路径比较，先折叠等价路径，再沿用项目的跨平台大小写规则。 */
export const pathKey = (filePath: string) => {
  const normalized = path.posix.normalize(filePath.replace(/\\/g, "/"));
  const key = normalized === "/" ? normalized : normalized.replace(/\/$/, "");
  return process.platform === "linux" ? key : key.toLowerCase();
};

const ownerKey = (owner: TaskOwner) => `${owner.userId}\0${owner.sessionId}`;

export interface PreparedWriteTarget {
  created: boolean;
  record: Pick<TaskRecord, "id">;
  scope: { writablePaths: readonly string[] };
}

/**
 * 主对话与子任务之间的双向文件写入冲突协调器。
 *
 * 维护主循环正在执行的单文件/目录级联写占位（exact / tree 引用计数），并与运行中的子任务独占路径
 * 以及同批 DAG 依赖的传递闭包交叉校验，保证“主检查子”和“子检查主”在目录级联上严格对称。
 */
export class WriteLockCoordinator {
  private readonly parentWrites = new Map<string, Map<string, { exact: number; tree: number }>>();

  constructor(private readonly pendingReviews: (owner: TaskOwner) =>
    { id: string; name: string; writePaths: string[] }[] = () => []) {}

  /** 查询指定路径（或目录及其子文件）是否正被本会话的活跃子任务独占写入。 */
  activeWriteOwner(running: ReadonlyMap<string, RunningTask>, owner: TaskOwner, filePath: string, includeDescendants = false) {
    const target = pathKey(filePath);
    const prefix = target === "." ? "" : `${target.replace(/\/+$/, "")}/`;
    for (const [id, task] of running) {
      if (task.sessionId === owner.sessionId && task.userId === owner.userId &&
          task.writePaths.some((item) => {
            const owned = pathKey(item);
            return owned === target || (includeDescendants && (!prefix || owned.startsWith(prefix)));
          })) {
        return { id, name: task.name };
      }
    }
    for (const { id, name, writePaths } of this.pendingReviews(owner)) {
      if (writePaths.some((file) => pathKey(file) === target || (includeDescendants && pathKey(file).startsWith(prefix)))) {
        return { id, name };
      }
    }
    return undefined;
  }

  /** 主对话写入/删除/移动/解压文件前登记占位，完成后通过返回函数幂等释放；若子任务已独占则抛 409。 */
  trackParentWrite(running: ReadonlyMap<string, RunningTask>, owner: TaskOwner, filePath: string, includeDescendants = false) {
    const conflict = this.activeWriteOwner(running, owner, filePath, includeDescendants);
    if (conflict) throw new SubagentRequestError(`文件 ${filePath} 正由运行中的子任务「${conflict.name}」独占，请等待该子任务结束后再修改`, 409);
    const scope = ownerKey(owner);
    const key = pathKey(filePath);
    let counts = this.parentWrites.get(scope);
    if (!counts) { counts = new Map(); this.parentWrites.set(scope, counts); }
    const entry = counts.get(key) ?? { exact: 0, tree: 0 };
    if (includeDescendants) entry.tree++;
    else entry.exact++;
    counts.set(key, entry);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const map = this.parentWrites.get(scope);
      const current = map?.get(key);
      if (!map || !current) return;
      if (includeDescendants) current.tree = Math.max(0, current.tree - 1);
      else current.exact = Math.max(0, current.exact - 1);
      if (current.exact <= 0 && current.tree <= 0) map.delete(key);
      if (!map.size) this.parentWrites.delete(scope);
    };
  }

  /** 检查子任务目标文件是否命中主对话的精确文件占位或祖先目录级联占位（保证双向锁对称）。 */
  hasParentWriteConflict(owner: TaskOwner, filePath: string) {
    const activeParent = this.parentWrites.get(ownerKey(owner));
    if (!activeParent?.size) return false;
    const target = pathKey(filePath);
    for (const [held, counts] of activeParent) {
      if (held === target && (counts.exact > 0 || counts.tree > 0)) return true;
      if (counts.tree > 0) {
        if (held === "." || target.startsWith(`${held.replace(/\/+$/, "")}/`)) return true;
      }
    }
    return false;
  }

  /**
   * 预留同会话的写入目标。整批校验通过才启动，等待上游期间也保留目标归属。
   * - 与正在运行的其他子任务或主对话正在写入的文件/父目录冲突时一律拒绝（409）。
   * - 同批内部若有明确 DAG 先后依赖（A 完成结算后 B 才启动），允许 B 接力修改 A 的同一文件；无依赖关系的并发分支禁止共享写目标。
   */
  checkBatchWrites<T extends PreparedWriteTarget>(
    running: ReadonlyMap<string, RunningTask>,
    owner: TaskOwner,
    prepared: T[],
    dependencies?: readonly (readonly number[])[],
  ): T[] {
    const runningOwner = new Map<string, string>();
    if (prepared.some((item) => item.created && item.scope.writablePaths.length)) {
      for (const { id, writePaths } of this.pendingReviews(owner)) {
        for (const path of writePaths) runningOwner.set(pathKey(path), id);
      }
    }
    for (const [id, task] of running) {
      if (task.sessionId === owner.sessionId && task.userId === owner.userId) {
        for (const path of task.writePaths) runningOwner.set(pathKey(path), id);
      }
    }
    // 计算同批依赖的传递闭包，用于判断两个任务是否严格有序（绝不会并发执行）。
    const ancestors = prepared.map(() => new Set<number>());
    if (dependencies?.length === prepared.length) {
      const collect = (index: number, seen = new Set<number>()): Set<number> => {
        if (seen.has(index)) return ancestors[index];
        seen.add(index);
        for (const up of dependencies[index] ?? []) {
          ancestors[index].add(up);
          for (const older of collect(up, seen)) ancestors[index].add(older);
        }
        return ancestors[index];
      };
      for (let i = 0; i < prepared.length; i++) collect(i);
    }
    const batchWriters = new Map<string, number[]>();
    for (const [index, { created, record, scope }] of prepared.entries()) {
      if (!created) continue;
      for (const path of scope.writablePaths) {
        const k = pathKey(path);
        if (this.hasParentWriteConflict(owner, path)) throw new SubagentRequestError(`文件 ${path} 正由主对话写入，请稍后重试`, 409);
        const other = runningOwner.get(k);
        if (other && other !== record.id) throw new SubagentRequestError(`文件 ${path} 已分配给另一子任务`, 409);
        const peers = batchWriters.get(k) ?? [];
        for (const peerIndex of peers) {
          const ordered = ancestors[index].has(peerIndex) || ancestors[peerIndex].has(index);
          if (!ordered) throw new SubagentRequestError(`文件 ${path} 已分配给另一子任务`, 409);
        }
        peers.push(index);
        batchWriters.set(k, peers);
      }
    }
    return prepared;
  }
}
