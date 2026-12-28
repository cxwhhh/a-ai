"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { api, type SessionControls } from "../../lib/client";
import { useLiveOutput } from "../../lib/live";
import { cx } from "../../utils/cx";
import { IRetry, IStop } from "../shared/Icons";
import type { TerminalCommandLog } from "./session-context";
import "./TerminalPage.css";

/**
 * 浏览器标准模块页：终端（统一整屏等宽输出画布）。
 * - 默认展示本会话全部 run_command 的连续终端回显（按执行时间正序排列，支持流式增量输出），不再为每条命令套独立卡片框。
 * - 若存在活跃后台 PTY，可在顶栏切换查看实时 PTY 输出并执行停止操作。
 */
export function TerminalPage(props: {
  sessionId: string;
  history: TerminalCommandLog[];
  initialTerminalId?: string;
}) {
  const { sessionId, history } = props;
  const [controls, setControls] = useState<SessionControls>();
  const [selectedId, setSelectedId] = useState<string>(props.initialTerminalId ?? "");
  const [output, setOutput] = useState("");
  const [statusNote, setStatusNote] = useState("");
  const [error, setError] = useState("");
  const [refreshTick, setRefreshTick] = useState(0);
  const [busyStop, setBusyStop] = useState(false);

  const screenRef = useRef<HTMLDivElement>(null);
  const nearBottomRef = useRef(true);

  // 从浮层 Background Tasks 点选具体终端时，复用已打开的 Terminal 页签也同步选中目标
  useEffect(() => {
    if (props.initialTerminalId) setSelectedId(props.initialTerminalId);
  }, [props.initialTerminalId]);

  // 拉取当前会话活跃后台终端列表
  useEffect(() => {
    if (!sessionId) return;
    const controller = new AbortController();
    api.sessionControls(sessionId, undefined, controller.signal).then((data) => {
      if (controller.signal.aborted) return;
      setControls(data);
      setError("");
      if (selectedId && !data.terminals.some((t) => t.id === selectedId) && !props.initialTerminalId) {
        setSelectedId("");
      }
    }, () => {
      if (!controller.signal.aborted) setError("无法读取活跃终端列表");
    });
    return () => controller.abort();
  }, [sessionId, refreshTick]); // eslint-disable-line react-hooks/exhaustive-deps

  // 选中活跃终端时增量拉取 PTY 输出
  useEffect(() => {
    if (!sessionId || !selectedId) { setOutput(""); setStatusNote(""); return; }
    const controller = new AbortController();
    let cursor = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setOutput("");
    setStatusNote("");

    async function poll() {
      try {
        const page = await api.terminalPage(sessionId, selectedId, cursor, "", controller.signal);
        if (controller.signal.aborted) return;
        cursor = page.next_cursor;
        if (page.output) setOutput((prev) => prev + page.output);
        if (page.final_status) {
          setStatusNote(`已结束（${page.final_status}）`);
        } else {
          setStatusNote("运行中");
          timer = setTimeout(poll, 1200);
        }
      } catch (err) {
        if (!controller.signal.aborted) setStatusNote(err instanceof Error ? err.message : "日志读取失败");
      }
    }

    void poll();
    return () => {
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [sessionId, selectedId, refreshTick]);

  // history 来自 buildSessionContext（最新在前），终端回显按真实执行顺序正序展示（最旧在上、最新在下）
  const chronological = useMemo(() => [...history].reverse(), [history]);
  const activeTerminals = controls?.terminals ?? [];
  const activeSelected = activeTerminals.find((t) => t.id === selectedId);

  // 输出更新时若用户位于底部附近则自动滚动跟随
  useEffect(() => {
    const el = screenRef.current;
    if (el && nearBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [output, chronological.length, selectedId]);

  async function stopActive(id: string) {
    setBusyStop(true);
    try {
      await api.stopTerminal(sessionId, id);
      setRefreshTick((n) => n + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : "停止失败");
    } finally {
      setBusyStop(false);
    }
  }

  return (
    <section className="mod-page term-page" aria-label="终端">
      {activeTerminals.length > 0 ? (
        <div className="term-bar">
          <div className="term-tabs" role="tablist" aria-label="切换终端视图">
            <button
              type="button"
              role="tab"
              aria-selected={!selectedId}
              className={cx("term-tab", !selectedId && "on")}
              onClick={() => setSelectedId("")}
            >
              会话输出
            </button>
            {activeTerminals.map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={selectedId === t.id}
                className={cx("term-tab mono", selectedId === t.id && "on")}
                title={t.cwd}
                onClick={() => setSelectedId(t.id)}
              >
                {t.id.slice(0, 8)}
              </button>
            ))}
          </div>
          <div className="spacer" />
          {activeSelected && (
            <button
              type="button"
              className="icon-btn"
              disabled={busyStop || activeSelected.stopping}
              title={activeSelected.stopping ? "停止中" : "停止当前终端"}
              aria-label={`停止终端 ${activeSelected.id.slice(0, 8)}`}
              onClick={() => void stopActive(activeSelected.id)}
            >
              <IStop width={12} height={12} />
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            title="刷新"
            aria-label="刷新终端"
            onClick={() => setRefreshTick((n) => n + 1)}
          >
            <IRetry width={13} height={13} />
          </button>
        </div>
      ) : (
        <button
          type="button"
          className="icon-btn term-float-act"
          title="刷新"
          aria-label="刷新终端"
          onClick={() => setRefreshTick((n) => n + 1)}
        >
          <IRetry width={13} height={13} />
        </button>
      )}

      <div
        ref={screenRef}
        className="term-screen"
        onScroll={(e) => {
          const el = e.currentTarget;
          nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
        }}
      >
        {error && <div className="term-note err" role="alert">{error}</div>}

        {selectedId ? (
          output ? (
            <>
              <pre className="term-stream">{output}</pre>
              {statusNote && statusNote !== "运行中" && (
                <div className="term-inline-status">{statusNote}</div>
              )}
            </>
          ) : (
            <div className="term-empty-center">{statusNote || "连接中…"}</div>
          )
        ) : !chronological.length ? (
          <div className="term-empty-center">暂无终端输出</div>
        ) : (
          <div className="term-stream">
            {chronological.map((item) => (
              <TerminalHistoryBlock key={item.id} item={item} />
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

/** 单条命令回显块：无边框直接排版于连续终端画布，运行态订阅实时输出流。 */
function TerminalHistoryBlock({ item }: { item: TerminalCommandLog }) {
  const liveChunks = useLiveOutput(item.id);
  const isRunning = item.status === "running";
  const hasStored = Boolean(item.stdout || item.stderr);
  const showLive = !hasStored && Boolean(liveChunks?.length);
  const showMeta = isRunning || item.timedOut || (item.exitCode !== undefined && item.exitCode !== 0);

  return (
    <div className="term-block">
      <div className="term-prompt">
        <span className="term-ps" aria-hidden>$ </span>
        <span className="term-cmd">{item.command}</span>
        {showMeta && (
          <span className={cx("term-meta", item.timedOut || (item.exitCode !== undefined && item.exitCode !== 0) ? "err" : "")}>
            {isRunning
              ? "运行中…"
              : item.timedOut
                ? `[超时${item.durationMs !== undefined ? ` ${(item.durationMs / 1000).toFixed(1)}s` : ""}]`
                : `[exit ${item.exitCode}${item.durationMs !== undefined ? ` · ${(item.durationMs / 1000).toFixed(1)}s` : ""}]`}
          </span>
        )}
      </div>
      {hasStored ? (
        <div className="term-out">
          {item.stdout}
          {item.stderr && <span className="term-stderr">{item.stderr}</span>}
        </div>
      ) : showLive ? (
        <div className="term-out">
          {liveChunks!.map((chunk, i) => (
            <span key={i} className={chunk.s === "err" ? "term-stderr" : undefined}>{chunk.t}</span>
          ))}
        </div>
      ) : null}
    </div>
  );
}
