"use client";

import { useMemo, useRef, useState } from "react";
import type { SubagentThread, TaskRecord } from "../../../../subagent/subagent-recovery/src/ownership-claim";
import type { SubagentAccess } from "../../../../subagent/subagent-contract/src/role-budget";
import type { Settings, SubagentModelSelection } from "../../../../protocol/src/lib/settings";
import { subagentIcon } from "../../../../protocol/src/lib/agentIcons";
import { api } from "../../lib/client";
import { cx } from "../../utils/cx";
import { IconPicker } from "../sidebar/IconPicker";
import { IArrowUp, IRetry, IStop, IThreads } from "../shared/Icons";
import { ModelSelector } from "../shared/ModelPicker";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupTextarea } from "../shadcn/input-group";
import { formatSubagentStatus, subagentRoleLabels } from "./SubagentTasks";
import type { SubagentSelection } from "./SubagentThreads";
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

/**
 * 子 Agent 会话列表与底部输入页：
 * - 工具栏左侧切换安全访问模式（只读 / 读写与执行），不再做静态业务角色分类；
 * - 工具栏右侧复用主对话完全一致的 ModelSelector（1:1 同模型列表、搜索、厂商栏与思考强度滑块），
 *   支持主 Agent 选 Gemini、子 Agent 选 ChatGPT/DeepSeek 等跨模型协作。
 */
export function SubagentConsole(props: {
  sessionId: string;
  ensureSession(): Promise<string>;
  threads: SubagentThread[];
  loading: boolean;
  loadingOlder: boolean;
  hasMore: boolean;
  error: string;
  enabled: boolean;
  archived: boolean;
  sendKey: "enter" | "mod-enter";
  settings: Settings;
  onUpdateSubagentModel(next: SubagentModelSelection | null): void;
  onManageModels(): void;
  onSelect(task: SubagentSelection): void;
  onLoadOlder(): void;
  onRefresh(): void;
  onSyncTask(record: TaskRecord): void;
}) {
  const { threads, enabled, archived, sendKey, settings } = props;
  const [draft, setDraft] = useState("");
  const [access, setAccess] = useState<SubagentAccess>("workspace");
  const [submitting, setSubmitting] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState("");
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const subDefault = settings.subagentModels?.default;
  const pickerSettings: Settings = useMemo(() => (
    subDefault ? { ...settings, currentModel: subDefault.model, reasoningEffort: subDefault.effort } : settings
  ), [settings, subDefault]);

  const firstApproval = useMemo(() => threads.find((t) => t.awaitingApproval), [threads]);
  const approvalCount = useMemo(() => threads.filter((t) => t.awaitingApproval).length, [threads]);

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

  async function send() {
    const text = draft.trim();
    if (!text || submitting || archived || !enabled) return;
    setSubmitting(true);
    setActionError("");
    try {
      const sid = props.sessionId || await props.ensureSession();
      const created = await api.submitSubagentTask(sid, {
        task: text,
        access,
        ...(subDefault ? { modelOverride: { model: subDefault.model, effort: subDefault.effort } } : {}),
      });
      setDraft("");
      props.onRefresh();
      props.onSelect({ id: created.id, name: created.contract.name || text.slice(0, 24) });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "无法发送给子 Agent");
    } finally {
      setSubmitting(false);
    }
  }

  const canSend = enabled && !archived && !submitting && Boolean(draft.trim());

  return (
    <section className="subagent-console" aria-label="子 Agent">
      <div className="sc-scroll">
        {firstApproval && (
          <button type="button" className="sc-approval-banner"
            onClick={() => props.onSelect({ id: firstApproval.id, name: firstApproval.name })}>
            <i aria-hidden />
            <span className="ellipsis">
              {approvalCount > 1 ? `${approvalCount} 个子 Agent 正在等待审批` : `「${firstApproval.name}」等待审批`}
            </span>
            <b>去处理</b>
          </button>
        )}

        {(actionError || props.error) && <p className="panel-empty sc-error" role="alert">{actionError || props.error}</p>}

        {!threads.length ? (
          <div className="sc-welcome">
            <span className="sc-welcome-ico"><IThreads width={22} height={22} aria-hidden /></span>
            <p className="sc-welcome-title">向子 Agent 发送消息</p>
            <p className="sc-welcome-sub">
              {props.loading ? "正在读取子 Agent…"
                : !enabled ? "开启多智能体模式后，可在这里发起独立对话与任务"
                : "可独立选择模型与思考强度，直接交付网页、代码或分析结论"}
            </p>
          </div>
        ) : (
          <div className="sc-list">
            {threads.map((task) => {
              const tone = statusTone(task.status, task.awaitingApproval);
              const label = task.awaitingApproval ? "待审批" : task.writeReviewPending ? "待核验锁" : formatSubagentStatus(task.status, task.workflow);
              const active = isActive(task.status);
              const canRetry = enabled && !archived && !active && task.status !== "completed";
              const busy = busyId === task.id;
              return (
                <article key={task.id} className={cx("sc-item", `tone-${tone}`)}>
                  <button type="button" className="sc-item-main" title={task.name}
                    onClick={() => props.onSelect({ id: task.id, name: task.name })}>
                    <div className="sc-item-head">
                      <span className="sc-glyph"><IconPicker value={subagentIcon(task.id)} size={15} /></span>
                      <span className="sc-name ellipsis">{task.name}</span>
                      <span className={cx("sc-status", `tone-${tone}`)}>
                        <i aria-hidden />
                        {label}
                      </span>
                    </div>
                    <div className="sc-item-meta">
                      <span>{subagentRoleLabels[task.role] ?? task.role}</span>
                      <span className="sc-meta-sep">·</span>
                      <span className="tnum">{task.estimated ? "~" : ""}{fmtCompactTokens(task.tokens)} tok</span>
                      {task.metrics && <>
                        <span className="sc-meta-sep">·</span>
                        <span className="tnum">{fmtCompactDuration(task.metrics.durationMs)}</span>
                      </>}
                    </div>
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
                </article>
              );
            })}
          </div>
        )}

        {props.hasMore && (
          <button type="button" className="btn ghost sc-more" disabled={props.loadingOlder} onClick={props.onLoadOlder}>
            {props.loadingOlder ? "读取中…" : "加载更早"}
          </button>
        )}
      </div>

      <div className="sc-composer-wrap">
        <form className="composer prompt-composer sc-composer" onSubmit={(e) => { e.preventDefault(); void send(); }}>
          <InputGroup>
            <InputGroupTextarea
              ref={inputRef}
              rows={1}
              value={draft}
              disabled={!enabled || archived || submitting}
              placeholder={archived ? "已归档，恢复后可继续" : !enabled ? "请先开启多智能体模式" : "给子 Agent 发消息…"}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.key !== "Enter") return;
                const mod = e.metaKey || e.ctrlKey;
                if (sendKey === "enter" ? !e.shiftKey && !mod : mod) {
                  e.preventDefault();
                  void send();
                }
              }}
            />
            <InputGroupAddon align="block-end" className="prompt-toolbar sc-toolbar-end">
              <button
                type="button"
                className="sc-role-btn"
                disabled={!enabled || archived}
                title="点击切换子 Agent 访问权限（只读 / 读写与执行）"
                onClick={() => setAccess((current) => (current === "workspace" ? "readonly" : "workspace"))}
              >
                {access === "workspace" ? "读写与执行" : "只读"}
              </button>
              <div className="sc-toolbar-right">
                <ModelSelector
                  settings={pickerSettings}
                  modelDisabled={!enabled || archived}
                  followMain={{
                    active: !subDefault,
                    onSelect: () => props.onUpdateSubagentModel(null),
                  }}
                  onPickModel={(model) => props.onUpdateSubagentModel({ model, effort: "default" })}
                  onPickEffort={(effort) => {
                    const model = subDefault?.model ?? settings.currentModel;
                    props.onUpdateSubagentModel({ model, effort });
                  }}
                  onManage={props.onManageModels}
                />
                <InputGroupButton
                  type="submit"
                  className="prompt-circle prompt-send sc-send-btn"
                  disabled={!canSend}
                  aria-label="发送给子 Agent"
                  title="发送给子 Agent"
                >
                  <IArrowUp width={14} height={14} />
                </InputGroupButton>
              </div>
            </InputGroupAddon>
          </InputGroup>
        </form>
      </div>
    </section>
  );
}
