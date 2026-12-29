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

function pathsOverlap(held: string, target: string, heldIsTree: boolean, targetIsTree: boolean): boolean {
  if (held === target) return true;
  if (heldIsTree && (held === "." || target.startsWith(`${held.replace(/\/+$/, "")}/`))) return true;
  if (targetIsTree && (target === "." || held.startsWith(`${target.replace(/\/+$/, "")}/`))) return true;
  return false;
}

/** 沿 parentTaskId 向上回溯判断 candidateId 是否为直系祖先任务（带 visited 防止异常环路）。 */
function isAncestorTask(
  running: ReadonlyMap<string, RunningTask>,
  candidateId: string,
  startParentId: string | undefined,
): boolean {
  const visited = new Set<string>();
  let current = startParentId;
  while (current && !visited.has(current)) {
    if (current === candidateId) return true;
    visited.add(current);
    current = running.get(current)?.parentTaskId;
  }
  return false;
}

export interface PreparedWriteTarget {
  created: boolean;
  record: Pick<TaskRecord, "id">;
  scope: { writablePaths: readonly string[] };
}

/**
 * 主对话与子任务之间的双向文件写入冲突协调器：
 * - 启动期对显式声明的精确文件做静态冲突校验（允许 DAG 有序接力写同一文件）；
 * - 运行期支持动态写锁 acquireChildWrite（无需派发前预猜全部文件名），并与主对话 trackParentWrite 对称可见。
 */
export class WriteLockCoordinator {
  private readonly parentWrites = new Map<string, Map<string, { exact: number; tree: number }>>();
  private readonly dynamicLocks = new Map<string, { owner: string; taskId: string; name: string; key: string; tree: boolean }>();
  private lockSeq = 0;

  constructor(private readonly pendingReviews: (owner: TaskOwner) =>
    { id: string; name: string; writePaths: string[] }[] = () => []) {}

  /** 查询指定路径（或目录及其子文件）是否正被本会话的活跃子任务独占或动态写入。 */
  activeWriteOwner(running: ReadonlyMap<string, RunningTask>, owner: TaskOwner, filePath: string, includeDescendants = false) {
    const target = pathKey(filePath);
    const scope = ownerKey(owner);
    for (const [id, task] of running) {
      if (task.sessionId !== owner.sessionId || task.userId !== owner.userId) continue;
      if (task.writePaths.some((item) => pathsOverlap(pathKey(item), target, false, includeDescendants))) {
        return { id, name: task.name };
      }
    }
    for (const lock of this.dynamicLocks.values()) {
      if (lock.owner === scope && pathsOverlap(lock.key, target, lock.tree, includeDescendants)) {
        return { id: lock.taskId, name: lock.name };
      }
    }
    for (const { id, name, writePaths } of this.pendingReviews(owner)) {
      if (writePaths.some((file) => pathsOverlap(pathKey(file), target, false, includeDescendants))) {
        return { id, name };
      }
    }
    return undefined;
  }

  /** 主对话写入/删除/移动/解压文件前登记占位，完成后通过返回函数幂等释放；若子任务已独占则抛 409。 */
  trackParentWrite(running: ReadonlyMap<string, RunningTask>, owner: TaskOwner, filePath: string, includeDescendants = false) {
    const conflict = this.activeWriteOwner(running, owner, filePath, includeDescendants);
    if (conflict) throw new SubagentRequestError(`文件 ${filePath} 正由运行中的子任务「${conflict.name}」独占写入，请等待该子任务结束后再修改`, 409);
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

  /** 运行期动态申请子任务写锁；与主对话写占位或其他子任务动态/静态写锁冲突时抛 409。 */
  acquireChildWrite(
    running: ReadonlyMap<string, RunningTask>,
    owner: TaskOwner,
    taskId: string,
    taskName: string,
    filePath: string,
    includeDescendants = false,
  ): () => void {
    const scope = ownerKey(owner);
    const target = pathKey(filePath);
    if (this.hasParentWriteConflict(owner, filePath, includeDescendants)) {
      throw new SubagentRequestError(`文件 ${filePath} 正由主对话写入，请稍后重试`, 409);
    }
    const startParentId = running.get(taskId)?.parentTaskId;
    for (const [id, task] of running) {
      if (id === taskId || task.sessionId !== owner.sessionId || task.userId !== owner.userId) continue;
      // 二级子任务允许写入直系父任务静态声明的 writePaths，避免父任务自我阻塞；动态写锁仍保持互斥。
      if (isAncestorTask(running, id, startParentId)) continue;
      if (task.writePaths.some((item) => pathsOverlap(pathKey(item), target, false, includeDescendants))) {
        throw new SubagentRequestError(`文件 ${filePath} 已分配给运行中的子任务「${task.name}」`, 409);
      }
    }
    for (const lock of this.dynamicLocks.values()) {
      if (lock.owner === scope && lock.taskId !== taskId && pathsOverlap(lock.key, target, lock.tree, includeDescendants)) {
        throw new SubagentRequestError(`文件 ${filePath} 正被子任务「${lock.name}」写入，请勿并发覆盖`, 409);
      }
    }
    for (const { id, name, writePaths } of this.pendingReviews(owner)) {
      if (id !== taskId && writePaths.some((file) => pathsOverlap(pathKey(file), target, false, includeDescendants))) {
        throw new SubagentRequestError(`文件 ${filePath} 处于子任务「${name}」的待核验保护中`, 409);
      }
    }
    const lockId = `dyn:${++this.lockSeq}`;
    this.dynamicLocks.set(lockId, { owner: scope, taskId, name: taskName, key: target, tree: includeDescendants });
    const run = running.get(taskId);
    run?.activeWriteLocks?.add(lockId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.dynamicLocks.delete(lockId);
      run?.activeWriteLocks?.delete(lockId);
    };
  }

  /** 检查子任务目标文件/目录是否命中主对话的写占位。 */
  hasParentWriteConflict(owner: TaskOwner, filePath: string, includeDescendants = false) {
    const activeParent = this.parentWrites.get(ownerKey(owner));
    if (!activeParent?.size) return false;
    const target = pathKey(filePath);
    for (const [held, counts] of activeParent) {
      if (counts.exact > 0 && pathsOverlap(held, target, false, includeDescendants)) return true;
      if (counts.tree > 0 && pathsOverlap(held, target, true, includeDescendants)) return true;
    }
    return false;
  }

  /**
   * 预留显式声明的精确写入目标。
   * - 同批内部有明确 DAG 依赖（A 完成结算后 B 才启动）时允许接力修改同一文件；
   * - 无依赖并发分支禁止显式声明同一文件。
   */
  checkBatchWrites<T extends PreparedWriteTarget>(
    running: ReadonlyMap<string, RunningTask>,
    owner: TaskOwner,
    prepared: T[],
    dependencies?: readonly (readonly number[])[],
    parentTaskId?: string,
  ): T[] {
    const runningOwner = new Map<string, string>();
    if (prepared.some((item) => item.created && item.scope.writablePaths.length)) {
      for (const { id, writePaths } of this.pendingReviews(owner)) {
        for (const path of writePaths) runningOwner.set(pathKey(path), id);
      }
    }
    for (const [id, task] of running) {
      if (task.sessionId === owner.sessionId && task.userId === owner.userId) {
        if (id === parentTaskId || isAncestorTask(running, id, parentTaskId)) continue;
        for (const path of task.writePaths) runningOwner.set(pathKey(path), id);
      }
    }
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
