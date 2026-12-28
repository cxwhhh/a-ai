/**
 * 将同一次 delegate_tasks 调用的参数列表与实时线程列表做精确一对一配对：
 * 1. 按 createdAt 升序整理线程，消除列表倒序返回造成的索引错配；
 * 2. 严格维护 usedIds，绝不把两个不同任务卡片绑定到同一条线程；
 * 3. 先按 taskKey / 显式 name 精确绑定，再把未命中任务按升序顺序配给剩余未使用线程；
 * 4. 展示名称优先保留参数中的显式 name，防止被其他线程名覆盖。
 */

export interface DelegationTaskArg {
  keyId: string;
  rawName: string;
  displayName: string;
  rawTask: string;
}

export interface DelegationThreadRef {
  id: string;
  name: string;
  taskKey?: string;
  createdAt?: number;
  status: string;
  awaitingApproval?: boolean;
  writtenPaths?: readonly string[];
  artifactIds?: readonly string[];
}

export function matchDelegationThreads<T extends DelegationThreadRef>(
  tasks: readonly DelegationTaskArg[],
  sameCallThreads: readonly T[],
): { task: DelegationTaskArg; matched?: T; name: string }[] {
  const ordered = sameCallThreads
    .map((thread, origIdx) => ({ thread, origIdx }))
    .sort((a, b) => {
      const ta = a.thread.createdAt ?? Number.MAX_SAFE_INTEGER;
      const tb = b.thread.createdAt ?? Number.MAX_SAFE_INTEGER;
      return ta !== tb ? ta - tb : a.origIdx - b.origIdx;
    })
    .map((item) => item.thread);

  const usedIds = new Set<string>();
  const matches: (T | undefined)[] = new Array(tasks.length).fill(undefined);

  // 第 1 遍：按 taskKey / 显式名称 / 推导名称做精确唯一匹配
  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i];
    const exact =
      ordered.find((th) => !usedIds.has(th.id) && th.taskKey && th.taskKey === t.keyId) ??
      (t.rawName ? ordered.find((th) => !usedIds.has(th.id) && th.name === t.rawName) : undefined) ??
      ordered.find((th) => !usedIds.has(th.id) && th.name === t.displayName);
    if (exact) {
      usedIds.add(exact.id);
      matches[i] = exact;
    }
  }

  // 第 2 遍：仅对仍未命中的任务按升序顺序分配剩余未使用的线程
  let cursor = 0;
  for (let i = 0; i < tasks.length; i++) {
    if (matches[i]) continue;
    while (cursor < ordered.length && usedIds.has(ordered[cursor].id)) cursor++;
    if (cursor < ordered.length) {
      usedIds.add(ordered[cursor].id);
      matches[i] = ordered[cursor];
      cursor++;
    }
  }

  return tasks.map((task, i) => {
    const matched = matches[i];
    return {
      task,
      matched,
      name: task.rawName || matched?.name || task.displayName,
    };
  });
}
