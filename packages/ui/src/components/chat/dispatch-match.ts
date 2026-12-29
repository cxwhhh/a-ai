import { toolStatus, type Artifact, type StoredMessage } from "../../../../protocol/src/lib/shared";
import { PLAN_MARK } from "../../../../protocol/src/plan";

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
  parentCallId?: string;
  createdAt?: number;
  status: string;
  awaitingApproval?: boolean;
  writtenPaths?: readonly string[];
  artifactIds?: readonly string[];
}

export interface InlineThreadRef {
  name: string;
  taskId?: string;
  status?: string;
}

/**
 * 语义比较两组行内线程引用（忽略数组引用本身），供 Markdown memo 判断是否需要重解析。
 */
export function sameThreadRefs(
  a?: readonly InlineThreadRef[],
  b?: readonly InlineThreadRef[],
): boolean {
  if (a === b) return true;
  if (!a?.length && !b?.length) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].name !== b[i].name || a[i].taskId !== b[i].taskId || a[i].status !== b[i].status) {
      return false;
    }
  }
  return true;
}

/**
 * 提取当前轮次（及本会话历史线程）可供正文行内点击跳转的线程引用清单：
 * 1. 先解析本轮 delegate_tasks 的回执 JSON（若已结算），优先取实时 thread 状态；
 * 2. 尚无回执时通过 matchDelegationThreads 对齐参数与实时线程列表；
 * 3. 再补合并本会话其余线程（支持后续轮次在汇总中回溯引用历史线程名）；
 * 4. 过滤空名与单字短名（length < 2），同名以本轮/最新记录优先去重。
 */
export function extractTurnThreadRefs(
  steps: readonly Pick<StoredMessage, "id" | "role" | "content" | "toolCalls" | "toolCallId">[],
  threads: readonly DelegationThreadRef[] = [],
  live = false,
): InlineThreadRef[] {
  const byName = new Map<string, InlineThreadRef>();
  const register = (rawName: unknown, taskId?: string, status?: string) => {
    const name = typeof rawName === "string" ? rawName.trim() : "";
    if (name.length < 2) return;
    if (!byName.has(name)) {
      byName.set(name, { name, ...(taskId ? { taskId } : {}), ...(status ? { status } : {}) });
    }
  };

  const results = new Map<string, Pick<StoredMessage, "content">>();
  for (const s of steps) {
    if (s.role === "tool" && s.toolCallId) results.set(s.toolCallId, s);
  }

  const parseJsonBlock = (text: string): Record<string, unknown> | null => {
    const m = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
    const raw = m ? m[1] : text;
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : null;
    } catch {
      return null;
    }
  };

  for (const a of steps) {
    if (a.role !== "assistant" || !a.toolCalls?.length) continue;
    for (const call of a.toolCalls) {
      if (call.name !== "delegate_tasks") continue;
      const parentCallId = `${a.id}:${call.id}`;
      const toolResult = results.get(call.id);
      const receipt = toolResult ? parseJsonBlock(toolResult.content) : null;
      const receiptResults = Array.isArray(receipt?.results) ? receipt.results as Record<string, unknown>[] : null;

      if (receiptResults?.length) {
        for (const r of receiptResults) {
          const taskId = typeof r.taskId === "string" ? r.taskId : undefined;
          const liveThread = taskId ? threads.find((t) => t.id === taskId) : undefined;
          const name = String(r.name || liveThread?.name || "").trim();
          const status = liveThread?.awaitingApproval
            ? "approval"
            : String(liveThread?.status ?? r.status ?? "completed");
          register(name, taskId, status);
        }
        continue;
      }

      try {
        const args = JSON.parse(call.arguments || "{}") as Record<string, unknown>;
        const list = Array.isArray(args.tasks) ? args.tasks : Array.isArray(args.assignments) ? args.assignments : [];
        const sameCallThreads = threads.filter((t) => t.parentCallId === parentCallId);
        const taskArgs = list.map((entry, idx) => {
          const rec = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
          const keyId = typeof rec.id === "string" ? rec.id : typeof rec.taskKey === "string" ? rec.taskKey : `t${idx + 1}`;
          const rawName = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : "";
          const rawTask = typeof rec.task === "string" ? rec.task.replace(/\s+/g, " ").trim() : "";
          const displayName = rawName || rawTask.split(/[。！？\n]/, 1)[0].trim().slice(0, 24) || `工作线程 ${idx + 1}`;
          return { keyId, rawName, displayName, rawTask };
        });
        for (const { matched, name } of matchDelegationThreads(taskArgs, sameCallThreads)) {
          const status = matched?.awaitingApproval ? "approval" : (matched?.status ?? (live ? "running" : "queued"));
          register(name, matched?.id, status);
        }
      } catch { /* 流式半截参数忽略 */ }
    }
  }

  for (const th of threads) {
    register(th.name, th.id, th.awaitingApproval ? "approval" : th.status);
  }

  return [...byName.values()];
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

export interface DelegationBrief {
  id: string;
  content: string;
}

/**
 * 提取项目总控台在调用 delegate_tasks 同一步输出的正文分工说明。
 * 仅用于项目主对话上浮展示，并配合 Trace 的 hiddenSayIds 避免折叠框内重复渲染。
 */
export function extractDelegationBriefs(
  steps: readonly Pick<StoredMessage, "id" | "role" | "content" | "toolCalls" | "drafts">[],
  planMark = PLAN_MARK,
): { briefs: DelegationBrief[]; briefIds: Set<string> } {
  const briefs: DelegationBrief[] = [];
  for (const s of steps) {
    if (s.role !== "assistant") continue;
    const callsDelegate = s.toolCalls?.some((c) => c.name === "delegate_tasks")
      || s.drafts?.some((d) => d.name === "delegate_tasks");
    if (!callsDelegate) continue;
    const text = s.content?.trim() ?? "";
    if (!text || text.startsWith(planMark)) continue;
    briefs.push({ id: s.id, content: text });
  }
  return { briefs, briefIds: new Set(briefs.map((b) => b.id)) };
}

/**
 * 汇总本轮由项目工作线程（含整合线程与二级派生）交付的最终产物，供项目主对话直接上浮预览卡片。
 * 沿用 outputs.ts 去重口径：同一 workspaceApp 仅保留最新修订；同轮已有部署应用时折叠同标题/同 HTML 的临时预览。
 */
export function extractTurnDeliverables(
  steps: readonly Pick<StoredMessage, "role" | "content" | "toolCallId" | "artifactId" | "artifactIds" | "status" | "isError">[],
  artifacts: readonly Artifact[],
): Artifact[] {
  const byId = new Map(artifacts.map((a) => [a.id, a]));
  const ids: string[] = [];
  const seen = new Set<string>();
  const addId = (id: unknown) => {
    if (typeof id !== "string" || !id || seen.has(id)) return;
    if (!byId.has(id)) return;
    seen.add(id);
    ids.push(id);
  };
  for (const step of steps) {
    if (step.role !== "tool") continue;
    if (toolStatus(step as StoredMessage) !== "ok") continue;
    addId(step.artifactId);
    for (const aid of step.artifactIds ?? []) addId(aid);
    const match = /```(?:json)?\s*([\s\S]*?)```/.exec(step.content ?? "");
    try {
      const parsed = JSON.parse(match ? match[1] : step.content ?? "") as { results?: unknown };
      if (!Array.isArray(parsed?.results)) continue;
      for (const item of parsed.results) {
        const list = (item as { artifactIds?: unknown } | null)?.artifactIds;
        if (Array.isArray(list)) for (const aid of list) addId(aid);
      }
    } catch { /* 非 JSON 工具回执忽略。 */ }
  }
  const picked = ids.map((id) => byId.get(id)!);
  const apps = new Set<string>();
  const latestApps: Artifact[] = [];
  for (let i = picked.length - 1; i >= 0; i--) {
    const a = picked[i];
    if (a.workspaceApp) {
      if (apps.has(a.workspaceApp.id)) continue;
      apps.add(a.workspaceApp.id);
    }
    latestApps.push(a);
  }
  latestApps.reverse();
  const deployedTitles = new Set(latestApps.filter((a) => a.workspaceApp).map((a) => a.title.trim()));
  const deployedHtml = new Set(latestApps.filter((a) => a.workspaceApp).map((a) => a.content.trim()).filter(Boolean));
  return latestApps.filter((a) => {
    if (a.workspaceApp || a.kind !== "html") return true;
    return !deployedTitles.has(a.title.trim()) && (!a.content.trim() || !deployedHtml.has(a.content.trim()));
  });
}
