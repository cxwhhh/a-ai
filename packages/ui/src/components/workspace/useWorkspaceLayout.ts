"use client";
import { useEffect, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent, KeyboardEvent as ReactKeyboardEvent } from "react";
import type { Settings } from "../../../../protocol/src/lib/settings";
import type { View } from "../../../../protocol/src/lib/outputs";
import type { WorkspaceAppSummary } from "../../../../protocol/src/workspace-app";
import type { ConversationView } from "../chat/ChatPane";
import {
  CHAT_WIDTH_RATIO,
  clampSidebarWidth,
  SIDEBAR_DEFAULT,
  SIDEBAR_MAX,
  SIDEBAR_MIN,
  SIDEBAR_WIDTH_KEY,
  store,
} from "./workspace-helpers";

/**
 * 工作区布局 Hook：集中管理窗口宽度、左栏收起/悬浮/拖拽宽度、右侧大视图与任务面板宽度计算及拖拽状态。
 */
export function useWorkspaceLayout(params: {
  page: "chat" | "artifacts";
  curId: string;
  conversationView: ConversationView;
  view: View | null;
  listOpen: boolean;
  outputPickerOpen: boolean;
  workspaceTabOpen: boolean;
  libraryApp: WorkspaceAppSummary | null;
  threadsOpen: boolean;
  childOpen: boolean;
  chatWidth: Settings["chatWidth"];
}) {
  const { page, curId, conversationView, view, listOpen, outputPickerOpen, workspaceTabOpen, libraryApp, threadsOpen, childOpen, chatWidth } = params;
  const [leftOpen, setLeftOpen] = useState(true);
  const [sidebarWidth, setSidebarWidth] = useState(SIDEBAR_DEFAULT);
  const sidebarDrag = useRef<{ pointerId: number; x: number; width: number; next: number } | null>(null);
  const [peek, setPeek] = useState(false);
  const peekTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [viewW, setViewW] = useState<number | null>(null);
  const [resizing, setResizing] = useState(false);
  const [winW, setWinW] = useState(1920);
  const [keepLeft, setKeepLeft] = useState(false);

  const openedApp = libraryApp;
  const rightView = !openedApp && page === "chat" && !!(view || childOpen || threadsOpen || workspaceTabOpen);
  const compactOutputPreview = rightView && !!view && winW < 1240;
  const showTaskPanel = !workspaceTabOpen && (compactOutputPreview ? outputPickerOpen : listOpen && (!rightView || winW >= 1240));
  const outputPickerVisible = compactOutputPreview && showTaskPanel;
  const taskDrawerOpen = page === "chat" && !rightView && showTaskPanel && winW <= 900;
  const defaultViewWidth = Math.max(400, Math.min(940, winW * 0.46));
  const canvasWidth = viewW ?? defaultViewWidth;
  const rightWidth = rightView && showTaskPanel && !compactOutputPreview ? Math.min(canvasWidth + 282, winW - 640)
    : rightView || openedApp ? canvasWidth : page === "chat" && showTaskPanel ? 320 : 0;

  // 限制自定义宽度，右侧面板打开时给对话留出空间，窗口变宽后可恢复用户选的宽度。
  const sidebarLimit = Math.max(SIDEBAR_DEFAULT, Math.min(SIDEBAR_MAX, Math.floor(winW - rightWidth - 380)));
  const displayedSidebarWidth = winW > 900 ? Math.min(sidebarWidth, sidebarLimit) : SIDEBAR_DEFAULT;

  // 面板 + 文件并排至少要左栏 288 + 对话 420 + 面板 282 + 文件 480 ≈ 1540px，不够就先把左栏让出来。
  const crowded = (!!view && showTaskPanel && !compactOutputPreview && winW < 1540)
    || (winW <= 900 && (page === "artifacts" || showTaskPanel || rightView || threadsOpen || (!!curId && conversationView !== "chat")));
  const showLeft = leftOpen && (!crowded || keepLeft);

  const expandLeft = () => {
    setLeftOpen(true);
    setKeepLeft(true);
  };

  // 初始化读取持久化宽度与左栏开关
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
  const chatThreadTarget = Math.max(480, chatReferenceWidth * CHAT_WIDTH_RATIO[chatWidth]);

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
    const panel = document.querySelector(".right .panel")?.getBoundingClientRect().width ?? 0;
    const clampW = (w: number) => Math.round(Math.min(Math.max(w, 320), window.innerWidth - side - panel - 380 - 20));
    let next = viewW;
    const move = (ev: PointerEvent) => {
      next = clampW(window.innerWidth - ev.clientX - 10 - panel);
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
    rightView,
    compactOutputPreview,
    showTaskPanel,
    outputPickerVisible,
    taskDrawerOpen,
    viewW,
    saveViewW,
    startResize,
    resizing,
    chatThreadTarget,
  };
}
