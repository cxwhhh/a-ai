"use client";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import type { StoredMessage } from "../../../../protocol/src/lib/shared";
import { currentOption, type Settings } from "../../../../protocol/src/lib/settings";
import { InputGroupButton } from "../shadcn/input-group";
import { cx } from "../../utils/cx";
import { api, type SessionControls } from "../../lib/client";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../shadcn/dropdown-menu";
import { usePopStage } from "../shared/ModelPicker";
export { ModelSelector } from "../shared/ModelPicker";
import "./ComposerBar.css";

/** 菜单只在打开时查询，重新打开时从服务端恢复状态。会话切换由父组件 key 隔离。 */
export function ToolControls({ session, onManage }: { session: string; onManage(): void }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<SessionControls>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [revision, refresh] = useState(0);
  useEffect(() => {
    if (!open || !session || busy) return;
    const controller = new AbortController();
    const { signal } = controller;
    api.sessionControls(session, undefined, signal).then(value => {
      if (!signal.aborted) setData(value);
    }, () => { if (!signal.aborted) setError("读取失败，请刷新"); });
    return () => controller.abort();
  }, [session, open, busy, revision]);

  async function act(operation: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try { await operation(); }
    catch (e) { setError(e instanceof Error ? e.message : "操作失败"); }
    finally { setBusy(false); }
  }
  return <DropdownMenu modal={false} open={open} onOpenChange={value => {
    setOpen(value);
    if (value) { setData(undefined); setError(""); }
  }}>
    <DropdownMenuTrigger render={<InputGroupButton className="prompt-choice prompt-tools-trigger" />}
      aria-label="工具与权限">工具</DropdownMenuTrigger>
    <DropdownMenuContent side="top" className="prompt-menu-tools">
      <DropdownMenuItem className="prompt-menu-item" onClick={onManage}>工具目录与审计记录</DropdownMenuItem>
      {session && <>
        <DropdownMenuSeparator className="prompt-menu-separator" />
        {error && <div className="prompt-menu-note" role="alert">{error}</div>}
        {!data && !error && <div className="prompt-menu-note" role="status">读取中…</div>}
        {data && <>
          <div className="prompt-menu-note">本会话临时授权 · {data.grants.length}</div>
          {data.grants.map(g => <DropdownMenuItem key={g.tool} className="prompt-menu-item" disabled={busy}
            closeOnClick={false} onClick={() => void act(() => api.sessionControls(session, g.tool))}>
            <span className="ellipsis">{g.tool} · {new Date(g.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} 到期</span>
            <span className="prompt-menu-check">撤销</span>
          </DropdownMenuItem>)}
          <div className="prompt-menu-note">后台终端 · {data.terminals.length}</div>
          {data.terminals.map(t => <DropdownMenuItem key={t.id} className="prompt-menu-item" disabled={busy || t.stopping}
            closeOnClick={false} onClick={() => void act(() => api.stopTerminal(session, t.id))}>
            <span className="ellipsis" title={t.cwd}>{t.id.slice(0, 8)} · {t.cwd}</span>
            <span className="prompt-menu-check">{t.stopping ? "停止中" : "停止"}</span>
          </DropdownMenuItem>)}
          {!!data.grants.length && <div className="prompt-menu-note">撤销仅影响后续审批，不会停止已启动的任务。</div>}
        </>}
        <DropdownMenuItem className="prompt-menu-item prompt-menu-secondary" disabled={busy} closeOnClick={false}
          onClick={() => { setError(""); refresh(n => n + 1); }}>刷新状态</DropdownMenuItem>
      </>}
    </DropdownMenuContent>
  </DropdownMenu>;
}


/** 最后一个满足条件的下标（tsconfig 的 lib 是 es2022，还没有 Array.prototype.findLastIndex） */
function lastIndexOf<T>(arr: T[], ok: (x: T) => boolean) {
  for (let i = arr.length - 1; i >= 0; i--) if (ok(arr[i])) return i;
  return -1;
}

/* ---------------- 上下文环形图 ----------------
 * 上下文占用 = 最近一次请求的输入 token + 输出 token（下一次请求会把它们全部带上）。
 * 最近一次请求之后又做过上下文压缩：用压缩后的估算值（旧的数字已经不代表下一次请求了）。
 * 还没调用过模型时，用“系统提示词 + 工具说明书”的估算值。
 */
export function ContextRing(props: {
  settings: Settings;
  messages: StoredMessage[];
  systemTokens: number;
  toolsTokens: number;
  onUsage(): void;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ bottom: number; left: number } | null>(null);
  const stage = usePopStage(open, 150);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const popId = useId();

  const opt = currentOption(props.settings);
  const windowSize = opt.contextWindow;

  const lastIdx = lastIndexOf(props.messages, (m) => m.role === "assistant" && !!m.usage);
  const last = lastIdx >= 0 ? props.messages[lastIdx] : undefined;
  const compactIdx = lastIndexOf(props.messages, (m) => m.feedback?.kind === "compact" && !!m.compact);
  const compacted = compactIdx > lastIdx ? props.messages[compactIdx].compact : undefined;
  const fixed = props.systemTokens + props.toolsTokens;
  const used = compacted ? compacted.tokensAfter : last?.usage ? last.usage.inputTokens + last.usage.outputTokens : fixed;
  const pct = Math.max(0, Math.min(100, (used / windowSize) * 100));
  const conv = Math.max(0, used - fixed);

  // 本会话的调用：对话的每一步 + 上下文压缩（压缩也是一次模型调用，用量记在摘要消息上）
  const compactCount = props.messages.filter((m) => m.feedback?.kind === "compact").length;
  const total = props.messages.filter((m) => m.usage && (m.role === "assistant" || m.feedback?.kind === "compact")).reduce(
    (t, m) => ({
      calls: t.calls + 1,
      input: t.input + (m.usage?.inputTokens ?? 0),
      output: t.output + (m.usage?.outputTokens ?? 0),
      cache: t.cache + (m.usage?.cacheHitTokens ?? 0),
      reasoning: t.reasoning + (m.usage?.reasoningTokens ?? 0),
    }),
    { calls: 0, input: 0, output: 0, cache: 0, reasoning: 0 },
  );

  const pctLabel = fmtPct(pct);
  const level = pct >= 90 ? "high" : pct >= 70 ? "mid" : "";

  const parts = [
    { k: "系统提示词", v: Math.min(props.systemTokens, used), cls: "p1" },
    { k: "工具定义", v: Math.min(props.toolsTokens, Math.max(0, used - props.systemTokens)), cls: "p2" },
    { k: "对话与工具结果", v: conv, cls: "p3" },
  ];

  const syncPosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const popW = Math.min(312, window.innerWidth - 20);
    const popH = popRef.current?.offsetHeight ?? 380;
    const left = Math.max(10, Math.min(window.innerWidth - popW - 10, rect.right - popW));
    const maxBottom = Math.max(10, window.innerHeight - popH - 10);
    const bottom = Math.max(10, Math.min(maxBottom, window.innerHeight - rect.top + 8));
    setPos({ bottom, left });
  }, []);

  useLayoutEffect(() => {
    if (!stage.mounted) {
      setPos(null);
      return;
    }
    syncPosition();
    const raf = requestAnimationFrame(syncPosition);
    return () => cancelAnimationFrame(raf);
  }, [stage.mounted, syncPosition]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && (popRef.current?.contains(target) || triggerRef.current?.contains(target))) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", syncPosition);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", syncPosition);
    };
  }, [open, syncPosition]);

  const strokeArc = pct > 0 ? Math.max(3, pct) : 0;

  return (
    <div className="ctx-anchor">
      <button
        ref={triggerRef}
        type="button"
        className={cx("ctx-trigger", open && "on", level)}
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popId : undefined}
        aria-label={`上下文占用 ${pctLabel}`}
        title={`上下文占用 ${fmtNum(used)} / ${fmtK(windowSize)} (${pctLabel})`}
      >
        <svg width="16" height="16" viewBox="0 0 18 18" aria-hidden>
          <circle cx="9" cy="9" r="6.5" className="ctx-track" />
          {/* pathLength 把圆周映射到 100，微小占比给最小可见弧长，让空档与进度边界清晰可读。 */}
          {strokeArc > 0 && (
            <circle
              cx="9"
              cy="9"
              r="6.5"
              pathLength="100"
              className="ctx-fill"
              strokeDasharray={strokeArc < 100 ? `${strokeArc} 100` : undefined}
              transform="rotate(-90 9 9)"
            />
          )}
        </svg>
        <span className="tnum">{pctLabel}</span>
      </button>

      {stage.mounted && typeof document !== "undefined" && createPortal(
        <div
          ref={popRef}
          id={popId}
          role="dialog"
          aria-label="上下文占用详情"
          className={cx("ctx-pop", level)}
          data-state={stage.entered && pos ? "open" : "closed"}
          style={{
            bottom: pos?.bottom ?? -9999,
            left: pos?.left ?? -9999,
            visibility: pos ? "visible" : "hidden",
          }}
        >
          <div className="ctx-head">
            <span>上下文占用</span>
            <div className="ctx-head-badges">
              <span className="ctx-model-tag ellipsis" title={opt.label}>{opt.label}</span>
              <span className={cx("ctx-pct-pill tnum", level)}>{pctLabel}</span>
            </div>
          </div>
          <div className="ctx-big">
            <b className="tnum">{fmtNum(used)}</b>
            <span className="pop-dim"> / {fmtK(windowSize)} tokens</span>
          </div>

          {/* 彩色分层胶囊条：靛蓝系统提示词 / 天蓝工具定义 / 翡翠绿对话正文（预警态转为琥珀或玫瑰红） */}
          <div className="ctx-bar" role="img" aria-label="上下文构成">
            {parts.map((p) => p.v > 0 && (
              <span key={p.k} className={p.cls} style={{ width: `${(p.v / Math.max(windowSize, used)) * 100}%` }} />
            ))}
          </div>
          <div className="ctx-legend">
            {parts.map((p) => {
              const ratio = used > 0 ? Math.round((p.v / used) * 100) : 0;
              return (
                <div key={p.k}>
                  <i className={p.cls} />
                  <span>{p.k}</span>
                  <span className="tnum ctx-legend-val">{fmtNum(p.v)}</span>
                  <span className="tnum ctx-legend-pct">{ratio}%</span>
                </div>
              );
            })}
            <div>
              <i className="p0" />
              <span>剩余可用</span>
              <span className="tnum ctx-legend-val">{fmtNum(Math.max(0, windowSize - used))}</span>
              <span className="tnum ctx-legend-pct">{Math.max(0, 100 - Math.round(pct))}%</span>
            </div>
          </div>

          <div className="pop-sep" />
          <div className="ctx-title">本会话 Token</div>
          <Kv k="模型调用" v={`${total.calls} 次`} />
          {compactCount > 0 && <Kv k="上下文压缩" v={`${compactCount} 次`} />}
          <Kv k="输入" v={fmtNum(total.input)} sub={total.cache ? `缓存命中 ${fmtNum(total.cache)}（${Math.round((total.cache / Math.max(1, total.input)) * 100)}%）` : undefined} />
          <Kv k="输出" v={fmtNum(total.output)} sub={total.reasoning ? `其中思考 ${fmtNum(total.reasoning)}` : undefined} />
          {last?.usage && <Kv k="最近一次请求" v={`${fmtNum(last.usage.inputTokens)} → ${fmtNum(last.usage.outputTokens)}`} />}

          <div className="ctx-note">
            {compacted
              ? `刚刚压缩了上下文（${fmtNum(compacted.tokensBefore)} → ${fmtNum(compacted.tokensAfter)}），当前为估算值。`
              : !last?.usage
              ? "还没有调用模型，当前为系统提示词和工具定义的估算值。"
              : last.usage.estimated
              ? "这个模型没有返回用量，总量按字数估算；系统提示词与工具定义的拆分也为估算。"
              : opt.value === "mock"
                ? "Mock 模型的用量为估算值；系统提示词与工具定义的拆分也为估算。"
                : "总量来自 API 返回的 usage；系统提示词与工具定义的拆分为估算。"}
          </div>
          <button
            type="button"
            className="pop-item ctx-usage-link"
            onClick={() => {
              setOpen(false);
              props.onUsage();
            }}
          >
            查看全部用量…
          </button>
        </div>,
        document.body,
      )}
    </div>
  );
}

function Kv({ k, v, sub }: { k: string; v: ReactNode; sub?: string }) {
  return (
    <div className="kv">
      <span>{k}</span>
      <span className="tnum">
        {v}
        {sub && <span className="kv-sub">{sub}</span>}
      </span>
    </div>
  );
}

const fmtNum = (n: number) => Math.round(n).toLocaleString();
const fmtK = (n: number) => (n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}K` : String(n));
const fmtPct = (p: number) => (p === 0 ? "0%" : p < 0.1 ? "<0.1%" : p < 10 ? `${p.toFixed(1)}%` : `${Math.round(p)}%`);
