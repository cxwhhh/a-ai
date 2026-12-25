"use client";

import { useMemo, useState, type FormEvent } from "react";
import type { SubagentThread, TaskRecord } from "../../../../subagent/subagent-recovery/src/ownership-claim";
import type { SubagentRole } from "../../../../subagent/subagent-contract/src/role-budget";
import { subagentIcon } from "../../../../protocol/src/lib/agentIcons";
import { api } from "../../lib/client";
import { cx } from "../../utils/cx";
import { IconPicker } from "../sidebar/IconPicker";
import { ICards, IChart, IListRows, IPlus, IRetry, IStop } from "../shared/Icons";
import { subagentRoleLabels, subagentStatusLabels } from "./SubagentTasks";
import { traceDuration } from "../trace/TraceDetailContent";
import type { SubagentSelection, ThreadLayout } from "./SubagentThreads";
import "./SubagentConsole.css";

type StatusFilter = "all" | "active" | "approval" | "completed" | "issue";

const isActive = (status: SubagentThread["status"]) => status === "queued" || status === "running";
const isIssue = (status: SubagentThread["status"]) =>
  status === "failed" || status === "timed-out" || status === "interrupted" || status === "blocked" || status === "partial" || status === "cancelled";

export function statusTone(status: SubagentThread["status"], awaitingApproval?: boolean): "approval" | "active" | "ok" | "warn" | "err" | "muted" {
  if (awaitingApproval) return "approval";
  if (status === "running") return "active";
  if (status === "completed") return "ok";
  if (status === "partial" || status === "blocked") return "warn";
  if (status === "failed" || status === "timed-out" || status === "interrupted") return "err";
  return "muted";
}

const lines = (text: string) => text.split("\n").map((item) => item.trim()).filter(Boolean);

/**
 * 子 Agent Master 控制台：统一收口线程总览与独立任务管理。
 * - 状态筛选与真实终态语义保留，不再把 completed / failed / interrupted 折叠为“已暂停”。
 * - 列表/卡片布局与指标统计开关正交解耦。
 * - 支持行内停止、恢复/重试、审批直达及新建独立任务契约。
 */
export function SubagentConsole(props: {
  sessionId: string;
  threads: SubagentThread[];
  loading: boolean;
  loadingOlder: boolean;
  hasMore: boolean;
  error: string;
  enabled: boolean;
  archived: boolean;
  layout: ThreadLayout;
  onLayout(layout: ThreadLayout): void;
  onSelect(task: SubagentSelection): void;
  onLoadOlder(): void;
  onRefresh(): void;
  onSyncTask(record: TaskRecord): void;
}) {
  const { threads, layout, enabled, archived } = props;
  const [filter, setFilter] = useState<StatusFilter>("all");
  const [showStats, setShowStats] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState("");

  // 新建独立任务表单状态
  const [taskText, setTaskText] = useState("");
  const [role, setRole] = useState<SubagentRole>("research");
  const [paths, setPaths] = useState("");
  const [writePaths, setWritePaths] = useState("");
  const [contextFiles, setContextFiles] = useState("");
  const [plan, setPlan] = useState("");
  const [acceptance, setAcceptance] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const counts = useMemo(() => ({
    all: threads.length,
    active: threads.filter((t) => isActive(t.status)).length,
    approval: threads.filter((t) => t.awaitingApproval).length,
    completed: threads.filter((t) => t.status === "completed").length,
    issue: threads.filter((t) => isIssue(t.status)).length,
  }), [threads]);

  const filtered = useMemo(() => {
    switch (filter) {
      case "active": return threads.filter((t) => isActive(t.status));
      case "approval": return threads.filter((t) => t.awaitingApproval);
      case "completed": return threads.filter((t) => t.status === "completed");
      case "issue": return threads.filter((t) => isIssue(t.status));
      default: return threads;
    }
  }, [threads, filter]);

  async function stopTask(task: SubagentThread) {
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

  async function submitNew(event: FormEvent) {
    event.preventDefault();
    if (!taskText.trim() || submitting) return;
    setSubmitting(true);
    setActionError("");
    try {
      const created = await api.submitSubagentTask(props.sessionId, {
        task: taskText.trim(),
        role,
        ...(paths.trim() ? { paths: lines(paths) } : {}),
        ...(role === "implementation" && writePaths.trim() ? { writePaths: lines(writePaths) } : {}),
        ...(role === "implementation" && contextFiles.trim() ? { contextFiles: lines(contextFiles) } : {}),
        ...(plan.trim() ? { plan: lines(plan) } : {}),
        ...(acceptance.trim() ? { acceptance: lines(acceptance) } : {}),
      });
      setShowForm(false);
      setTaskText(""); setPaths(""); setWritePaths(""); setContextFiles(""); setPlan(""); setAcceptance("");
      props.onRefresh();
      props.onSelect({ id: created.id, name: created.contract.name || taskText.trim().slice(0, 24) });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "无法创建独立子任务");
    } finally {
      setSubmitting(false);
    }
  }

  const filterChips: { key: StatusFilter; label: string; count: number; alert?: boolean }[] = [
    { key: "all", label: "全部", count: counts.all },
    { key: "active", label: "进行中", count: counts.active },
    { key: "approval", label: "待审批", count: counts.approval, alert: counts.approval > 0 },
    { key: "completed", label: "已完成", count: counts.completed },
    { key: "issue", label: "异常", count: counts.issue },
  ];

  return (
    <section className="subagent-console" aria-label="子 Agent 控制台">
      <div className="sc-toolbar">
        <div className="sc-controls">
          <div className="seg" role="group" aria-label="布局视图">
            <button type="button" className={cx(layout === "list" && "on")} aria-pressed={layout === "list"}
              aria-label="列表视图" title="列表视图" onClick={() => props.onLayout("list")}>
              <IListRows width={14} height={14} />
            </button>
            <button type="button" className={cx(layout === "cards" && "on")} aria-pressed={layout === "cards"}
              aria-label="卡片视图" title="卡片视图" onClick={() => props.onLayout("cards")}>
              <ICards width={14} height={14} />
            </button>
          </div>
          <button type="button" className={cx("icon-btn sc-stats-toggle", showStats && "on")}
            aria-pressed={showStats} aria-label="显示指标统计" title={showStats ? "隐藏指标统计" : "显示指标统计"}
            onClick={() => setShowStats((v) => !v)}>
            <IChart width={14} height={14} />
          </button>
          <button type="button" className="icon-btn" aria-label="刷新子 Agent" title="刷新" onClick={props.onRefresh}>
            <IRetry width={14} height={14} />
          </button>
          <div className="spacer" />
          {enabled && !archived && (
            <button type="button" className={cx("btn sc-new-btn", showForm && "active")} onClick={() => setShowForm((v) => !v)}>
              <IPlus width={12} height={12} />
              {showForm ? "收起" : "新建任务"}
            </button>
          )}
        </div>
        <div className="sc-filters" role="tablist" aria-label="状态筛选">
          {filterChips.map((chip) => (
            <button key={chip.key} type="button" role="tab" aria-selected={filter === chip.key}
              className={cx("sc-chip", filter === chip.key && "on", chip.alert && "alert")}
              onClick={() => setFilter(chip.key)}>
              {chip.label}
              <span>{chip.count}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="sc-body">
        {enabled && !archived && showForm && (
          <form className="sc-form" onSubmit={submitNew}>
            <label>
              <span>任务目标</span>
              <textarea className="set-input area" rows={3} maxLength={4000} value={taskText}
                placeholder="描述希望子 Agent 独立完成的任务…"
                onChange={(e) => setTaskText(e.target.value)} required />
            </label>
            <label>
              <span>角色</span>
              <select className="set-input select" value={role} onChange={(e) => setRole(e.target.value as SubagentRole)}>
                {Object.entries(subagentRoleLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
              </select>
            </label>
            <details className="sc-form-adv">
              <summary>计划、读写范围与验收条件</summary>
              <label><span>执行步骤（每行一项）</span><textarea className="set-input area" rows={2} value={plan} onChange={(e) => setPlan(e.target.value)} /></label>
              <label><span>允许读取的路径（每行一项）</span><textarea className="set-input area" rows={2} value={paths} onChange={(e) => setPaths(e.target.value)} /></label>
              {role === "implementation" && <>
                <label><span>允许写入的具体文件（每行一项）</span><textarea className="set-input area" rows={2} value={writePaths} onChange={(e) => setWritePaths(e.target.value)} /></label>
                <label><span>引用的输入文件（每行一项）</span><textarea className="set-input area" rows={2} value={contextFiles} onChange={(e) => setContextFiles(e.target.value)} /></label>
              </>}
              <label><span>验收条件（每行一项）</span><textarea className="set-input area" rows={2} value={acceptance} onChange={(e) => setAcceptance(e.target.value)} /></label>
            </details>
            <div className="sc-form-foot">
              <button type="button" className="btn ghost" onClick={() => setShowForm(false)}>取消</button>
              <button type="submit" className="btn primary" disabled={submitting || !taskText.trim()}>
                {submitting ? "提交中…" : "提交任务"}
              </button>
            </div>
          </form>
        )}

        {(actionError || props.error) && <p className="panel-empty sc-error" role="alert">{actionError || props.error}</p>}

        {!filtered.length ? (
          <div className="sc-empty">
            {props.loading ? "正在读取子 Agent…" : threads.length ? "当前筛选下暂无子 Agent。" : "当前对话暂无子 Agent 线程。"}
            {!props.loading && !threads.length && !enabled && (
              <p className="sc-empty-hint">开启多智能体模式后，主 Agent 可委派子线程，你也可以手动创建独立任务。</p>
            )}
          </div>
        ) : (
          <div className="sc-entries" data-layout={layout}>
            {filtered.map((task) => {
              const tone = statusTone(task.status, task.awaitingApproval);
              const label = task.awaitingApproval ? "等待审批" : subagentStatusLabels[task.status];
              const active = isActive(task.status);
              const canRetry = enabled && !archived && !active && task.status !== "completed";
              const busy = busyId === task.id;
              return (
                <article key={task.id} className={cx("sc-item", `tone-${tone}`)}>
                  <button type="button" className="sc-item-main" title={task.name} onClick={() => props.onSelect({ id: task.id, name: task.name })}>
                    <div className="sc-item-head">
                      <span className="sc-glyph"><IconPicker value={subagentIcon(task.id)} size={layout === "cards" ? 19 : 15} /></span>
                      <span className="sc-name ellipsis">{task.name}</span>
                      <span className={cx("sc-status", `tone-${tone}`)}>
                        <i aria-hidden />
                        {label}
                      </span>
                    </div>
                    <div className="sc-item-meta">
                      <span className="sc-role">{subagentRoleLabels[task.role]}</span>
                      <span className="sc-meta-sep">·</span>
                      <span className="tnum">{task.estimated ? "约 " : ""}{task.tokens.toLocaleString()} tok</span>
                      {task.metrics && <>
                        <span className="sc-meta-sep">·</span>
                        <span className="tnum">{traceDuration(task.metrics.durationMs)}</span>
                      </>}
                    </div>
                    {showStats && task.metrics && <ConsoleMetrics metrics={task.metrics} />}
                  </button>

                  <div className="sc-item-actions">
                    {task.awaitingApproval && (
                      <button type="button" className="btn sc-act-btn danger" onClick={() => props.onSelect({ id: task.id, name: task.name })}>
                        去审批
                      </button>
                    )}
                    {active && (
                      <button type="button" className="icon-btn" title="停止任务" aria-label={`停止 ${task.name}`}
                        disabled={busy} onClick={() => void stopTask(task)}>
                        <IStop width={13} height={13} />
                      </button>
                    )}
                    {canRetry && (
                      <button type="button" className="icon-btn" title={task.status === "interrupted" ? "恢复任务" : "重试任务"}
                        aria-label={`${task.status === "interrupted" ? "恢复" : "重试"} ${task.name}`}
                        disabled={busy} onClick={() => void retryTask(task)}>
                        <IRetry width={13} height={13} />
                      </button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}

        {props.hasMore && (
          <button type="button" className="btn ghost sc-more" disabled={props.loadingOlder} onClick={props.onLoadOlder}>
            {props.loadingOlder ? "读取中…" : "加载更早线程"}
          </button>
        )}
      </div>
    </section>
  );
}

function ConsoleMetrics({ metrics }: { metrics: NonNullable<SubagentThread["metrics"]> }) {
  const num = (v: number) => v.toLocaleString();
  const dialogue = metrics.dialogue;
  const messages = dialogue && dialogue.user + dialogue.agent;
  return (
    <div className="sc-metrics">
      <span><small>请求</small><b>{num(metrics.modelCalls)}</b></span>
      <span><small>工具</small><b>{num(metrics.toolCalls)}</b></span>
      <span><small>消息</small><b>{messages === undefined ? "—" : num(messages)}</b></span>
      <span><small>尝试</small><b>{num(metrics.attempts)}</b></span>
    </div>
  );
}
