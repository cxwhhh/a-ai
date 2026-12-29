"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SubagentThread, TaskRecord } from "../../../subagent/subagent-recovery/src/ownership-claim";
import type { PendingApproval } from "./live";
import { api } from "./client";

export interface SubagentApprovalItem {
  taskId: string;
  taskName: string;
  approval: PendingApproval;
}

const isActiveStatus = (status: SubagentThread["status"]) => status === "queued" || status === "running";

/** 统一会话级子 Agent Store：合并原来散落在悬停预览、OutputsCard、线程列表与任务列表的独立轮询，消除状态撕裂。 */
export function useSubagentSession(sessionId: string, options: { enabled: boolean; active: boolean; streaming: boolean }) {
  const { enabled, active, streaming } = options;
  const [recent, setRecent] = useState<SubagentThread[]>([]);
  const [older, setOlder] = useState<SubagentThread[]>([]);
  const [recentNext, setRecentNext] = useState<string | undefined>();
  const [olderNext, setOlderNext] = useState<string | undefined>();
  const [loadedOlder, setLoadedOlder] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState("");
  const [tick, setTick] = useState(0);

  const olderAbort = useRef<AbortController | null>(null);
  const sessionRef = useRef(sessionId);
  sessionRef.current = sessionId;

  // 切换会话时重置所有分页和错误状态，并取消未完成的旧分页请求。
  useEffect(() => {
    olderAbort.current?.abort();
    olderAbort.current = null;
    setRecent([]);
    setOlder([]);
    setRecentNext(undefined);
    setOlderNext(undefined);
    setLoadedOlder(false);
    setLoaded(false);
    setLoadingOlder(false);
    setError("");
  }, [sessionId]);

  const threads = useMemo(() => {
    const merged = new Map<string, SubagentThread>();
    for (const item of older) merged.set(item.id, item);
    for (const item of recent) merged.set(item.id, item);
    return [...merged.values()].sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
  }, [older, recent]);

  const hasActive = useMemo(() => threads.some((item) => isActiveStatus(item.status)), [threads]);

  // 单条自适应同步循环：活跃/流式时 1.5s，面板开启时 6s，完全空闲且收起时暂停轮询。
  useEffect(() => {
    if (!sessionId || !enabled) return;
    const shouldPoll = streaming || hasActive || active;
    if (!shouldPoll && loaded) return;

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expectedSession = sessionId;

    async function load() {
      try {
        const data = await api.subagentThreads(expectedSession, controller.signal);
        if (controller.signal.aborted || sessionRef.current !== expectedSession) return;
        setRecent(data.tasks);
        setRecentNext(data.nextBefore);
        setLoaded(true);
        setError("");
        const nextActive = data.tasks.some((item) => isActiveStatus(item.status));
        if (streaming || nextActive) {
          timer = setTimeout(load, 1500);
        } else if (active) {
          timer = setTimeout(load, 6000);
        }
      } catch (err) {
        if (controller.signal.aborted || sessionRef.current !== expectedSession) return;
        setLoaded(true);
        setError(err instanceof Error ? err.message : "无法读取子 Agent 线程");
        if (streaming || active) {
          timer = setTimeout(load, 4000);
        }
      }
    }

    void load();
    return () => {
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [sessionId, enabled, active, streaming, hasActive, tick]); // eslint-disable-line react-hooks/exhaustive-deps

  const refresh = useCallback(() => {
    setTick((n) => n + 1);
  }, []);

  const cursor = loadedOlder ? olderNext : recentNext;

  const loadOlder = useCallback(async () => {
    if (!sessionId || !cursor || loadingOlder) return;
    olderAbort.current?.abort();
    const controller = new AbortController();
    olderAbort.current = controller;
    const expectedSession = sessionId;
    setLoadingOlder(true);
    setError("");
    try {
      const data = await api.subagentThreads(expectedSession, controller.signal, cursor);
      if (controller.signal.aborted || sessionRef.current !== expectedSession) return;
      setOlder((items) => {
        const map = new Map(items.map((item) => [item.id, item]));
        for (const item of data.tasks) map.set(item.id, item);
        return [...map.values()];
      });
      setOlderNext(data.nextBefore);
      setLoadedOlder(true);
    } catch (err) {
      if (!controller.signal.aborted && sessionRef.current === expectedSession) {
        setError(err instanceof Error ? err.message : "无法读取更早的子 Agent");
      }
    } finally {
      if (olderAbort.current === controller) olderAbort.current = null;
      if (!controller.signal.aborted && sessionRef.current === expectedSession) setLoadingOlder(false);
    }
  }, [sessionId, cursor, loadingOlder]);

  // 详情页更新任务状态后即时回写到 Master 列表，避免等待下一轮拉取产生瞬时不一致。
  // 若待回写字段与列表当前项完全一致，返回原数组引用，避免无意义触发整页重渲染。
  const syncTask = useCallback((record: TaskRecord) => {
    if (record.sessionId !== sessionRef.current) return;
    const sameValue = (a: unknown, b: unknown) => (
      a === b || (a != null && b != null && JSON.stringify(a) === JSON.stringify(b))
    );
    const applyPatch = (items: SubagentThread[]): SubagentThread[] => {
      let changed = false;
      const next = items.map((item) => {
        if (item.id !== record.id) return item;
        const tokens = record.progress.inputTokens + record.progress.outputTokens;
        const awaitingApproval = Boolean(record.pendingApproval);
        const workflow = record.workflow ?? item.workflow;
        const writeReviewPending = record.writeReviewPending ?? item.writeReviewPending;
        if (
          item.status === record.status &&
          item.chatActive === record.chatActive &&
          item.updatedAt === record.updatedAt &&
          item.tokens === tokens &&
          item.estimated === record.progress.estimated &&
          item.awaitingApproval === awaitingApproval &&
          sameValue(item.pendingApproval, record.pendingApproval) &&
          sameValue(item.workflow, workflow) &&
          sameValue(item.writeReviewPending, writeReviewPending)
        ) {
          return item;
        }
        changed = true;
        return {
          ...item,
          status: record.status,
          chatActive: record.chatActive,
          updatedAt: record.updatedAt,
          tokens,
          estimated: record.progress.estimated,
          awaitingApproval,
          pendingApproval: record.pendingApproval,
          // 操作回执可能省略工作流视图，详情刷新时再用完整快照替换。
          workflow,
          writeReviewPending,
        };
      });
      return changed ? next : items;
    };
    setRecent(applyPatch);
    setOlder(applyPatch);
  }, []);

  const activeCount = useMemo(() => threads.filter((item) => isActiveStatus(item.status)).length, [threads]);

  const pendingApprovals = useMemo<SubagentApprovalItem[]>(() => (
    threads.flatMap((thread) => thread.pendingApproval
      ? [{ taskId: thread.id, taskName: thread.name, approval: thread.pendingApproval }]
      : [])
  ), [threads]);

  return {
    threads,
    hasMore: Boolean(cursor),
    loading: enabled && Boolean(sessionId) && !loaded,
    loadingOlder,
    error,
    activeCount,
    pendingApprovals,
    refresh,
    loadOlder,
    syncTask,
  };
}
