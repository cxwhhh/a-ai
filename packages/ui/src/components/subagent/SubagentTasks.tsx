"use client";

import { useEffect, useState, type FormEvent } from "react";
import type { TaskRecord } from "../../../../subagent/subagent-recovery/src/ownership-claim";
import type { SubagentRole } from "../../../../subagent/subagent-contract/src/role-budget";
import { api } from "../../lib/client";
import { IChevron, IRetry } from "../shared/Icons";
import { TraceMarkdown, TraceSection } from "../trace/TraceDetailContent";
import { ApprovalCard } from "../chat/ApprovalDock";
import "../trace/SessionTrace.css";

export const subagentStatusLabels: Record<TaskRecord["status"], string> = {
  queued: "等待上游", running: "运行中", completed: "已完成", partial: "部分完成",
  blocked: "受阻", failed: "失败", "timed-out": "已超时", cancelled: "已取消", interrupted: "已中断",
};
export const subagentRoleLabels: Record<SubagentRole, string> = { research: "调研", review: "审阅", analysis: "分析", implementation: "执行与验证" };
const WAIT_KIND_LABELS: Record<NonNullable<NonNullable<TaskRecord["workflow"]>["wait"]>["kind"], string> = {
  capacity: "排队等模型配额",
  approval: "等待审批",
  message: "等待协作消息",
  final_input: "等待上游定稿",
  write_lock: "等待写锁",
  user_input: "等待用户输入",
};

/** 优先透出工作流状态机的细粒度等待/核验状态，无工作流关联时回退原 9 状态标签。 */
export function formatSubagentStatus(
  status: TaskRecord["status"],
  workflow?: TaskRecord["workflow"],
  awaitingApproval?: boolean,
) {
  if (workflow && (status === "running" || status === "queued")) {
    if (workflow.state === "waiting") {
      if (workflow.wait) return WAIT_KIND_LABELS[workflow.wait.kind];
      if (workflow.retryAt !== undefined) return "退避重试等待中";
    }
    if (workflow.state === "verifying") return "验收核对中";
    if (workflow.state === "stopping") return "停止清理中";
    if (workflow.state === "paused") return "已暂停";
  }
  return awaitingApproval ? "等待确认" : subagentStatusLabels[status];
}
const active = (task: TaskRecord) => task.status === "queued" || task.status === "running";
const lines = (text: string) => text.split("\n").map((item) => item.trim()).filter(Boolean);

/** 独立管理任务，不占用对话输入。任务清单沿用轨迹字体、交互状态和细分隔线。 */
export function SubagentTasks({ sessionId, archived, streaming, enabled }: { sessionId: string; archived?: boolean; streaming: boolean; enabled?: boolean }) {
  const [tasks, setTasks] = useState<TaskRecord[]>();
  const [nextBefore, setNextBefore] = useState<string>();
  const [older, setOlder] = useState<TaskRecord[]>([]);
  const [refresh, setRefresh] = useState(0);
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [busy, setBusy] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [task, setTask] = useState("");
  const [role, setRole] = useState<SubagentRole>("research");
  const [paths, setPaths] = useState("");
  const [writePaths, setWritePaths] = useState("");
  const [contextFiles, setContextFiles] = useState("");
  const [plan, setPlan] = useState("");
  const [acceptance, setAcceptance] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function load() {
      try {
        const data = await api.subagentTasks(sessionId, controller.signal);
        if (controller.signal.aborted) return;
        setTasks(data.tasks);
        setNextBefore((cursor) => older.length ? cursor : data.nextBefore);
        setLoadError("");
        if (streaming || data.tasks.some(active)) timer = setTimeout(load, 1500);
      } catch (error) {
        if (!controller.signal.aborted) setLoadError(error instanceof Error ? error.message : "无法读取子任务");
      }
    }
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [sessionId, refresh, streaming, older.length]);

  async function action(work: () => Promise<void>, reload = true) {
    setBusy(true);
    setActionError("");
    try {
      await work();
      if (reload) setRefresh((value) => value + 1);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "子任务操作失败");
    } finally { setBusy(false); }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!task.trim()) return;
    void action(async () => {
      await api.submitSubagentTask(sessionId, {
        task: task.trim(), role,
        ...(paths.trim() ? { paths: lines(paths) } : {}),
        ...(role === "implementation" && writePaths.trim() ? { writePaths: lines(writePaths) } : {}),
        ...(role === "implementation" && contextFiles.trim() ? { contextFiles: lines(contextFiles) } : {}),
        ...(plan.trim() ? { plan: lines(plan) } : {}),
        ...(acceptance.trim() ? { acceptance: lines(acceptance) } : {}),
      });
      setShowForm(false);
      setTask(""); setPaths(""); setPlan(""); setAcceptance("");
      setWritePaths(""); setContextFiles("");
    });
  }

  const visible = [...new Map([...older, ...(tasks ?? [])].map((item) => [item.id, item])).values()]
    .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
  const pending = visible.flatMap(({ pendingApproval }) => pendingApproval ? [pendingApproval] : []);
  const attentionCount = visible.filter((item) => item.writeReviewPending || (item.assignment?.dispatch === "background" && item.status === "interrupted")).length;
  return <section className="session-trace" aria-label="子任务管理">
    <div className="trace-scope">
      <span className="trace-count">{tasks ? `${visible.length} 项子任务` : "子任务"}</span>
      {enabled && !archived && <button type="button" className="btn ghost" onClick={() => setShowForm((value) => !value)}>
        {showForm ? "关闭表单" : "新建独立任务"}
      </button>}
      <button type="button" className="icon-btn" aria-label="刷新子任务" title="刷新子任务" onClick={() => setRefresh((value) => value + 1)}>
        <IRetry width={15} height={15} />
      </button>
    </div>
    <div className="trace-statistics">
      {attentionCount > 0 && <p className="trace-stats-note" role="status">
        有 {attentionCount} 项中断或待核验文件锁定的子任务需要人工确认，请展开对应条目核对。
      </p>}
      {pending[0] && <div className="subagent-approvals">
        <ApprovalCard key={pending[0].approvalId} {...pending[0]} more={pending.length - 1} />
      </div>}
      {enabled && showForm && <form className="subagent-form" onSubmit={submit}>
        <label>任务目标<textarea className="set-input area" rows={3} maxLength={4000} value={task} onChange={(e) => setTask(e.target.value)} required /></label>
        <label>角色<select className="set-input select" value={role} onChange={(e) => setRole(e.target.value as SubagentRole)}>
          {Object.entries(subagentRoleLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select></label>
        <details>
          <summary>计划、范围和验收</summary>
          <label>执行步骤（每行一项）<textarea className="set-input area" rows={2} value={plan} onChange={(e) => setPlan(e.target.value)} /></label>
          <label>允许读取的文件或目录（每行一项）<textarea className="set-input area" rows={2} value={paths} onChange={(e) => setPaths(e.target.value)} /></label>
          {role === "implementation" && <>
            <label>允许写入的具体文件（每行一项）<textarea className="set-input area" rows={2} value={writePaths} onChange={(e) => setWritePaths(e.target.value)} /></label>
            <label>引用的输入文件（每行一项）<textarea className="set-input area" rows={2} value={contextFiles} onChange={(e) => setContextFiles(e.target.value)} /></label>
          </>}
          <label>验收条件（每行一项）<textarea className="set-input area" rows={2} value={acceptance} onChange={(e) => setAcceptance(e.target.value)} /></label>
        </details>
        <button className="btn primary" type="submit" disabled={busy || !task.trim()}>提交任务</button>
      </form>}
      {(actionError || loadError) && <p className="trace-empty" role="alert">{actionError || loadError}</p>}
      {!visible.length && !loadError && <p className="trace-empty" role="status">{tasks ? "当前会话暂无子任务。" : "正在读取子任务…"}</p>}
      <div className="subagent-list">
        {visible.map((item) => <details key={item.id}>
          <summary>
            <IChevron width={12} height={12} aria-hidden="true" />
            <span>{item.contract.name || item.contract.purpose || item.contract.task}</span>
            <small>{subagentRoleLabels[item.role]} · {formatSubagentStatus(item.status, item.workflow, Boolean(item.pendingApproval))}</small>
          </summary>
          <div className="subagent-result">
            <p className="trace-stats-note">
              {item.parentCallId ? "由父 Agent 委派" : "独立任务"} · {item.progress.steps}/{item.limits.steps} 步 · {item.progress.toolCalls} 次工具
              {item.workflow && item.workflow.epoch > 0 ? ` · 第 ${item.workflow.epoch} 代` : ""}
            </p>
            {item.interruptedFrom && <p className="trace-stats-note">{item.interruptedFrom === "queued" ? "等待上游时中断" : "执行期间中断"}</p>}
            {item.writeReviewPending && <p className="trace-stats-note">中断后文件写入处于保护锁定状态，核对磁盘文件后可解除锁定。</p>}
            {item.contract.plan?.length ? <TraceSection title="执行计划">
              <ol>{item.contract.plan.map((step) => <li key={step}>{step}</li>)}</ol>
            </TraceSection> : null}
            {item.result?.summary && <TraceSection title="结果"><TraceMarkdown text={item.result.summary} /></TraceSection>}
            {!!item.result?.writtenPaths?.length && <TraceSection title="已写入文件">
              <ul>{item.result.writtenPaths.map((file) => <li key={file}><code>{file}</code></li>)}</ul>
            </TraceSection>}
            {!!item.result?.verification?.length && <TraceSection title="执行与验证">
              <ul>{item.result.verification.map((entry, index) => <li key={`${index}:${entry.command}`}>
                <code>{entry.command}</code> · {entry.timedOut ? "超时" : `退出码 ${entry.exitCode ?? "未知"}`}
              </li>)}</ul>
            </TraceSection>}
            {item.result?.acceptance.length ? <TraceSection title="逐项验收">
              <ul>{item.result.acceptance.map((criterion) => <li key={criterion.criterion}>{criterion.met ? "已确认" : "待核对"} · {criterion.criterion}</li>)}</ul>
            </TraceSection> : null}
            {item.evidence.length > 0 && <TraceSection title="证据">
              <ul>{item.evidence.map((evidence) => <li key={evidence.id}><code>{evidence.id}</code> · {evidence.source}</li>)}</ul>
            </TraceSection>}
            {item.progress.blockers.length > 0 && <TraceSection title="阻塞与未完成项">
              <ul>{[...item.progress.blockers.map(({ detail }) => detail), ...(item.result?.unresolved ?? [])].map((detail) => <li key={detail}>{detail}</li>)}</ul>
            </TraceSection>}
            {active(item) && <button type="button" className="btn ghost" disabled={busy}
              onClick={() => void action(() => api.stopSubagentTask(sessionId, item.id))}>停止任务</button>}
            {item.writeReviewPending && !archived && <button type="button" className="btn ghost" disabled={busy}
              onClick={() => void action(async () => { await api.acknowledgeSubagentWrites(sessionId, item.id); })}>
              已核对，解除文件锁定
            </button>}
            {enabled && !active(item) && !archived && item.status !== "completed" && item.assignment?.mode !== "revision" &&
              !visible.some(({ retryOf }) => retryOf === item.id) && <button type="button" className="btn ghost" disabled={busy}
                onClick={() => void action(async () => { await api.submitSubagentTask(sessionId, { retryTaskId: item.id }); })}>
                {item.status === "interrupted" ? "恢复任务" : "重试任务"}
              </button>}
          </div>
        </details>)}
      </div>
      {nextBefore && <button className="trace-stat-more" type="button" disabled={busy}
        onClick={() => void action(async () => {
          const data = await api.subagentTasks(sessionId, new AbortController().signal, nextBefore);
          setOlder((previous) => [...previous, ...data.tasks]);
          setNextBefore(data.nextBefore);
        }, false)}>加载更早任务</button>}
    </div>
  </section>;
}
