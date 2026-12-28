"use client";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AGENT_ICONS } from "../../../../protocol/src/lib/agentIcons";
import { AgentIcon, ISearch, IX } from "../shared/Icons";
import "./IconPicker.css";

/**
 * 项目图标选择器：像表情面板一样，点图标弹出图标库的网格，选一个就换。
 * - 顶部搜索框：中文名、英文名都能搜（“代码”“code”）
 * - 底部预览条：鼠标停在哪个图标上，就放大显示它和名字（和表情面板底部一样）
 * - 点外面或按 Esc 关闭
 * - 浮层通过 Portal 挂到 document.body 并使用 fixed 定位，避免被弹窗 overflow 容器裁切
 * 没传 onPick 时只显示图标，不能点。
 */
export function IconPicker(props: { value?: string; fallback?: string; size?: number; onPick?(name: string): void }) {
  const cur = props.value || props.fallback || "folder";
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [hover, setHover] = useState<string | null>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const box = useRef<HTMLSpanElement>(null);
  const popRef = useRef<HTMLDivElement>(null);

  const syncPosition = useCallback(() => {
    const trigger = box.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const popW = popRef.current?.offsetWidth || 316;
    const popH = popRef.current?.offsetHeight || 310;
    const margin = 8;
    const gap = 6;
    const maxLeft = Math.max(margin, window.innerWidth - popW - margin);
    const left = Math.max(margin, Math.min(maxLeft, rect.left));
    const spaceBelow = window.innerHeight - rect.bottom - gap - margin;
    const spaceAbove = rect.top - gap - margin;
    const openUp = spaceBelow < 280 && spaceAbove > spaceBelow;
    const top = openUp
      ? Math.max(margin, rect.top - gap - Math.min(popH, Math.max(120, spaceAbove)))
      : Math.max(margin, Math.min(Math.max(margin, window.innerHeight - popH - margin), rect.bottom + gap));
    setPos({ top, left });
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    syncPosition();
    const raf = requestAnimationFrame(syncPosition);
    return () => cancelAnimationFrame(raf);
  }, [open, syncPosition]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && (box.current?.contains(target) || popRef.current?.contains(target))) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // 仅关闭当前图标面板，阻止外层 ProjectModal 同步收到 Esc 被连带关闭。
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    };
    const onScroll = (e: Event) => {
      const target = e.target as Node | null;
      if (target && popRef.current?.contains(target)) return;
      syncPosition();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", syncPosition);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", syncPosition);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open, syncPosition]);

  if (!props.onPick) return <AgentIcon name={cur} width={props.size ?? 15} height={props.size ?? 15} className="ip-static" />;

  const k = q.trim().toLowerCase();
  const list = k ? AGENT_ICONS.filter((i) => i.name.includes(k) || i.label.toLowerCase().includes(k)) : AGENT_ICONS;
  const shown = AGENT_ICONS.find((i) => i.name === (hover ?? cur));

  return (
    <span className="ip" ref={box}>
      <button
        type="button"
        className={`ip-btn ${open ? "on" : ""}`}
        title="更换项目图标"
        aria-label="更换项目图标"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => {
          setOpen((o) => !o);
          setQ("");
          setHover(null);
        }}
      >
        <AgentIcon name={cur} width={props.size ?? 15} height={props.size ?? 15} />
      </button>
      {open && typeof document !== "undefined" && createPortal(
        <div
          ref={popRef}
          className="ip-pop"
          role="dialog"
          aria-label="选择项目图标"
          style={pos ? { top: pos.top, left: pos.left } : { top: 0, left: 0, visibility: "hidden" }}
        >
          <div className="ip-search">
            <ISearch width={13} height={13} className="ip-search-ico" aria-hidden />
            <input
              className="picker-search"
              autoFocus
              placeholder="搜索图标"
              aria-label="搜索图标"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
            {q && (
              <button
                type="button"
                className="ip-search-clear"
                aria-label="清空搜索"
                onClick={() => setQ("")}
              >
                <IX width={12} height={12} />
              </button>
            )}
          </div>
          <div className="ip-grid" onMouseLeave={() => setHover(null)}>
            {list.map((i) => (
              <button
                type="button"
                key={i.name}
                className={`ip-cell ${i.name === cur ? "on" : ""}`}
                title={i.label}
                aria-label={i.label}
                onMouseEnter={() => setHover(i.name)}
                onClick={() => {
                  props.onPick!(i.name);
                  setOpen(false);
                }}
              >
                <AgentIcon name={i.name} width={20} height={20} strokeWidth={1.6} />
              </button>
            ))}
            {!list.length && <div className="ip-empty">没有找到</div>}
          </div>
          <div className="ip-foot">
            {shown && (
              <>
                <span className="ip-big">
                  <AgentIcon name={shown.name} width={22} height={22} strokeWidth={1.6} />
                </span>
                <span className="ip-name">{shown.label}</span>
                <span className="ip-id mono">{shown.name}</span>
              </>
            )}
          </div>
        </div>,
        document.body,
      )}
    </span>
  );
}
