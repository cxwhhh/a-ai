"use client";

import { useEffect, useRef, useState } from "react";
import type { OutputItem } from "../../../../protocol/src/lib/outputs";
import type { SubagentThread } from "../../../../subagent/subagent-recovery/src/ownership-claim";
import { api, type SessionControls } from "../../lib/client";
import { cx } from "../../utils/cx";
import {
  IChevron,
  ICircleCheck,
  ICircleX,
  IClip,
  IDiffDoc,
  IFile,
  IGlobe,
  ILayers,
  IMoreV,
  IPlus,
  IPuzzle,
  IRetry,
  ITerminal,
} from "../shared/Icons";
import type { SessionContextSummary } from "./session-context";
import "./ContextPopover.css";

const DEFAULT_VISIBLE = 5;

function dirName(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts[parts.length - 1] || path;
}

/**
 * 图一：三段式工作台总览浮层（Overview / Subagents / Background Tasks）。
 * - Overview：集中列出 Review（带内联增删行）、Files、有数据时显露的 Outputs/Sources、Terminal、Browser、Plugins。
 * - Subagents：展示当前会话的子 Agent 线程及状态（圆圈勾/叉、运行中呼吸点、待审批警示点），支持展开收起。
 * - Background Tasks：合并实时活跃后台终端与 run_command 历史命令，点击直达 Terminal 页签。
 */
export function ContextPopover(props: {
  open: boolean;
  sessionId: string;
  context: SessionContextSummary;
  outputs: OutputItem[];
  threads: SubagentThread[];
  /** 仅项目内对话启用独立线程区块；常规对话隐藏该区块。 */
  threadsEnabled?: boolean;
  onOpenChanges(): void;
  onOpenFiles(): void;
  onOpenSources(): void;
  onOpenOutputs(): void;
  onOpenTerminal(terminalId?: string): void;
  onOpenAgents(): void;
  onOpenSubagent(task: { id: string; name: string }): void;
  onOpenBrowser(url: string): void;
  onOpenPlugins(): void;
  onOpenNewTab(): void;
  onClose(): void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [controls, setControls] = useState<SessionControls>();
  const [controlsError, setControlsError] = useState("");
  const [controlsBusy, setControlsBusy] = useState(false);
  const [controlsRevision, setControlsRevision] = useState(0);
  const [showAllSubagents, setShowAllSubagents] = useState(false);
  const [showAllTasks, setShowAllTasks] = useState(false);
  const [bgExpanded, setBgExpanded] = useState(false);

  // 点击外部或按 Escape 收起浮层；触发按钮自身交由其 onClick 切换
  useEffect(() => {
    if (!props.open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target || ref.current?.contains(target)) return;
      if ((target as Element).closest?.("[data-context-popover-trigger]")) return;
      props.onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        props.onClose();
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [props.open, props.onClose]);

  // 展开时按需拉取当前会话的工具授权与活跃后台终端；收起或切换会话时立即取消请求
  useEffect(() => {
    if (!props.open || !props.sessionId) {
      setControls(undefined);
      setControlsError("");
      return;
    }
    const controller = new AbortController();
    setControlsError("");
    api.sessionControls(props.sessionId, undefined, controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) setControls(data);
      },
      () => {
        if (!controller.signal.aborted) setControlsError("读取失败，请刷新");
      },
    );
    return () => controller.abort();
  }, [props.open, props.sessionId, controlsRevision]);

  async function actControls(operation: () => Promise<unknown>) {
    setControlsBusy(true);
    setControlsError("");
    try {
      await operation();
      setControlsRevision((n) => n + 1);
    } catch (e) {
      setControlsError(e instanceof Error ? e.message : "操作失败");
    } finally {
      setControlsBusy(false);
    }
  }

  if (!props.open) return null;

  const grants = controls?.grants ?? [];
  const activeTerminals = controls?.terminals ?? [];

  const { context, outputs, threads } = props;
  const hasChanges = context.changes.files.length > 0;
  const hasOutputs = outputs.length > 0;
  const hasSources = context.sources.total > 0;

  const visibleThreads = showAllSubagents ? threads : threads.slice(0, DEFAULT_VISIBLE);
  const bgTasks: {
    key: string;
    label: string;
    title: string;
    kind: "running" | "ok" | "stopped";
    terminalId?: string;
  }[] = [
    ...activeTerminals.map((t) => ({
      key: `live:${t.id}`,
      label: dirName(t.cwd) || `Terminal ${t.id.slice(0, 8)}`,
      title: `${t.cwd} (${t.id.slice(0, 8)})`,
      kind: "running" as const,
      terminalId: t.id,
    })),
    ...context.terminals.map((item) => ({
      key: `hist:${item.id}`,
      label: item.command,
      title: item.command,
      kind: item.status === "running"
        ? "running" as const
        : item.exitCode === 0 && !item.timedOut
          ? "ok" as const
          : "stopped" as const,
    })),
  ];
  const visibleTasks = showAllTasks ? bgTasks : bgTasks.slice(0, DEFAULT_VISIBLE);

  const closeAnd = (fn: () => void) => () => {
    props.onClose();
    fn();
  };

  return (
    <div ref={ref} className="wb-ctx-pop" role="dialog" aria-label="当前会话模块" data-panel data-context-popover="1">
      {/* Section 1: Overview */}
      <section className="wb-ctx-group">
        <div className="wb-ctx-group-head">
          <span className="wb-ctx-head-title">Overview</span>
          <button
            type="button"
            className="icon-btn wb-ctx-head-act"
            title="打开新标签页"
            aria-label="打开新标签页"
            onClick={closeAnd(props.onOpenNewTab)}
          >
            <IMoreV width={14} height={14} />
          </button>
        </div>

        <button type="button" className="wb-ctx-row" onClick={closeAnd(props.onOpenChanges)}>
          <IDiffDoc width={15} height={15} className="wb-ctx-row-ico" aria-hidden />
          <span className="wb-ctx-row-inline">
            <span className="wb-ctx-row-label">Review</span>
            {hasChanges && (
              <span className="wb-diff-stat tnum">
                <b className="add">+{context.changes.totalAdd.toLocaleString()}</b>
                <b className="del">-{context.changes.totalDel.toLocaleString()}</b>
              </span>
            )}
          </span>
        </button>

        <button type="button" className="wb-ctx-row" onClick={closeAnd(props.onOpenFiles)}>
          <IFile width={15} height={15} className="wb-ctx-row-ico" aria-hidden />
          <span className="wb-ctx-row-label ellipsis">Files</span>
        </button>

        {hasOutputs && (
          <button type="button" className="wb-ctx-row" onClick={closeAnd(props.onOpenOutputs)}>
            <ILayers width={15} height={15} className="wb-ctx-row-ico" aria-hidden />
            <span className="wb-ctx-row-label ellipsis">Outputs</span>
            <span className="wb-ctx-pill tnum">{outputs.length}</span>
          </button>
        )}

        {hasSources && (
          <button type="button" className="wb-ctx-row" onClick={closeAnd(props.onOpenSources)}>
            <IClip width={15} height={15} className="wb-ctx-row-ico" aria-hidden />
            <span className="wb-ctx-row-label ellipsis">Sources</span>
            <span className="wb-ctx-pill tnum">{context.sources.total}</span>
          </button>
        )}

        <button type="button" className="wb-ctx-row" onClick={closeAnd(() => props.onOpenTerminal())}>
          <ITerminal width={15} height={15} className="wb-ctx-row-ico" aria-hidden />
          <span className="wb-ctx-row-label ellipsis">Terminal</span>
          {activeTerminals.length > 0 && (
            <span className="wb-ctx-pill tnum">{activeTerminals.length}</span>
          )}
        </button>

        <button type="button" className="wb-ctx-row" onClick={closeAnd(() => props.onOpenBrowser(""))}>
          <IGlobe width={15} height={15} className="wb-ctx-row-ico" aria-hidden />
          <span className="wb-ctx-row-label ellipsis">Browser</span>
        </button>

        <button type="button" className="wb-ctx-row" onClick={closeAnd(props.onOpenPlugins)}>
          <IPuzzle width={15} height={15} className="wb-ctx-row-ico" aria-hidden />
          <span className="wb-ctx-row-label ellipsis">Plugins</span>
          <IChevron width={13} height={13} className="wb-ctx-chevron" aria-hidden />
        </button>
      </section>

      {/* Section 2: 独立工作线程（仅项目内可用） */}
      {props.threadsEnabled !== false && (
      <section className="wb-ctx-group">
        <div className="wb-ctx-group-head">
          <span className="wb-ctx-head-title">
            <span>线程</span>
            <span className="wb-ctx-pill tnum">{threads.length}</span>
          </span>
          <button
            type="button"
            className="icon-btn wb-ctx-head-act"
            title="管理线程"
            aria-label="管理线程"
            onClick={closeAnd(props.onOpenAgents)}
          >
            <IPlus width={13} height={13} />
          </button>
        </div>

        {threads.length === 0 ? (
          <button type="button" className="wb-ctx-empty-row" onClick={closeAnd(props.onOpenAgents)}>
            暂无线程
          </button>
        ) : (
          <>
            {visibleThreads.map((task) => {
              const isApproval = Boolean(task.awaitingApproval);
              const isRunning = task.status === "running" || task.status === "queued";
              const isOk = task.status === "completed";
              return (
                <button
                  key={task.id}
                  type="button"
                  className="wb-ctx-row"
                  title={task.name}
                  onClick={closeAnd(() => props.onOpenSubagent({ id: task.id, name: task.name }))}
                >
                  <span
                    className={cx(
                      "wb-ctx-status-ico",
                      isApproval ? "tone-approval" : isRunning ? "tone-active" : isOk ? "tone-ok" : "tone-err",
                    )}
                    aria-hidden
                  >
                    {isApproval || isRunning ? (
                      <i className="wb-ctx-dot" />
                    ) : isOk ? (
                      <ICircleCheck width={14} height={14} />
                    ) : (
                      <ICircleX width={14} height={14} />
                    )}
                  </span>
                  <span className="wb-ctx-row-label ellipsis">{task.name}</span>
                </button>
              );
            })}
            {threads.length > DEFAULT_VISIBLE && (
              <button
                type="button"
                className="wb-ctx-toggle"
                onClick={() => setShowAllSubagents((v) => !v)}
              >
                {showAllSubagents ? "See less" : "See more"}
              </button>
            )}
          </>
        )}
      </section>
      )}

      {/* Section 3: Background Tasks */}
      <section className="wb-ctx-group">
        <button
          type="button"
          className="wb-ctx-group-toggle"
          aria-expanded={bgExpanded}
          onClick={() => setBgExpanded((v) => !v)}
        >
          <span className="wb-ctx-head-title">
            <span>Background Tasks</span>
            <span className="wb-ctx-pill tnum">{bgTasks.length}</span>
          </span>
          <IChevron width={13} height={13} className={cx("wb-ctx-fold-ico", bgExpanded && "open")} aria-hidden />
        </button>

        {bgExpanded && (bgTasks.length === 0 ? (
          <button type="button" className="wb-ctx-empty-row" onClick={closeAnd(() => props.onOpenTerminal())}>
            暂无后台任务 · 打开终端
          </button>
        ) : (
          <>
            {visibleTasks.map((task) => (
              <button
                key={task.key}
                type="button"
                className="wb-ctx-row"
                title={task.title}
                onClick={closeAnd(() => props.onOpenTerminal(task.terminalId))}
              >
                <span
                  className={cx(
                    "wb-ctx-status-ico",
                    task.kind === "running" ? "tone-active" : task.kind === "ok" ? "tone-ok" : "tone-muted",
                  )}
                  aria-hidden
                >
                  {task.kind === "running" ? (
                    <ITerminal width={14} height={14} />
                  ) : task.kind === "ok" ? (
                    <ICircleCheck width={14} height={14} />
                  ) : (
                    <ICircleX width={14} height={14} />
                  )}
                </span>
                <span className="wb-ctx-row-label ellipsis">{task.label}</span>
              </button>
            ))}
            {bgTasks.length > DEFAULT_VISIBLE && (
              <button
                type="button"
                className="wb-ctx-toggle"
                onClick={() => setShowAllTasks((v) => !v)}
              >
                {showAllTasks ? "See less" : "See more"}
              </button>
            )}
          </>
        ))}
      </section>

      {/* Section 4: 工具与权限（仅保留本会话临时授权撤销与后台终端停止） */}
      <section className="wb-ctx-group">
        <div className="wb-ctx-group-head">
          <span className="wb-ctx-head-title">
            <span>工具与权限</span>
            <span className="wb-ctx-pill tnum">{grants.length + activeTerminals.length}</span>
          </span>
          {props.sessionId && (
            <button
              type="button"
              className="icon-btn wb-ctx-head-act"
              title="刷新状态"
              aria-label="刷新状态"
              disabled={controlsBusy}
              onClick={() => {
                setControlsError("");
                setControlsRevision((n) => n + 1);
              }}
            >
              <IRetry width={13} height={13} />
            </button>
          )}
        </div>

        {props.sessionId && (
          <>
            {controlsError && <div className="wb-ctx-note err" role="alert">{controlsError}</div>}
            {!controls && !controlsError && <div className="wb-ctx-note" role="status">读取中…</div>}
            {controls && grants.length === 0 && activeTerminals.length === 0 && (
              <div className="wb-ctx-note">暂无临时授权或运行中终端</div>
            )}
            {controls && (grants.length > 0 || activeTerminals.length > 0) && (
              <>
                {grants.length > 0 && (
                  <>
                    <div className="wb-ctx-subhead">
                      <span>本会话临时授权</span>
                      <span className="wb-ctx-pill tnum">{grants.length}</span>
                    </div>
                    {grants.map((g) => (
                      <button
                        key={g.tool}
                        type="button"
                        className="wb-ctx-row"
                        disabled={controlsBusy}
                        onClick={() => void actControls(() => api.sessionControls(props.sessionId, g.tool))}
                      >
                        <span className="wb-ctx-row-label ellipsis">
                          {g.tool} · {new Date(g.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} 到期
                        </span>
                        <span className="wb-ctx-action">撤销</span>
                      </button>
                    ))}
                    <div className="wb-ctx-note">撤销仅影响后续审批，不会停止已启动的任务。</div>
                  </>
                )}

                {activeTerminals.length > 0 && (
                  <>
                    <div className="wb-ctx-subhead">
                      <span>后台终端</span>
                      <span className="wb-ctx-pill tnum">{activeTerminals.length}</span>
                    </div>
                    {activeTerminals.map((t) => (
                      <button
                        key={t.id}
                        type="button"
                        className="wb-ctx-row"
                        disabled={controlsBusy || t.stopping}
                        title={t.cwd}
                        onClick={() => void actControls(() => api.stopTerminal(props.sessionId, t.id))}
                      >
                        <span className="wb-ctx-row-label ellipsis">
                          {t.id.slice(0, 8)} · {t.cwd}
                        </span>
                        <span className="wb-ctx-action">{t.stopping ? "停止中" : "停止"}</span>
                      </button>
                    ))}
                  </>
                )}
              </>
            )}
          </>
        )}
      </section>
    </div>
  );
}
