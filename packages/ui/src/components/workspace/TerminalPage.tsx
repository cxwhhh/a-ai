"use client";

import { useEffect, useState } from "react";
import { api, type SessionControls } from "../../lib/client";
import { cx } from "../../utils/cx";
import { IRetry, IStop, ITerminal } from "../shared/Icons";
import type { TerminalCommandLog } from "./session-context";
import "./TerminalPage.css";

/**
 * 浏览器标准模块页：终端（活跃后台 PTY 实时输出 + 本会话 run_command 历史命令日志）。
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
      if (!selectedId && data.terminals.length) setSelectedId(data.terminals[0].id);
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

  const activeTerminals = controls?.terminals ?? [];

  return (
    <section className="mod-page term-page" aria-label="终端">
      <div className="term-bar">
        <span className="term-bar-title">
          <ITerminal width={13} height={13} aria-hidden />
          <span>{activeTerminals.length > 0 ? `${activeTerminals.length} 个活跃终端` : "命令日志"}</span>
        </span>
        <div className="spacer" />
        <button type="button" className="icon-btn" title="刷新" aria-label="刷新终端"
          onClick={() => setRefreshTick((n) => n + 1)}>
          <IRetry width={13} height={13} />
        </button>
      </div>

      <div className="term-scroll">
        {error && <div className="term-note err" role="alert">{error}</div>}

        {activeTerminals.length > 0 && (
          <div className="term-section">
            <div className="term-sec-title">运行中后台终端</div>
            <div className="term-active-list">
              {activeTerminals.map((t) => (
                <div key={t.id} className={cx("term-active-row", selectedId === t.id && "on")}>
                  <button type="button" className="term-active-main" onClick={() => setSelectedId(t.id)}>
                    <span className="mono">{t.id.slice(0, 8)}</span>
                    <span className="ellipsis term-cwd">{t.cwd}</span>
                  </button>
                  <button type="button" className="icon-btn" disabled={busyStop || t.stopping}
                    title={t.stopping ? "停止中" : "停止终端"} aria-label={`停止终端 ${t.id.slice(0, 8)}`}
                    onClick={() => void stopActive(t.id)}>
                    <IStop width={12} height={12} />
                  </button>
                </div>
              ))}
            </div>
            {selectedId && (
              <div className="term-live-box">
                <div className="term-live-head">
                  <span className="mono">{selectedId.slice(0, 8)}</span>
                  <span>{statusNote || "连接中…"}</span>
                </div>
                <pre className="term-pre">{output || "（暂无输出）"}</pre>
              </div>
            )}
          </div>
        )}

        <div className="term-section">
          <div className="term-sec-title">本会话命令记录 · {history.length}</div>
          {!history.length ? (
            <div className="term-empty">
              <ITerminal width={18} height={18} aria-hidden />
              <p>本会话尚未执行终端命令</p>
            </div>
          ) : (
            <div className="term-history">
              {history.map((item) => (
                <details key={item.id} className="term-entry" open={history.length <= 3}>
                  <summary>
                    <span className={cx("term-code", item.exitCode === 0 ? "ok" : item.exitCode !== undefined || item.timedOut ? "err" : "")}>
                      {item.timedOut ? "超时" : item.exitCode !== undefined ? `${item.exitCode}` : item.status}
                    </span>
                    <code className="ellipsis">$ {item.command}</code>
                    {item.durationMs !== undefined && <span className="term-ms tnum">{(item.durationMs / 1000).toFixed(1)}s</span>}
                  </summary>
                  {(item.stdout || item.stderr) ? (
                    <pre className="term-pre">
                      {item.stdout}
                      {item.stderr && <span className="term-stderr">{item.stderr}</span>}
                    </pre>
                  ) : (
                    <div className="term-note">（无输出）</div>
                  )}
                </details>
              ))}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
