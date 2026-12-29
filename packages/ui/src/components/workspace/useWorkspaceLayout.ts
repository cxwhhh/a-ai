"use client";
import { useEffect, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent, KeyboardEvent as ReactKeyboardEvent } from "react";
import type { Settings } from "../../../../protocol/src/lib/settings";
import type { ConversationView } from "../chat/ChatPane";
import {
  calcChatComposerTarget,
  calcChatThreadTarget,
  clampSidebarWidth,
  SIDEBAR_DEFAULT,
  SIDEBAR_MAX,
  SIDEBAR_MIN,
  SIDEBAR_WIDTH_KEY,
  store,
} from "./workspace-helpers";

/**
 * 工作区布局 Hook：简化为 3 档确定性响应式模式（>=1400 三栏常驻、901-1399 中屏二栏、<=900 抽屉），
 * 消除旧版 1240/1540 双阈值隐式联动折叠与面板回弹。
 */
const displayedMaxSide = (w: number) => Math.min(w, SIDEBAR_MAX);

export function useWorkspaceLayout(params: {
  page: "chat" | "artifacts";
  curId: string;
  conversationView: ConversationView;
  workbenchOpen: boolean;
  maximized: boolean;
  splitExpanded: boolean;
  hasActiveTab: boolean;
  chatWidth: Settings["chatWidth"];
}) {
  const { page, curId, conversationView, workbenchOpen, maximized, splitExpanded, hasActiveTab, chatWidth } = params;
  const [leftOpen, setLeftOpen] = useState(true);
  const [sidebarWidth, setSidebarWidth] = useState(SIDEBAR_DEFAULT);
  const sidebarDrag = useRef<{ pointerId: number; x: number; width: number; next: number } | null>(null);
  const [peek, setPeek] = useState(false);
  const peekTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [viewW, setViewW] = useState<number | null>(null);
  const [resizing, setResizing] = useState(false);
  const [winW, setWinW] = useState(1920);
  const [keepLeft, setKeepLeft] = useState(false);

  const rightOpen = workbenchOpen;
  const rightDrawerOpen = rightOpen && winW <= 900;

  // 未手动固定宽度时：工作台首页紧凑（420px），打开页签适中，子 Agent 联动分屏自动加宽。
  // 同时按当前视口实时约束上限，避免残留的 localStorage a.viewW 或窗口缩窄把主对话挤压过窄。
  const reserveLeftForMax = winW >= 1400 && leftOpen ? displayedMaxSide(sidebarWidth) : 0;
  const maxRightWidth = winW > 900 ? Math.max(320, winW - reserveLeftForMax - 360) : winW;
  const defaultRightWidth = maximized
    ? Math.max(680, winW - (leftOpen && winW > 900 ? displayedMaxSide(sidebarWidth) : 0) - 360)
    : splitExpanded
      ? Math.min(1080, Math.max(680, Math.round(winW * 0.6)))
      : hasActiveTab
        ? Math.max(460, Math.min(760, Math.round(winW * 0.42)))
        : Math.max(400, Math.min(520, Math.round(winW * 0.34)));
  const rawRightWidth = maximized ? defaultRightWidth : (viewW ?? defaultRightWidth);
  const rightWidth = rightOpen ? Math.min(rawRightWidth, maxRightWidth) : 0;

  const sidebarLimit = Math.max(SIDEBAR_DEFAULT, Math.min(SIDEBAR_MAX, Math.floor(winW - rightWidth - 380)));
  const displayedSidebarWidth = winW > 900 ? Math.min(sidebarWidth, sidebarLimit) : SIDEBAR_DEFAULT;

  // 中屏（<1400）打开工作台或分屏时自动收起左栏让位；窄屏（<=900）统一抽屉化。
  const crowded = (rightOpen && winW < 1400 && (hasActiveTab || splitExpanded))
    || (winW <= 900 && (page === "artifacts" || rightOpen || (!!curId && conversationView !== "chat")));
  const showLeft = leftOpen && (!crowded || keepLeft);

  const expandLeft = () => {
    setLeftOpen(true);
    setKeepLeft(true);
  };

  useEffect(() => {
    setLeftOpen(store.get("a.left") !== "0");
    const storedSidebarWidth = Number(store.get(SIDEBAR_WIDTH_KEY));
    if (Number.isFinite(storedSidebarWidth) && storedSidebarWidth > 0) {
      setSidebarWidth(clampSidebarWidth(storedSidebarWidth, SIDEBAR_MAX));
    }
    try {
      const w = Number(localStorage.getItem("a.viewW"));
      if (w > 0) setViewW(w);
    } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    store.set("a.left", leftOpen ? "1" : "0");
    setPeek(false);
  }, [leftOpen]);
  useEffect(() => setPeek(false), [showLeft]);

  useEffect(() => {
    const onResize = () => setWinW(window.innerWidth);
    onResize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    if (!crowded) setKeepLeft(false);
  }, [crowded]);

  const showPeek = () => {
    clearTimeout(peekTimer.current);
    setPeek(true);
  };
  const hidePeek = () => {
    clearTimeout(peekTimer.current);
    peekTimer.current = setTimeout(() => setPeek(false), 220);
  };

  const chatReferenceWidth = winW - (leftOpen && winW > 900 ? sidebarWidth : 0);
  const chatThreadTarget = calcChatThreadTarget(chatReferenceWidth, chatWidth);
  const chatComposerTarget = calcChatComposerTarget(chatReferenceWidth);

  const saveSidebarWidth = (width: number) => {
    const next = clampSidebarWidth(width, sidebarLimit);
    setSidebarWidth(next);
    store.set(SIDEBAR_WIDTH_KEY, String(next));
  };

  const sidebarHandleProps = {
    className: "resize-handle side-resize-handle",
    role: "separator" as const,
    tabIndex: 0,
    "aria-label": "调整左侧栏宽度",
    "aria-orientation": "vertical" as const,
    "aria-controls": "workspace-sidebar",
    "aria-valuemin": SIDEBAR_MIN,
    "aria-valuemax": sidebarLimit,
    "aria-valuenow": displayedSidebarWidth,
    title: "拖动调整宽度，双击恢复",
    onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!event.isPrimary || event.button !== 0) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      sidebarDrag.current = { pointerId: event.pointerId, x: event.clientX, width: displayedSidebarWidth, next: displayedSidebarWidth };
      setResizing(true);
    },
    onPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => {
      const drag = sidebarDrag.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      drag.next = clampSidebarWidth(drag.width + event.clientX - drag.x, sidebarLimit);
      setSidebarWidth(drag.next);
    },
    onLostPointerCapture: (event: ReactPointerEvent<HTMLDivElement>) => {
      const drag = sidebarDrag.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      sidebarDrag.current = null;
      setResizing(false);
      if (drag.next !== drag.width) saveSidebarWidth(drag.next);
    },
    onDoubleClick: () => saveSidebarWidth(SIDEBAR_DEFAULT),
    onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key === "ArrowLeft") saveSidebarWidth(displayedSidebarWidth - 16);
      else if (event.key === "ArrowRight") saveSidebarWidth(displayedSidebarWidth + 16);
      else if (event.key === "Home") saveSidebarWidth(SIDEBAR_MIN);
      else if (event.key === "End") saveSidebarWidth(sidebarLimit);
      else return;
      event.preventDefault();
    },
  };

  const saveViewW = (w: number | null) => {
    setViewW(w);
    try {
      if (w) localStorage.setItem("a.viewW", String(w));
      else localStorage.removeItem("a.viewW");
    } catch { /* ignore */ }
  };

  const startResize = (e: ReactPointerEvent) => {
    e.preventDefault();
    const side = document.querySelector(".side:not(.floating)")?.getBoundingClientRect().width ?? 0;
    const clampW = (w: number) => Math.round(Math.min(Math.max(w, 320), window.innerWidth - side - 360));
    let next = viewW;
    const move = (ev: PointerEvent) => {
      next = clampW(window.innerWidth - ev.clientX);
      setViewW(next);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setResizing(false);
      saveViewW(next);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    setResizing(true);
  };

  return {
    winW,
    leftOpen,
    setLeftOpen,
    setKeepLeft,
    peek,
    setPeek,
    showPeek,
    hidePeek,
    expandLeft,
    showLeft,
    displayedSidebarWidth,
    sidebarHandleProps,
    rightOpen,
    rightDrawerOpen,
    rightWidth,
    viewW,
    saveViewW,
    startResize,
    resizing,
    chatThreadTarget,
    chatComposerTarget,
  };
}
