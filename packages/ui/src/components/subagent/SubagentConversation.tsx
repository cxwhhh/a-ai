"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Artifact, StoredMessage } from "../../../../protocol/src/lib/shared";
import type { View } from "../../../../protocol/src/lib/outputs";
import { subagentIcon } from "../../../../protocol/src/lib/agentIcons";
import type { TaskRecord } from "../../../../subagent/subagent-recovery/src/ownership-claim";
import { api } from "../../lib/client";
import { emptyLiveStore, LiveStoreContext } from "../../lib/live";
import { cx } from "../../utils/cx";
import { ChatPane } from "../chat/ChatPane";
import { Canvas } from "../outputs/Canvas";
import { IconPicker } from "../sidebar/IconPicker";
import { IChevron, IFile, IInfo, IPlus, IX } from "../shared/Icons";
import { TraceMarkdown, TraceSection } from "../trace/TraceDetailContent";
import { formatSubagentStatus } from "./SubagentTasks";
import { statusTone } from "./SubagentConsole";
import type { SubagentSelection } from "./SubagentThreads";
import type { SubagentDetailTab } from "../workspace/workbench-fsm";
import "./SubagentConversation.css";

const noop = () => {};
const revisionStatus = {
  "matches-expected": "当前文件与最近一次写入的预期内容一致。",
  "matches-before": "当前文件与最近一次写入前的内容一致。",
  changed: "文件已变化，请核对实际内容。",
  unreadable: "无法读取文件，请核对路径和权限。",
  "not-started": "微调在保存写入检查点前中断。",
  unknown: "旧记录缺少写入检查点，请核对文件的实际内容。",
};

/**
 * 子 Agent 对话视图（与普通对话保持一致的心智）：
 * - 单层 48px 顶栏（与主对话 .chat-head 严格等高）：返回列表 + 图标标题 + 紧凑状态 | 详情切换 + 新建 + 关闭。
 * - 默认直接呈现完整对话流 + 底部输入框 + 产出变更卡片；点「详情」查看契约、验收与写入文件。
 * - 打开文件时在右侧工作台内部非模态联动分屏，输入框上方显式展示定向微调 Context Pill。
 */
export function SubagentConversation(props: {
  sessionId: string;
  selected: SubagentSelection;
  sendKey: "enter" | "mod-enter";
  modKey: string;
  archived: boolean;
  canResume: boolean;
  artifacts: Artifact[];
  linkedView?: View | null;
  onLinkedViewChange(view: View | null): void;
  initialDetailTab?: SubagentDetailTab;
  onDetailTabChange?(tab: SubagentDetailTab): void;
  onSyncTask?(record: TaskRecord): void;
  onBack(): void;
  onNew?(): void;
  embeddedInTab?: boolean;
  onClose(): void;
}) {
  const { sessionId, selected, sendKey, modKey, archived, canResume, artifacts, linkedView, onLinkedViewChange } = props;
  const [task, setTask] = useState<TaskRecord>();
  const [attemptId, setAttemptId] = useState(selected.id);
  const [showInfo, setShowInfo] = useState(props.initialDetailTab !== undefined && props.initialDetailTab !== "chat");
  const [fileEditable, setFileEditable] = useState<boolean | null>(null);
  const [detachedPath, setDetachedPath] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [accepted, setAccepted] = useState<StoredMessage[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const focusAfterResume = useRef(false);

  const running = task?.status === "running";
  const linkedFilePath = linkedView?.type === "file" ? linkedView.path : undefined;
  const loadingFile = Boolean(linkedFilePath) && fileEditable === null;
  const isBound = Boolean(fileEditable && linkedFilePath && detachedPath !== linkedFilePath);
  const revisionPath = isBound ? linkedFilePath : undefined;
  const canSend = !!task?.chatActive && (running || canResume && task.status !== "queued" && !loadingFile);

  const verification = task?.revisionVerification;
  const verificationPath = verification?.path;
  const writeVerifications = !verification && task?.writeVerifications?.length ? task.writeVerifications : undefined;
  const writesSafe = !task?.writeAttempts?.length ||
    (!!task.writeVerifications?.length && task.writeVerifications.every(({ status }) => status === "matches-expected" || status === "matches-before"));
  const canRetryInThread = !!task && (task.chatActive || task.status === "interrupted") && !running && task.status !== "queued" && task.status !== "completed" &&
    canResume && !verification && task.assignment?.mode !== "revision" && writesSafe;

  const messages = useMemo(() => {
    const items = [...(task?.messages ?? []), ...(task?.pendingMessages ?? [])];
    const known = new Set(items.map(({ id }) => id));
    return [...items, ...accepted.filter(({ id }) => !known.has(id))];
  }, [task, accepted]);

  useEffect(() => {
    if (linkedFilePath) setDetachedPath(null);
  }, [linkedFilePath]);

  const { onSyncTask } = props;
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const { task: current } = await api.subagentConversation(sessionId, attemptId, controller.signal);
        if (controller.signal.aborted) return;
        setTask((previous) => current.messages || previous?.id !== current.id ? current : { ...current, messages: previous.messages });
        onSyncTask?.(current);
        setLoadError(null);
        if (current.status === "running" || current.status === "queued") timer = setTimeout(refresh, 900);
      } catch (err) {
        if (controller.signal.aborted) return;
        setLoadError(err instanceof Error ? err.message : "无法读取子 Agent 对话");
        timer = setTimeout(refresh, 2000);
      }
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [sessionId, attemptId, onSyncTask]);

  useLayoutEffect(() => {
    if (!canSend || !focusAfterResume.current) return;
    focusAfterResume.current = false;
    inputRef.current?.focus();
  }, [canSend]);

  const toggleInfo = () => {
    setShowInfo((prev) => {
      const next = !prev;
      props.onDetailTabChange?.(next ? "contract" : "chat");
      return next;
    });
  };

  function openFile(path: string) {
    if (linkedView?.type === "file" && linkedView.path === path) return;
    setFileEditable(null);
    onLinkedViewChange({ type: "file", path });
  }

  function openArtifact(id: string) {
    const artifact = artifacts.find((item) => item.id === id);
    if (artifact?.file) openFile(artifact.file);
    else onLinkedViewChange({ type: "artifact", id });
  }

  function openAttempt(next: TaskRecord, content?: string) {
    setAccepted([]);
    const followup = content ? [{ id: `${next.id}:followup`, role: "user" as const, content, createdAt: next.createdAt }] : [];
    const merged = { ...next, messages: next.messages ?? [...messages, ...followup] };
    setTask(merged);
    onSyncTask?.(merged);
    setAttemptId(next.id);
  }

  async function recoverTask() {
    setSending(true);
    setError(null);
    try {
      openAttempt(await api.submitSubagentTask(sessionId, { retryTaskId: attemptId }));
    } catch (err) { setError(err instanceof Error ? err.message : "无法恢复子任务"); }
    finally { setSending(false); }
  }

  async function send() {
    const text = draft.trim();
    if (!canSend || sending || !text) return;
    setSending(true);
    setError(null);
    try {
      if (running) {
        const { message } = await api.sendSubagentMessage(sessionId, attemptId, text);
        setAccepted((previous) => [...previous, message]);
      } else {
        const next = await api.submitSubagentTask(sessionId, { continueTaskId: attemptId, message: text, path: revisionPath });
        openAttempt(next, text);
      }
      setDraft((current) => current.trim() === text ? "" : current);
    } catch (err) { setError(err instanceof Error ? err.message : "无法发送消息"); }
    finally { setSending(false); }
  }

  async function acknowledgeWrites() {
    setSending(true);
    setError(null);
    try {
      const { task: updated } = await api.acknowledgeSubagentWrites(sessionId, attemptId);
      setTask((current) => current?.id === attemptId ? {
        ...current, ...updated,
        messages: current.messages,
        revisionVerification: current.revisionVerification,
        writeVerifications: current.writeVerifications,
        writeReviewPending: false,
      } : current);
      onSyncTask?.({ ...updated, writeReviewPending: false });
    } catch (error) { setError(error instanceof Error ? error.message : "无法解除文件锁定"); }
    finally { setSending(false); }
  }

  async function setChatActive(active: boolean) {
    setSending(true);
    setError(null);
    try {
      if (active) {
        const { task: resumed } = await api.resumeSubagentConversation(sessionId, attemptId);
        focusAfterResume.current = true;
        setTask((current) => {
          const next = {
            ...resumed,
            revisionVerification: current?.revisionVerification,
            writeVerifications: current?.writeVerifications,
          };
          onSyncTask?.(next);
          return next;
        });
      } else {
        await api.stopSubagentTask(sessionId, attemptId);
        setTask((current) => {
          if (current?.id !== attemptId) return current;
          const next = { ...current, chatActive: false };
          onSyncTask?.(next);
          return next;
        });
      }
    } catch (err) { setError(err instanceof Error ? err.message : "无法切换子 Agent 对话状态"); }
    finally { setSending(false); }
  }

  const changedPaths = useMemo(() => {
    const set = new Set<string>();
    for (const p of task?.result?.writtenPaths ?? []) set.add(p);
    for (const p of task?.writeAttempts ?? []) set.add(p);
    for (const v of task?.writeVerifications ?? []) set.add(v.path);
    if (verificationPath) set.add(verificationPath);
    return [...set];
  }, [task, verificationPath]);

  const deliverableArtifacts = useMemo(() => {
    const ids = new Set(task?.result?.artifactIds ?? []);
    if (!ids.size) return [];
    return artifacts.filter((a) => ids.has(a.id));
  }, [task, artifacts]);

  const tone = task ? statusTone(task.status, Boolean(task.pendingApproval)) : "muted";
  const statusLabel = task ? formatSubagentStatus(task.status, task.workflow, Boolean(task.pendingApproval)) : "读取中";
  const liveStatus = task && (running || task.status === "queued") && task.workflow &&
    ["waiting", "verifying", "stopping", "paused"].includes(task.workflow.state);

  const composerTop = (
    <>
      {task && !task.chatActive && !running && task.status !== "queued" && canResume && (
        <div className="subagent-paused-bar" role="status">
          <span>该子 Agent 对话已暂停</span>
          {canRetryInThread && (
            <button type="button" className="subagent-inline-btn" disabled={sending} onClick={() => void recoverTask()}>
              {task.status === "interrupted" ? "恢复任务" : "重试任务"}
            </button>
          )}
          <button type="button" className="subagent-inline-btn primary" disabled={sending} onClick={() => void setChatActive(true)}>
            恢复对话
          </button>
        </div>
      )}
      {revisionPath && (
        <div className="subagent-context-pill" role="status">
          <IFile width={12} height={12} aria-hidden />
          <span>定向微调：<code className="mono">{revisionPath}</code></span>
          <button type="button" className="icon-btn" title="取消文件绑定（仅发送普通消息）" aria-label="取消文件绑定"
            onClick={() => setDetachedPath(revisionPath)}>
            <IX width={11} height={11} />
          </button>
        </div>
      )}
      {(deliverableArtifacts.length > 0 || changedPaths.length > 0) && (
        <div className="subagent-deliverables-bar" role="region" aria-label="智能体产出物">
          {deliverableArtifacts.map((art) => (
            <button key={art.id} type="button" className="subagent-deliverable-chip"
              onClick={() => openArtifact(art.id)} title={`预览产出：${art.title}`}>
              <IFile width={12} height={12} aria-hidden />
              <span className="ellipsis">{art.title}</span>
              <small>{art.kind === "html" ? "网页" : "产物"}</small>
            </button>
          ))}
          {changedPaths.slice(0, 8).map((filePath) => (
            <button key={filePath} type="button" className="subagent-deliverable-chip"
              onClick={() => openFile(filePath)} title={`查看文件：${filePath}`}>
              <IFile width={12} height={12} aria-hidden />
              <code className="mono ellipsis">{filePath.split(/[/\\]/).pop()}</code>
            </button>
          ))}
        </div>
      )}
    </>
  );

  const detailPane = (
    <section className="subagent-detail" aria-label={`子 Agent 对话：${selected.name}`}>
      <header className={props.embeddedInTab ? "subagent-detail-subbar" : "subagent-detail-bar"}>
        {!props.embeddedInTab && (
          <button type="button" className="icon-btn subagent-crumb-back" onClick={props.onBack} title="返回子 Agent 列表" aria-label="返回子 Agent 列表">
            <IChevron width={14} height={14} aria-hidden />
          </button>
        )}
        {!props.embeddedInTab && (
          <>
            <span className="subagent-detail-icon"><IconPicker value={subagentIcon(selected.id)} size={15} /></span>
            <span className="subagent-detail-title ellipsis">{selected.name}</span>
          </>
        )}
        <span className={cx("sc-status subagent-detail-status", `tone-${tone}`)} title={statusLabel}>
          <i aria-hidden />
          {running && task ? `${task.progress.steps}/${task.limits.steps}` : statusLabel}
        </span>
        <div className="spacer" />
        <button type="button" className={cx("icon-btn subagent-head-btn", showInfo && "on")}
          title={showInfo ? "返回对话" : "契约与变更详情"} aria-label={showInfo ? "返回对话" : "查看详情"}
          aria-pressed={showInfo} onClick={toggleInfo}>
          <IInfo width={15} height={15} />
        </button>
        {props.onNew && (
          <button type="button" className="icon-btn subagent-head-btn" title="新建子 Agent" aria-label="新建子 Agent"
            onClick={props.onNew}>
            <IPlus width={15} height={15} />
          </button>
        )}
        {!props.embeddedInTab && (
          <button type="button" className="icon-btn subagent-head-btn" title="关闭" aria-label="关闭"
            onClick={props.onClose}>
            <IX width={15} height={15} />
          </button>
        )}
      </header>

      <div className="subagent-detail-body">
        {!showInfo ? (
          <LiveStoreContext.Provider value={emptyLiveStore}>
            <ChatPane
              title={selected.name}
              embedded={{
                icon: subagentIcon(selected.id),
                hideHeader: true,
                close: props.onClose,
                ended: !canSend,
                approval: task?.pendingApproval,
                composerTop,
                placeholder: task && !task.chatActive ? "恢复对话后即可继续发送消息"
                  : running ? "给子 Agent 补充说明…"
                  : loadingFile ? "正在读取所选文件…"
                  : revisionPath ? `告诉子 Agent 如何调整 ${revisionPath.split("/").pop()}…`
                  : "给子 Agent 发消息…",
                // 单文件核验与中断保护可同时存在，不能用互斥分支遮住人工解锁入口。
                notice: verification || writeVerifications || task?.writeReviewPending || liveStatus ? (
                  <div className="panel-empty" role="status">
                    {liveStatus && <div>当前状态：{statusLabel}{task.workflow && task.workflow.epoch > 0 ? `（第 ${task.workflow.epoch} 代）` : ""}</div>}
                    {verification && <div>
                      {revisionStatus[verification.status]}{" "}
                      {verificationPath && <button type="button" className="btn ghost" onClick={() => openFile(verificationPath)}>打开文件</button>}
                    </div>}
                    {writeVerifications?.map((item) => (
                      <div key={item.path}>
                        <code>{item.path}</code> · {revisionStatus[item.status]}{" "}
                        <button type="button" className="btn ghost" onClick={() => openFile(item.path)}>打开文件</button>
                      </div>
                    ))}
                    {task?.writeReviewPending && <div>
                      中断后文件写入处于保护锁定状态，核对磁盘文件后可解除锁定。{" "}
                      {!archived && <button type="button" className="btn ghost" disabled={sending} onClick={() => void acknowledgeWrites()}>
                        已核对，解除文件锁定
                      </button>}
                    </div>}
                  </div>
                ) : undefined,
              }}
              messages={messages}
              sessionId={attemptId}
              conversationView="chat"
              onConversationView={noop}
              traceSessions={[]}
              traceProjects={[]}
              artifacts={artifacts}
              outputs={[]}
              running={{}}
              streaming={running}
              archived={archived}
              loading={!task && !loadError}
              error={error || loadError}
              onDismissError={() => { setError(null); setLoadError(null); }}
              draft={draft}
              setDraft={setDraft}
              inputRef={inputRef}
              sendKey={sendKey}
              modKey={modKey}
              queue={[]}
              queueReady={running}
              queueBusy={sending}
              onSend={() => void send()}
              onSteer={noop}
              onRemoveQueued={noop}
              onContinueQueue={noop}
              attachments={[]}
              onAttach={noop}
              onRemoveAttachment={noop}
              onAnswer={noop}
              onResend={noop}
              onOpenArtifact={openArtifact}
              onOpenFile={openFile}
              onOpenView={(v) => onLinkedViewChange(v)}
              leftOpen
              rightOpen={false}
              viewOpen
              onStop={() => void setChatActive(false)}
              onToggleLeft={noop}
              onToggleRight={noop}
              userName=""
            />
          </LiveStoreContext.Provider>
        ) : (
          <div className="subagent-contract-scroll">
            {!task ? (
              <div className="view-empty">{loadError || "正在读取详情…"}</div>
            ) : (
              <div className="subagent-result">
                <p className="trace-stats-note">
                  {task.parentCallId ? "由父 Agent 委派" : "独立任务"} · {task.progress.steps}/{task.limits.steps} 步 · {task.progress.toolCalls} 次工具调用
                </p>
                {task.interruptedFrom && (
                  <p className="trace-stats-note">{task.interruptedFrom === "queued" ? "等待上游时中断" : "执行期间中断"}</p>
                )}
                <TraceSection title="任务目标"><TraceMarkdown text={task.contract.task} /></TraceSection>
                {task.contract.plan?.length ? (
                  <TraceSection title="执行计划"><ol>{task.contract.plan.map((step) => <li key={step}>{step}</li>)}</ol></TraceSection>
                ) : null}
                {task.result?.summary && (
                  <TraceSection title="结果摘要"><TraceMarkdown text={task.result.summary} /></TraceSection>
                )}
                {changedPaths.length > 0 && (
                  <TraceSection title="产出与变更文件">
                    <div className="subagent-changes-list">
                      {changedPaths.map((filePath) => {
                        const verify = task.writeVerifications?.find((item) => item.path === filePath);
                        const active = linkedView?.type === "file" && linkedView.path === filePath;
                        return (
                          <button key={filePath} type="button" className={cx("subagent-change-row", active && "active")}
                            onClick={() => openFile(filePath)}>
                            <IFile width={14} height={14} aria-hidden />
                            <span className="subagent-change-info">
                              <code className="mono ellipsis">{filePath}</code>
                              {verify && <small>{revisionStatus[verify.status]}</small>}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </TraceSection>
                )}
                {task.result?.acceptance?.length ? (
                  <TraceSection title="逐项验收">
                    <ul>{task.result.acceptance.map((c) => <li key={c.criterion}>{c.met ? "已确认" : "待核对"} · {c.criterion}</li>)}</ul>
                  </TraceSection>
                ) : null}
                {task.result?.verification?.length ? (
                  <TraceSection title="执行与验证">
                    <ul>{task.result.verification.map((entry, idx) => (
                      <li key={`${idx}:${entry.command}`}><code>{entry.command}</code> · {entry.timedOut ? "超时" : `退出码 ${entry.exitCode ?? "未知"}`}</li>
                    ))}</ul>
                  </TraceSection>
                ) : null}
                {task.evidence.length > 0 && (
                  <TraceSection title="证据">
                    <ul>{task.evidence.map((ev) => <li key={ev.id}><code>{ev.id}</code> · {ev.source}</li>)}</ul>
                  </TraceSection>
                )}
                {(task.progress.blockers.length > 0 || (task.result?.unresolved?.length ?? 0) > 0) && (
                  <TraceSection title="阻塞与未完成项">
                    <ul>{[...task.progress.blockers.map(({ detail }) => detail), ...(task.result?.unresolved ?? [])].map((d) => <li key={d}>{d}</li>)}</ul>
                  </TraceSection>
                )}
                {!running && task.status !== "queued" && canResume && (
                  <div className="subagent-info-actions">
                    {canRetryInThread && (
                      <button type="button" className="btn ghost" disabled={sending} onClick={() => void recoverTask()}>
                        {task.status === "interrupted" ? "恢复任务" : "重试任务"}
                      </button>
                    )}
                    <button type="button" className="btn ghost" disabled={sending}
                      onClick={() => void setChatActive(!task.chatActive)}>
                      {task.chatActive ? "暂停后续对话" : "恢复对话"}
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );

  // 非模态联动分屏：打开文件时在工作台内部左右/上下并排展示，保留左侧主对话上下文。
  if (linkedView) {
    return (
      <div className="subagent-linked-split">
        <div className="subagent-linked-canvas">
          <Canvas
            sessionId={sessionId}
            view={linkedView}
            artifacts={artifacts}
            messages={messages}
            refreshKey={`${attemptId}:${messages.filter(({ role, status }) => role === "tool" && status === "ok").length}`}
            splitSource
            onRevisionAvailability={setFileEditable}
            onOpenFile={openFile}
            onClose={() => onLinkedViewChange(null)}
          />
        </div>
        <div className="subagent-linked-chat">{detailPane}</div>
      </div>
    );
  }

  return detailPane;
}
