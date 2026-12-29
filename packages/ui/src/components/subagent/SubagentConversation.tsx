"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Artifact, StoredMessage } from "../../../../protocol/src/lib/shared";
import { joinAttachments, type PendingAttachment } from "../../../../protocol/src/lib/attachments";
import type { CommandApprovalMode, Settings, SubagentModelSelection } from "../../../../protocol/src/lib/settings";
import type { View } from "../../../../protocol/src/lib/outputs";
import { subagentIcon } from "../../../../protocol/src/lib/agentIcons";
import type { TaskRecord } from "../../../../subagent/subagent-recovery/src/ownership-claim";
import { api } from "../../lib/client";
import { emptyLiveStore, LiveStoreContext } from "../../lib/live";
import { cx } from "../../utils/cx";
import { ChatPane, type ComposerMenu } from "../chat/ChatPane";
import { Canvas } from "../outputs/Canvas";
import { ModelSelector } from "../shared/ModelPicker";
import { PermissionPicker, permissionOverrideForPick } from "../shared/PermissionPicker";
import { IconPicker } from "../sidebar/IconPicker";
import { IChevron, IFile, IX } from "../shared/Icons";
import { formatSubagentStatus } from "./SubagentTasks";
import { statusTone } from "./SubagentConsole";
import type { SubagentSelection } from "./SubagentThreads";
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
 * 子 Agent 对话视图（与主对话保持 1:1 一致的心智）：
 * - 新建草稿模式（selected.id 为空）展示居中欢迎态与圆角输入框，可独立切换模型与思考强度；
 * - 发送首条消息后自动创建线程并就地晋升为实时运行的子 Agent 对话；
 * - 点击产出物芯片或文件会打开超大聚焦弹窗（左全高预览/源码/改动，右完整子 Agent 对话），退出弹窗不改变运行状态。
 */
export function SubagentConversation(props: {
  sessionId: string;
  ensureSession(): Promise<string>;
  selected: SubagentSelection;
  sendKey: "enter" | "mod-enter";
  modKey: string;
  archived: boolean;
  canResume: boolean;
  artifacts: Artifact[];
  settings: Settings;
  chatSettings?: Settings;
  sessionCommandApproval?: CommandApprovalMode;
  onUpdateSubagentModel(next: SubagentModelSelection | null): void;
  onManageModels(): void;
  composerMenu: ComposerMenu;
  linkedView?: View | null;
  onLinkedViewChange(view: View | null): void;
  onSyncTask?(record: TaskRecord): void;
  onPromoteDraft?(task: { id: string; name: string }): void;
  onRefreshSubagents?(): void;
  onBack(): void;
  embeddedInTab?: boolean;
  onClose(): void;
}) {
  const { sessionId, selected, sendKey, modKey, archived, canResume, artifacts, settings, linkedView, onLinkedViewChange } = props;
  const baseSettings = props.chatSettings ?? settings;
  const [task, setTask] = useState<TaskRecord>();
  const [attemptId, setAttemptId] = useState(selected.id);
  const isDraft = !attemptId;
  // 每个独立线程维护自身的模型覆写，不再写入全局 settings.subagentModels.default 以免串改其他线程与普通对话。
  const [localModel, setLocalModel] = useState<SubagentModelSelection | null | undefined>(undefined);
  const [localApproval, setLocalApproval] = useState<CommandApprovalMode | null | undefined>(undefined);
  useEffect(() => {
    setLocalModel(undefined);
    setLocalApproval(undefined);
  }, [selected.id]);
  const inheritedApproval: CommandApprovalMode = props.sessionCommandApproval ?? settings.commandApproval;
  const inheritedApprovalLabel = props.sessionCommandApproval ? "跟随主对话" : "来自设置";
  const effectiveApproval: CommandApprovalMode = localApproval === undefined
    ? (task?.contract.commandApproval ?? inheritedApproval)
    : (localApproval ?? inheritedApproval);
  const effectiveOverride: SubagentModelSelection | null = useMemo(() => {
    if (localModel !== undefined) return localModel;
    if (!isDraft && task?.contract.modelOverride?.model) {
      return {
        model: task.contract.modelOverride.model,
        effort: task.contract.modelOverride.effort ?? "default",
      };
    }
    return null;
  }, [localModel, isDraft, task]);
  const pickerSettings: Settings = useMemo(() => (
    effectiveOverride ? { ...baseSettings, currentModel: effectiveOverride.model, reasoningEffort: effectiveOverride.effort } : baseSettings
  ), [baseSettings, effectiveOverride]);
  const [fileEditable, setFileEditable] = useState<boolean | null>(null);
  const [detachedPath, setDetachedPath] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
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
  const canSend = isDraft
    ? (canResume && !archived && !sending)
    : (!!task?.chatActive && (running || canResume && task.status !== "queued" && !loadingFile));

  const verification = task?.revisionVerification;
  const verificationPath = verification?.path;
  // 顶部核验区仅保留真实异常或保护锁定场景；正常 matches-expected 由消息流内 TurnFileChanges 展示，避免重复刷屏。
  const abnormalRevision = verification && verification.status !== "matches-expected" ? verification : undefined;
  const abnormalWrites = !verification && task?.writeVerifications?.length
    ? task.writeVerifications.filter((item) => item.status !== "matches-expected" && (task.writeReviewPending || item.status !== "matches-before"))
    : [];

  const messages = useMemo(() => {
    const items = [...(task?.messages ?? []), ...(task?.pendingMessages ?? [])];
    const known = new Set(items.map(({ id }) => id));
    return [...items, ...accepted.filter(({ id }) => !known.has(id))];
  }, [task, accepted]);

  useEffect(() => {
    if (linkedFilePath) setDetachedPath(null);
  }, [linkedFilePath]);

  // 超大弹窗打开期间监听冒泡阶段 Escape（内部 ModelSelector / IconPicker 等捕获阶段浮层优先关闭）。
  useEffect(() => {
    if (!linkedView) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      onLinkedViewChange(null);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [linkedView, onLinkedViewChange]);

  const { onSyncTask } = props;
  // 通过 ref 持有最新回写回调，避免父组件重渲染产生新函数引用时打断轮询并立刻重拉。
  const onSyncTaskRef = useRef(onSyncTask);
  onSyncTaskRef.current = onSyncTask;
  useEffect(() => {
    if (!sessionId || !attemptId) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const { task: current } = await api.subagentConversation(sessionId, attemptId, controller.signal);
        if (controller.signal.aborted) return;
        setTask((previous) => current.messages || previous?.id !== current.id ? current : { ...current, messages: previous.messages });
        onSyncTaskRef.current?.(current);
        setLoadError(null);
        if (current.status === "running" || current.status === "queued") timer = setTimeout(refresh, 900);
      } catch (err) {
        if (controller.signal.aborted) return;
        setLoadError(err instanceof Error ? err.message : "无法读取线程对话");
        timer = setTimeout(refresh, 2000);
      }
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [sessionId, attemptId]);

  useLayoutEffect(() => {
    if (!canSend || !focusAfterResume.current) return;
    focusAfterResume.current = false;
    inputRef.current?.focus();
  }, [canSend]);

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
    if (isDraft) return;
    setSending(true);
    setError(null);
    try {
      openAttempt(await api.submitSubagentTask(sessionId, { retryTaskId: attemptId }));
    } catch (err) { setError(err instanceof Error ? err.message : "无法恢复子任务"); }
    finally { setSending(false); }
  }

  function attach(files: File[]) {
    if (!files.length || archived) return;
    const items: PendingAttachment[] = files.map((f, i) => ({
      key: `${Date.now()}:${i}:${Math.random().toString(36).slice(2, 6)}`,
      name: f.name,
      size: f.size,
    }));
    setAttachments((l) => [...l, ...items]);
    const sidPromise = sessionId ? Promise.resolve(sessionId) : props.ensureSession();
    items.forEach((it, i) => {
      const f = files[i];
      const patch = (next: Partial<PendingAttachment>) => setAttachments((l) => l.map((a) => (a.key === it.key ? { ...a, ...next } : a)));
      if (f.size > 50 * 1024 * 1024) { patch({ error: "超过 50 MB" }); return; }
      sidPromise.then((sid) => api.upload(sid, [f])).then(
        ([res]) => patch({ path: res.path, name: res.name }),
        (e) => patch({ error: e instanceof Error ? e.message : "上传失败" }),
      );
    });
    inputRef.current?.focus();
  }

  function removeAttachment(key: string) {
    setAttachments((l) => l.filter((a) => a.key !== key));
  }

  async function send() {
    const text = draft.trim();
    const hasPending = attachments.some((a) => !a.path && !a.error);
    const hasError = attachments.some((a) => !!a.error);
    const readyPaths = attachments.filter((a) => a.path).map((a) => a.path!);
    const payload = joinAttachments(text, readyPaths);
    if (!canSend || sending || hasPending || hasError || (!text && !readyPaths.length)) return;
    setSending(true);
    setError(null);
    try {
      if (isDraft) {
        const sid = sessionId || await props.ensureSession();
        const created = await api.submitSubagentTask(sid, {
          task: payload,
          access: "workspace",
          ...(effectiveOverride ? { modelOverride: { model: effectiveOverride.model, effort: effectiveOverride.effort } } : {}),
          ...(localApproval ? { commandApproval: localApproval } : {}),
        });
        const nextName = created.contract.name || (text || readyPaths[0]?.split("/").pop() || "新线程").slice(0, 24);
        onSyncTask?.(created);
        props.onRefreshSubagents?.();
        setDraft("");
        setAttachments([]);
        setTask(created);
        setAttemptId(created.id);
        props.onPromoteDraft?.({ id: created.id, name: nextName });
        return;
      }
      if (running) {
        const { message } = await api.sendSubagentMessage(sessionId, attemptId, payload);
        setAccepted((previous) => [...previous, message]);
      } else {
        const next = await api.submitSubagentTask(sessionId, {
          continueTaskId: attemptId,
          message: payload,
          path: revisionPath,
          modelOverride: effectiveOverride ? { model: effectiveOverride.model, effort: effectiveOverride.effort } : null,
          ...(localApproval !== undefined ? { commandApproval: localApproval } : {}),
        });
        openAttempt(next, payload);
      }
      setDraft((current) => current.trim() === text ? "" : current);
      setAttachments([]);
    } catch (err) { setError(err instanceof Error ? err.message : "无法发送消息"); }
    finally { setSending(false); }
  }

  async function pickApproval(mode: CommandApprovalMode) {
    if (archived) return;
    const override = permissionOverrideForPick(mode, inheritedApproval);
    const prev = localApproval;
    setLocalApproval(override);
    if (isDraft || !sessionId || !attemptId) return;
    setError(null);
    try {
      const { task: updated } = await api.setSubagentCommandApproval(sessionId, attemptId, override);
      setTask((current) => {
        if (current?.id !== attemptId) return current;
        const next = {
          ...current,
          ...updated,
          messages: current.messages,
          revisionVerification: current.revisionVerification,
          writeVerifications: current.writeVerifications,
        };
        onSyncTaskRef.current?.(next);
        return next;
      });
    } catch (err) {
      setLocalApproval(prev);
      setError(err instanceof Error ? err.message : "无法保存线程命令权限");
    }
  }

  async function acknowledgeWrites() {
    if (isDraft) return;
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
    if (isDraft) return;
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
    } catch (err) { setError(err instanceof Error ? err.message : "无法切换线程对话状态"); }
    finally { setSending(false); }
  }

  const tone = task ? statusTone(task.status, Boolean(task.pendingApproval)) : "muted";
  const statusLabel = isDraft ? "待启动" : task ? formatSubagentStatus(task.status, task.workflow, Boolean(task.pendingApproval)) : "读取中";
  const liveStatus = task && (running || task.status === "queued") && task.workflow &&
    ["waiting", "verifying", "stopping", "paused"].includes(task.workflow.state);
  const writesSafe = !task?.writeAttempts?.length ||
    (!!task.writeVerifications?.length && task.writeVerifications.every(({ status }) => status === "matches-expected" || status === "matches-before"));
  const canRetryInThread = !!task && (task.chatActive || task.status === "interrupted") && !running && task.status !== "queued" && task.status !== "completed" &&
    canResume && !verification && task.assignment?.mode !== "revision" && writesSafe;

  const composerTop = (
    <>
      {task && !task.chatActive && !running && task.status !== "queued" && canResume && (
        <div className="subagent-paused-bar" role="status">
          <span>该线程对话已暂停</span>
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
    </>
  );

  const renderDetailPane = (inSpotlight: boolean) => (
    <section className="subagent-detail" aria-label={`线程对话：${selected.name}`}>
      <header className={props.embeddedInTab && !inSpotlight ? "subagent-detail-subbar" : "subagent-detail-bar"}>
        {!props.embeddedInTab && !inSpotlight && (
          <button type="button" className="icon-btn subagent-crumb-back" onClick={props.onBack} title="返回线程列表" aria-label="返回线程列表">
            <IChevron width={14} height={14} aria-hidden />
          </button>
        )}
        {(!props.embeddedInTab || inSpotlight) && (
          <>
            <span className="subagent-detail-icon"><IconPicker value={subagentIcon(selected.id || "draft")} size={15} /></span>
            <span className="subagent-detail-title ellipsis">{selected.name}</span>
          </>
        )}
        <span className={cx("sc-status subagent-detail-status", `tone-${tone}`)} title={statusLabel}>
          <i aria-hidden />
          {running && task ? `${task.progress.steps}/${task.limits.steps}` : statusLabel}
        </span>
        <div className="spacer" />
        {inSpotlight ? (
          <button type="button" className="icon-btn subagent-head-btn" title="退出弹窗 Esc" aria-label="退出弹窗"
            onClick={() => onLinkedViewChange(null)}>
            <IX width={15} height={15} />
          </button>
        ) : !props.embeddedInTab && (
          <button type="button" className="icon-btn subagent-head-btn" title="关闭" aria-label="关闭"
            onClick={props.onClose}>
            <IX width={15} height={15} />
          </button>
        )}
      </header>

      <div className="subagent-detail-body">
        <LiveStoreContext.Provider value={emptyLiveStore}>
          <ChatPane
            title={selected.name}
            composerMenu={props.composerMenu}
            embedded={{
              icon: subagentIcon(selected.id || "draft"),
              hideHeader: true,
              close: props.onClose,
              ended: !canSend,
              approval: task?.pendingApproval,
              composerTop,
              welcomeTitle: isDraft ? "新线程" : undefined,
              welcomeSub: isDraft ? "可独立选择模型与思考强度，发送首条消息立即启动" : undefined,
              allowAttach: true,
              placeholder: isDraft ? "输入任务，发送后立即启动线程…"
                : task && !task.chatActive ? "恢复线程对话后即可继续发送消息"
                : running ? "给线程补充说明…"
                : loadingFile ? "正在读取所选文件…"
                : revisionPath ? `告诉线程如何调整 ${revisionPath.split("/").pop()}…`
                : "给线程发消息…",
              notice: abnormalRevision || abnormalWrites.length > 0 || task?.writeReviewPending || liveStatus ? (
                <div className="panel-empty" role="status">
                  {liveStatus && <div>当前状态：{statusLabel}{task.workflow && task.workflow.epoch > 0 ? `（第 ${task.workflow.epoch} 代）` : ""}</div>}
                  {abnormalRevision && <div>
                    {revisionStatus[abnormalRevision.status]}{" "}
                    {verificationPath && <button type="button" className="btn ghost" onClick={() => openFile(verificationPath)}>打开文件</button>}
                  </div>}
                  {abnormalWrites.length > 0 && (
                    <details className="subagent-write-alert">
                      <summary>{abnormalWrites.length} 个写入文件需要核对</summary>
                      <div className="subagent-write-alert-list">
                        {abnormalWrites.map((item) => (
                          <div key={item.path}>
                            <code>{item.path}</code> · {revisionStatus[item.status]}{" "}
                            <button type="button" className="btn ghost" onClick={() => openFile(item.path)}>打开文件</button>
                          </div>
                        ))}
                      </div>
                    </details>
                  )}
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
            loading={!isDraft && !task && !loadError}
            error={error || loadError}
            onDismissError={() => { setError(null); setLoadError(null); }}
            draft={draft}
            setDraft={setDraft}
            inputRef={inputRef}
            sendKey={sendKey}
            modKey={modKey}
            permissionSelector={
              <PermissionPicker
                scope="thread"
                value={effectiveApproval}
                inherited={inheritedApproval}
                inheritedLabel={inheritedApprovalLabel}
                disabled={archived}
                onChange={(mode) => void pickApproval(mode)}
              />
            }
            modelSelector={
              <ModelSelector
                settings={pickerSettings}
                modelDisabled={archived || !canResume}
                followMain={{
                  active: !effectiveOverride,
                  onSelect: () => setLocalModel(null),
                }}
                onPickModel={(model) => setLocalModel({ model, effort: "default" })}
                onPickEffort={(effort) => {
                  const model = effectiveOverride?.model ?? baseSettings.currentModel;
                  setLocalModel({ model, effort });
                }}
                onManage={props.onManageModels}
              />
            }
            queue={[]}
            queueReady={running}
            queueBusy={sending}
            onSend={() => void send()}
            onSteer={noop}
            onRemoveQueued={noop}
            onContinueQueue={noop}
            attachments={attachments}
            onAttach={attach}
            onRemoveAttachment={removeAttachment}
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
      </div>
    </section>
  );

  // 超大独立聚焦弹窗：左全高 Canvas（顶部可切换 预览 / 源码 / 改动），右完整子 Agent 对话与输入框；
  // 退出弹窗仅清理 linkedView，不中断任务、不改变子 Agent 状态、不丢失草稿与上下文。
  if (linkedView) {
    const linkedTitle = linkedView.type === "file"
      ? linkedView.path.split(/[/\\]/).pop() || linkedView.path
      : artifacts.find((a) => a.id === linkedView.id)?.title || "产出物";
    return (
      <>
        <div className="subagent-spotlight-placeholder" role="status">
          <IFile width={18} height={18} aria-hidden />
          <span>正在独立弹窗中查看 <code className="mono">{linkedTitle}</code></span>
          <button type="button" className="btn ghost" onClick={() => onLinkedViewChange(null)}>
            返回工作台视图
          </button>
        </div>
        {typeof document !== "undefined" && createPortal(
          <div
            className="subagent-spotlight-mask"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) onLinkedViewChange(null);
            }}
          >
            <div
              className="subagent-spotlight-modal"
              role="dialog"
              aria-modal="true"
              aria-label={`${selected.name} · ${linkedTitle}`}
            >
              <div className="subagent-spotlight-canvas">
                <Canvas
                  sessionId={sessionId}
                  view={linkedView}
                  artifacts={artifacts}
                  messages={messages}
                  refreshKey={`${attemptId}:${messages.filter(({ role, status }) => role === "tool" && status === "ok").length}`}
                  hideClose
                  onRevisionAvailability={setFileEditable}
                  onOpenFile={openFile}
                  onClose={() => onLinkedViewChange(null)}
                />
              </div>
              <div className="subagent-spotlight-chat">{renderDetailPane(true)}</div>
            </div>
          </div>,
          document.body,
        )}
      </>
    );
  }

  return renderDetailPane(false);
}
