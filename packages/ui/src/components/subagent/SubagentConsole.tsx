"use client";

import { useEffect, useMemo, useState } from "react";
import type { OutputItem, View } from "../../../../protocol/src/lib/outputs";
import { extOf, iconForExt } from "../../../../protocol/src/lib/outputs";
import type { SubagentThread, TaskRecord } from "../../../../subagent/subagent-recovery/src/ownership-claim";
import { api } from "../../lib/client";
import { cx } from "../../utils/cx";
import { FileTree } from "../outputs/FileTree";
import { KindIcon } from "../shared/KindIcon";
import { IChart, IChevron, IFolder, IPlus, IRetry, IStop, IThreads, IX } from "../shared/Icons";
import type { SessionContextSummary } from "../workspace/session-context";
import { formatSubagentStatus, subagentRoleLabels } from "./SubagentTasks";
import { ThreadName, type SubagentSelection } from "./SubagentThreads";
import "./SubagentConsole.css";

const isActive = (status: SubagentThread["status"]) => status === "queued" || status === "running";

export function statusTone(status: SubagentThread["status"], awaitingApproval?: boolean): "approval" | "active" | "ok" | "warn" | "err" | "muted" {
  if (awaitingApproval) return "approval";
  if (status === "running") return "active";
  if (status === "completed") return "ok";
  if (status === "partial" || status === "blocked") return "warn";
  if (status === "failed" || status === "timed-out" || status === "interrupted") return "err";
  return "muted";
}

function fmtCompactDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m ${s}s`;
}

function fmtCompactTokens(tokens: number): string {
  if (tokens < 1000) return `${tokens}`;
  if (tokens < 100_000) return `${(tokens / 1000).toFixed(1)}k`;
  return `${Math.round(tokens / 1000)}k`;
}

/** 文件和统计只切换管理页正文，打开具体线程、文件或草稿才交给工作台导航。 */
export function SubagentConsole(props: {
  sessionId: string;
  fileSessionId: string;
  threads: SubagentThread[];
  outputs: OutputItem[];
  changes: SessionContextSummary["changes"];
  refreshKey: string;
  loading: boolean;
  loadingOlder: boolean;
  hasMore: boolean;
  error: string;
  enabled: boolean;
  archived: boolean;
  onCreateSubagent(): void;
  onOpenView(view: View, title?: string, turnId?: string): void;
  onSelect(task: SubagentSelection): void;
  onLoadOlder(): void;
  onRefresh(): void;
  onSyncTask(record: TaskRecord): void;
}) {
  const { threads, outputs, changes, enabled, archived } = props;
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState("");
  // 同一次加载故障可能被轮询反复报告。恢复、换错或手动刷新后再允许提示。
  const [dismissedLoadError, setDismissedLoadError] = useState("");
  useEffect(() => { setDismissedLoadError(""); }, [props.error]);
  const alert = actionError || (props.error !== dismissedLoadError ? props.error : "");
  const [view, setView] = useState<"threads" | "files" | "stats">("threads");
  const [fileTab, setFileTab] = useState<"tree" | "outputs">("tree");
  const [treeRev, setTreeRev] = useState(0);

  const firstApproval = useMemo(() => threads.find((t) => t.awaitingApproval), [threads]);
  const approvalCount = useMemo(() => threads.filter((t) => t.awaitingApproval).length, [threads]);

  const stats = useMemo(() => {
    let runningCount = 0;
    let completedCount = 0;
    let totalTokens = 0;
    let estimated = false;
    let totalDuration = 0;
    let durationCount = 0;
    let totalSteps = 0;
    let totalTools = 0;
    for (const t of threads) {
      if (isActive(t.status)) runningCount++;
      if (t.status === "completed") completedCount++;
      totalTokens += t.tokens;
      estimated ||= t.estimated;
      if (t.metrics) {
        totalDuration += t.metrics.durationMs;
        durationCount++;
        totalSteps += t.metrics.modelCalls;
        totalTools += t.metrics.toolCalls;
      }
    }
    return {
      total: threads.length,
      runningCount,
      completedCount,
      totalTokens,
      estimated,
      totalDuration,
      avgDuration: durationCount ? totalDuration / durationCount : 0,
      totalSteps,
      totalTools,
    };
  }, [threads]);

  // 合并产出物与变更文件（去重），供总体文件管理「产出与变更」视图展示。
  const deliverableRows = useMemo(() => {
    const changeMap = new Map(changes.files.map((f) => [f.path, f]));
    const rows: { key: string; name: string; subtitle: string; ext: string; add?: number; del?: number; view: View; turnId?: string }[] = [];
    const seenPaths = new Set<string>();
    for (const o of outputs) {
      if (o.view.type === "file") {
        seenPaths.add(o.view.path);
        const ch = changeMap.get(o.view.path);
        rows.push({
          key: o.key,
          name: o.name.split(/[/\\]/).pop() || o.name,
          subtitle: o.view.path,
          ext: o.ext,
          add: ch?.add,
          del: ch?.del,
          view: o.view,
          turnId: o.turnId,
        });
      } else {
        rows.push({
          key: o.key,
          name: o.name,
          subtitle: "产出物",
          ext: o.ext,
          view: o.view,
          turnId: o.turnId,
        });
      }
    }
    for (const ch of changes.files) {
      if (seenPaths.has(ch.path)) continue;
      rows.push({
        key: `file:${ch.path}`,
        name: ch.path.split(/[/\\]/).pop() || ch.path,
        subtitle: ch.path,
        ext: extOf(ch.path),
        add: ch.add,
        del: ch.del,
        view: { type: "file", path: ch.path },
      });
    }
    return rows;
  }, [outputs, changes.files]);

  async function stopTask(task: SubagentThread) {
    if (!props.sessionId) return;
    setBusyId(task.id);
    setActionError("");
    try {
      await api.stopSubagentTask(props.sessionId, task.id);
      props.onRefresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "无法停止子任务");
    } finally {
      setBusyId(null);
    }
  }

  async function retryTask(task: SubagentThread) {
    if (!props.sessionId) return;
    setBusyId(task.id);
    setActionError("");
    try {
      const next = await api.submitSubagentTask(props.sessionId, { retryTaskId: task.id });
      props.onSyncTask(next);
      props.onRefresh();
      props.onSelect({ id: next.id, name: task.name });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "无法重试子任务");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className="subagent-console" aria-label="线程管理">
      <header className="sc-head">
        <div className="sc-head-title">
          {view === "threads" ? (
            <IThreads width={15} height={15} />
          ) : (
            <button type="button" className="icon-btn sc-back" title="返回线程列表" aria-label="返回线程列表"
              onClick={() => setView("threads")}>
              <IChevron width={15} height={15} />
            </button>
          )}
          <h2 className="ellipsis">{view === "files" ? "文件管理" : view === "stats" ? "统计数据" : "线程管理"}</h2>
          {view === "threads" && <span className="sc-count-pill tnum">{threads.length}</span>}
        </div>
        <div className="sc-head-actions">
          <button
            type="button"
            className="icon-btn"
            title="刷新线程状态"
            aria-label="刷新线程状态"
            onClick={() => { setDismissedLoadError(""); props.onRefresh(); setTreeRev((n) => n + 1); }}
          >
            <IRetry width={14} height={14} />
          </button>
          <button type="button" className={cx("icon-btn", view === "files" && "on")}
            title="文件管理" aria-label="文件管理" aria-pressed={view === "files"}
            onClick={() => setView(view === "files" ? "threads" : "files")}>
            <IFolder width={15} height={15} />
          </button>
          <button type="button" className={cx("icon-btn", view === "stats" && "on")}
            title="统计数据" aria-label="统计数据" aria-pressed={view === "stats"}
            onClick={() => setView(view === "stats" ? "threads" : "stats")}>
            <IChart width={15} height={15} />
          </button>
          <button type="button" className="icon-btn" title="新建线程" aria-label="新建线程"
            disabled={!enabled || archived}
            onClick={props.onCreateSubagent}
          >
            <IPlus width={14} height={14} />
          </button>
        </div>
      </header>

      <div className="sc-scroll" key={view}>
        {firstApproval && (
          <button type="button" className="sc-approval-banner"
            onClick={() => props.onSelect({ id: firstApproval.id, name: firstApproval.name })}>
            <i aria-hidden />
            <span className="ellipsis">
              {approvalCount > 1 ? `${approvalCount} 个线程正在等待审批` : `「${firstApproval.name}」等待审批`}
            </span>
            <b>去处理</b>
          </button>
        )}

        {alert && (
          <div className="panel-empty sc-error" role="alert">
            <span>{alert}</span>
            <button type="button" className="icon-btn" title="关闭错误提示" aria-label="关闭错误提示"
              onClick={() => actionError ? setActionError("") : setDismissedLoadError(props.error)}>
              <IX width={14} height={14} aria-hidden />
            </button>
          </div>
        )}

        {view === "stats" ? (
          <section className="sc-stats" aria-label="线程统计数据">
            <div className="sc-stat-card">
              <span className="sc-stat-label">线程总数</span>
              <strong className="sc-stat-value tnum">{stats.total}</strong>
              <span className="sc-stat-sub tnum">{stats.runningCount} 运行中 · {stats.completedCount} 已完成</span>
            </div>
            <div className="sc-stat-card">
              <span className="sc-stat-label">累计 Token</span>
              <strong className="sc-stat-value tnum">{stats.estimated ? "~" : ""}{fmtCompactTokens(stats.totalTokens)}</strong>
              <span className="sc-stat-sub tnum">{stats.totalSteps} 步 · {stats.totalTools} 次工具</span>
            </div>
            <div className="sc-stat-card">
              <span className="sc-stat-label">累计耗时</span>
              <strong className="sc-stat-value tnum">{stats.totalDuration ? fmtCompactDuration(stats.totalDuration) : "—"}</strong>
              <span className="sc-stat-sub tnum">{stats.avgDuration ? `平均 ${fmtCompactDuration(stats.avgDuration)}` : "暂无耗时"}</span>
            </div>
            <div className="sc-stat-card">
              <span className="sc-stat-label">文件与产出</span>
              <strong className="sc-stat-value tnum">{deliverableRows.length}</strong>
              <span className="sc-stat-sub tnum">
                <b className="sc-add">+{changes.totalAdd}</b>{" "}
                <b className="sc-del">-{changes.totalDel}</b>
              </span>
            </div>
          </section>
        ) : view === "files" ? (
          <section className="sc-files" aria-label="总体文件管理">
            <div className="seg text sc-file-seg" role="group" aria-label="文件视图切换">
              <button type="button" aria-pressed={fileTab === "tree"} className={fileTab === "tree" ? "on" : ""} onClick={() => setFileTab("tree")}>
                工作区文件
              </button>
              <button type="button" aria-pressed={fileTab === "outputs"} className={fileTab === "outputs" ? "on" : ""} onClick={() => setFileTab("outputs")}>
                产出与变更 ({deliverableRows.length})
              </button>
            </div>
            <div className="sc-files-body">
              {fileTab === "tree" ? (
                <FileTree
                  key={props.fileSessionId}
                  sessionId={props.fileSessionId}
                  refreshKey={`${props.refreshKey}:${treeRev}`}
                  onOpen={(p) => props.onOpenView({ type: "file", path: p }, p.split(/[/\\]/).pop() || p)}
                />
              ) : deliverableRows.length === 0 ? (
                <div className="panel-empty">暂无产出物或变更文件。</div>
              ) : (
                <div className="sc-file-list">
                  {deliverableRows.map((row) => (
                    <button
                      key={row.key}
                      type="button"
                      className="sc-file-row"
                      title={row.subtitle}
                      onClick={() => props.onOpenView(row.view, row.name, row.turnId)}
                    >
                      <KindIcon kind={iconForExt(row.ext)} />
                      <span className="sc-file-info">
                        <span className="sc-file-name ellipsis">{row.name}</span>
                        <span className="sc-file-sub ellipsis mono">{row.subtitle}</span>
                      </span>
                      {(row.add !== undefined || row.del !== undefined) && (
                        <span className="sc-file-stat tnum">
                          <b className="sc-add">+{row.add ?? 0}</b>
                          <b className="sc-del">-{row.del ?? 0}</b>
                        </span>
                      )}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </section>
        ) : (
          <section aria-label="线程列表">
            {!threads.length ? (
              <div className="sc-welcome">
                <span className="sc-welcome-ico"><IThreads width={20} height={20} aria-hidden /></span>
                <p className="sc-welcome-title">暂无工作线程</p>
                <p className="sc-welcome-sub">
                  {props.loading ? "正在读取线程…"
                    : "可点击右上角「+」直接发起独立线程，或在项目主对话中自动协同分派"}
                </p>
              </div>
            ) : (
              <ul className="sc-list subagent-thread-entries" data-layout="list">
                {threads.map((task) => {
                  const tone = statusTone(task.status, task.awaitingApproval);
                  const label = task.awaitingApproval ? "待审批" : task.writeReviewPending ? "待核验锁" : formatSubagentStatus(task.status, task.workflow);
                  const active = isActive(task.status);
                  const canRetry = enabled && !archived && !active && task.status !== "completed";
                  const busy = busyId === task.id;
                  const nested = (task.depth ?? 0) > 0;
                  return (
                    <li key={task.id} className={cx("subagent-thread-open sc-item", nested && "is-nested", `tone-${tone}`)}>
                      <button type="button" className="subagent-thread-entry-head sc-item-main" title={task.name}
                        onClick={() => props.onSelect({ id: task.id, name: task.name })}>
                        <ThreadName task={task} />
                        <span className="sc-item-meta">
                          {nested && <>
                            <span className="sc-nested-tag">二级 Subagent</span>
                            <span className="sc-meta-sep">·</span>
                          </>}
                          <span>{subagentRoleLabels[task.role] ?? task.role}</span>
                          <span className="sc-meta-sep">·</span>
                          <span className="tnum">{task.estimated ? "~" : ""}{fmtCompactTokens(task.tokens)} tok</span>
                          {task.metrics && <>
                            <span className="sc-meta-sep">·</span>
                            <span className="tnum">{fmtCompactDuration(task.metrics.durationMs)}</span>
                          </>}
                        </span>
                        <span className={cx("sc-status", `tone-${tone}`)}>
                          <i aria-hidden />
                          {label}
                        </span>
                      </button>
                      <div className="sc-item-actions">
                        {task.awaitingApproval && (
                          <button type="button" className="sc-link-action danger"
                            onClick={() => props.onSelect({ id: task.id, name: task.name })}>
                            审批
                          </button>
                        )}
                        {active && (
                          <button type="button" className="icon-btn" title="停止" aria-label={`停止 ${task.name}`}
                            disabled={busy} onClick={() => void stopTask(task)}>
                            <IStop width={12} height={12} />
                          </button>
                        )}
                        {canRetry && (
                          <button type="button" className="icon-btn" title={task.status === "interrupted" ? "恢复" : "重试"}
                            aria-label={`${task.status === "interrupted" ? "恢复" : "重试"} ${task.name}`}
                            disabled={busy} onClick={() => void retryTask(task)}>
                            <IRetry width={12} height={12} />
                          </button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}

            {props.hasMore && (
              <button type="button" className="btn ghost sc-more" disabled={props.loadingOlder} onClick={props.onLoadOlder}>
                {props.loadingOlder ? "读取中…" : "加载更早"}
              </button>
            )}
          </section>
        )}
      </div>
    </section>
  );
}
