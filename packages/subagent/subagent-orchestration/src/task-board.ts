import type { TaskOwner, TaskRecord } from "../../subagent-recovery/src/ownership-claim";
import { SubagentRequestError } from "../../subagent-contract/src/task-contract";

type Handle = { record: TaskRecord; finished: Promise<TaskRecord> };
type Entry = Handle & {
  settled: boolean;
  failed: boolean;
  read: boolean;
};

function check(ok: unknown, detail: string): asserts ok {
  if (!ok) throw new SubagentRequestError(detail);
}

/**
 * 极简异步任务板（V2）：
 * 仅保留本轮 async 句柄跟踪、status/wait（all/any）与收尾 drain；
 * 移除频道信箱、阶段抢跑、备用切换、动态改边与编码/测试硬握手状态机。
 */
export class TaskBoard {
  private readonly entries = new Map<string, Entry>();
  private readonly listeners = new Set<() => void>();
  private owner?: TaskOwner;

  bind({ userId, sessionId }: TaskOwner) {
    this.owner ??= { userId, sessionId };
    check(this.owner.userId === userId && this.owner.sessionId === sessionId, "不能跨用户或会话使用异步任务句柄");
  }

  get ids() { return [...this.entries.keys()]; }
  get unread() { return this.ids.filter((id) => !this.entry(id).read); }
  has(id: string) { return this.entries.has(id); }

  /** 真实 UUID 优先，其次按本轮唯一短标识（id/taskKey）解析。 */
  resolveId(id: string) {
    if (this.has(id) || /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) return id;
    const matches = this.ids.filter((key) => this.entry(key).record.assignment?.key === id);
    check(matches.length < 2, "多个批次使用了相同任务标识，请改用完整 taskId");
    return matches[0] ?? id;
  }

  upstream(id: string): Handle {
    const resolved = this.resolveId(id);
    const item = this.entries.get(resolved);
    if (!item) throw new SubagentRequestError(`找不到本轮异步上游任务：${id}`, 404);
    return item;
  }

  attach(handle: Handle) {
    const id = handle.record.id;
    if (this.has(id)) return;
    const entry: Entry = { ...handle, settled: false, failed: false, read: false };
    this.entries.set(id, entry);
    const finish = (record: TaskRecord, failed: boolean) => {
      entry.record = record;
      entry.failed = failed;
      entry.settled = true;
      this.notify();
    };
    if (handle.record.status !== "queued" && handle.record.status !== "running") finish(handle.record, false);
    else void handle.finished.then((record) => finish(record, false), () => finish(entry.record, true));
  }

  changed(id: string) {
    if (this.entries.has(id)) this.notify();
  }

  private entry(id: string) {
    const item = this.entries.get(id);
    if (!item) throw new SubagentRequestError(`找不到本轮异步任务：${id}`, 404);
    return item;
  }

  private notify() {
    for (const callback of [...this.listeners]) callback();
  }

  private until(ready: () => boolean, ms: number, signal: AbortSignal) {
    signal.throwIfAborted();
    if (ready()) return Promise.resolve(true);
    return new Promise<boolean>((resolve, reject) => {
      const done = (met: boolean) => {
        this.listeners.delete(wake);
        signal.removeEventListener("abort", abort);
        clearTimeout(timer);
        if (signal.aborted) reject(signal.reason);
        else resolve(met);
      };
      const abort = () => done(false);
      const wake = () => { if (ready()) done(true); };
      const timer = setTimeout(() => done(false), ms);
      this.listeners.add(wake);
      signal.addEventListener("abort", abort, { once: true });
    });
  }

  /** 父轮收尾前汇聚尚未读取的异步分支结果。 */
  async drain() {
    const items = this.unread.map((id) => this.entry(id));
    if (!items.length) return [];
    await Promise.allSettled(items.map((e) => e.finished));
    return items.filter((item) => item.settled).map((item) => {
      item.read = true;
      const { id, status, result } = item.record;
      return {
        taskId: id,
        status: item.failed ? "failed" : status,
        summary: result?.summary.slice(0, 2_000),
        writtenPaths: result?.writtenPaths,
        artifactIds: result?.artifactIds,
        unresolved: result?.unresolved.slice(0, 5),
      };
    });
  }

  /** 支持 status / wait（all | any）。超时只结束本次等待，不取消运行中任务。 */
  async inspect(ids: string[], args: Record<string, unknown>, signal: AbortSignal) {
    const items = ids.map((id) => this.entry(id));
    const mode = args.mode === undefined ? "all" : args.mode;
    const timeoutMs = args.timeoutMs === undefined ? 30_000 : args.timeoutMs;
    check(mode === "all" || mode === "any", "wait 的 mode 只能是 all 或 any");
    check(typeof timeoutMs === "number" && Number.isSafeInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= 120_000,
      "timeoutMs 必须是 1 至 120000 之间的整数（毫秒）");
    const ready = () => mode === "all" ? items.every((e) => e.settled) : items.some((e) => e.settled);
    const satisfied = args.action === "wait" ? await this.until(ready, timeoutMs, signal) : ready();
    const results = items.map((item) => {
      if (item.settled) item.read = true;
      return { record: item.record, failed: item.failed };
    });
    return {
      outcome: satisfied ? "satisfied" : args.action === "wait" ? "timeout" : "pending",
      results,
    };
  }
}
