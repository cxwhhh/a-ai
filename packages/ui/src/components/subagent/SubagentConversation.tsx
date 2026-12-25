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
import { IChevron, IFile, IX } from "../shared/Icons";
import { TraceMarkdown, TraceSection } from "../trace/TraceDetailContent";
import { subagentRoleLabels, subagentStatusLabels } from "./SubagentTasks";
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
 * 子 Agent Detail 视图（Master-Detail 下钻）：
 * - 面包屑返回 Master 控制台（与关闭页签解耦）。
 * - 3 个正交子 Tab：「对话流」「契约与验收」「产出变更」。
 * - 非模态联动分屏（linkedView）：打开文件时在右侧工作台内并排显示，不再弹出全屏模态 <dialog> 遮断主对话。
 * - 显式 Context Pill：打开可编辑文件后在输入框上方明确展示定向微调绑定，支持一键解绑。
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
  onClose(): void;
}) {
  const { sessionId, selected, sendKey, modKey, archived, canResume, artifacts, linkedView, onLinkedViewChange } = props;
  const [task, setTask] = useState<TaskRecord>();
  const [attemptId, setAttemptId] = useState(selected.id);
  const [detailTab, setDetailTab] = useState<SubagentDetailTab>(props.initialDetailTab ?? "chat");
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

  // 切换联动文件时重置解绑状态，保证新文件默认显式提示微调绑定。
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

  function switchDetailTab(tab: SubagentDetailTab) {
    setDetailTab(tab);
    props.onDetailTabChange?.(tab);
  }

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

  const tone = task ? statusTone(task.status, Boolean(task.pendingApproval)) : "muted";
  const statusLabel = task ? (task.pendingApproval ? "等待审批" : subagentStatusLabels[task.status]) : "读取中";

  const contextPill = revisionPath ? (
    <div className="subagent-context-pill" role="status">
      <IFile width={12} height={12} aria-hidden />
      <span>定向微调：<code className="mono">{revisionPath}</code></span>
      <button type="button" className="icon-btn" title="取消文件绑定（仅发送普通消息）" aria-label="取消文件绑定"
        onClick={() => setDetachedPath(revisionPath)}>
        <IX width={11} height={11} />
      </button>
    </div>
  ) : undefined;

  const detailPane = (
    <section className="subagent-detail" aria-label={`子 Agent 详情：${selected.name}`}>
      <header className="subagent-detail-head">
        <button type="button" className="subagent-crumb-back" onClick={props.onBack} title="返回子 Agent 列表">
          <IChevron width={13} height={13} aria-hidden />
          <span>子 Agent</span>
        </button>
        <span className="subagent-crumb-sep" aria-hidden>/</span>
        <span className="subagent-detail-icon"><IconPicker value={subagentIcon(selected.id)} size={15} /></span>
        <span className="subagent-detail-title ellipsis">{selected.name}</span>
        {task && <span className="sc-role">{subagentRoleLabels[task.role]}</span>}
        <span className={cx("sc-status", `tone-${tone}`)}>
          <i aria-hidden />
          {statusLabel}
        </span>
        <div className="spacer" />
        {task && !running && task.status !== "queued" && canResume && (
          <div className="subagent-detail-actions">
            {canRetryInThread && (
              <button type="button" className="btn ghost sc-act-btn" disabled={sending} onClick={() => void recoverTask()}>
                {task.status === "interrupted" ? "恢复任务" : "重试任务"}
              </button>
            )}
            <button type="button" className="btn ghost sc-act-btn" disabled={sending}
              title={task.chatActive ? "暂停后续对话发送" : "恢复后续对话发送"}
              onClick={() => void setChatActive(!task.chatActive)}>
              {task.chatActive ? "暂停对话" : "恢复对话"}
            </button>
          </div>
        )}
      </header>

      <div className="subagent-detail-tabs" role="tablist" aria-label="子 Agent 详情视图">
        <button type="button" role="tab" aria-selected={detailTab === "chat"}
          className={detailTab === "chat" ? "on" : ""} onClick={() => switchDetailTab("chat")}>
          对话流
        </button>
        <button type="button" role="tab" aria-selected={detailTab === "contract"}
          className={detailTab === "contract" ? "on" : ""} onClick={() => switchDetailTab("contract")}>
          契约与验收
        </button>
        <button type="button" role="tab" aria-selected={detailTab === "changes"}
          className={detailTab === "changes" ? "on" : ""} onClick={() => switchDetailTab("changes")}>
          产出变更 {changedPaths.length > 0 && <span className="outputs-count">{changedPaths.length}</span>}
        </button>
      </div>

      <div className="subagent-detail-body">
        {detailTab === "chat" ? (
          <LiveStoreContext.Provider value={emptyLiveStore}>
            <ChatPane
              title={selected.name}
              embedded={{
                icon: subagentIcon(selected.id),
                hideHeader: true,
                close: props.onClose,
                ended: !canSend,
                approval: task?.pendingApproval,
                composerTop: contextPill,
                placeholder: task && !task.chatActive ? "恢复对话后即可继续发送消息"
                  : running ? "给子 Agent 补充说明…"
                  : loadingFile ? "正在读取所选文件…"
                  : revisionPath ? `告诉子 Agent 如何调整 ${revisionPath.split("/").pop()}…`
                  : "给子 Agent 发消息…",
                notice: verification ? (
                  <p className="panel-empty" role="status">
                    {revisionStatus[verification.status]}{" "}
                    {verificationPath && <button type="button" className="btn ghost sc-act-btn" onClick={() => openFile(verificationPath)}>打开文件</button>}
                  </p>
                ) : writeVerifications ? (
                  <div className="panel-empty" role="status">
                    {writeVerifications.map((item) => (
                      <div key={item.path}>
                        <code>{item.path}</code> · {revisionStatus[item.status]}{" "}
                        <button type="button" className="btn ghost sc-act-btn" onClick={() => openFile(item.path)}>打开文件</button>
                      </div>
                    ))}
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
        ) : detailTab === "contract" ? (
          <div className="subagent-contract-scroll">
            {!task ? (
              <div className="view-empty">{loadError || "正在读取契约详情…"}</div>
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
                {task.result?.acceptance.length ? (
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
              </div>
            )}
          </div>
        ) : (
          <div className="subagent-contract-scroll">
            {!task ? (
              <div className="view-empty">{loadError || "正在读取变更记录…"}</div>
            ) : !changedPaths.length ? (
              <div className="view-empty">该子 Agent 尚未记录文件写入或修改。</div>
            ) : (
              <div className="subagent-changes-list">
                {verification && (
                  <div className="subagent-change-note">
                    <b>定向微调核验：</b>{revisionStatus[verification.status]}
                  </div>
                )}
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
