"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { cx } from "../../utils/cx";
import {
  TURN_RAIL_WINDOW,
  buildTurnRailNodes,
  clampTurnWindow,
  expandTurnBar,
  type TurnRailNode,
} from "./turn-rail-model";
import "./TurnRail.css";

export interface TurnRailItem {
  id: string;
  text: string;
}

interface HoveredState {
  key: string;
  nodeIdx: number;
  rect: { top: number; left: number; width: number; height: number };
  node: TurnRailNode;
}

/**
 * 对话左侧轮次导航选择条：
 * - 每轮对话以圆点呈现，超出可视窗口的旧/新轮次自动折叠成竖条；
 * - 点击圆点平滑滚动定位对应轮次；点击竖条展开对应折叠轮次并将另一端多余圆点折回竖条；
 * - 悬停时呈现相邻放大波纹并在右侧浮出对应轮次的问题预览卡片。
 */
export function TurnRail(props: {
  turns: TurnRailItem[];
  activeIndex: number;
  onSelectTurn(id: string, index: number): void;
}) {
  const { turns, activeIndex, onSelectTurn } = props;
  const total = turns.length;
  const firstId = turns[0]?.id ?? "";

  const [winStart, setWinStart] = useState(() => clampTurnWindow(total, total - TURN_RAIL_WINDOW));
  const [hovered, setHovered] = useState<HoveredState | null>(null);
  const prevRef = useRef({ firstId, total, activeIndex });

  // 切换会话时重置窗口到底部；新增轮次且此前停留在尾部窗口时自动跟随到底部。
  useEffect(() => {
    const prev = prevRef.current;
    if (prev.firstId !== firstId) {
      setWinStart(clampTurnWindow(total, total - TURN_RAIL_WINDOW));
      setHovered(null);
    } else if (total > prev.total) {
      setWinStart((curr) => {
        const wasAtTail = curr >= clampTurnWindow(prev.total, prev.total - TURN_RAIL_WINDOW);
        return wasAtTail ? clampTurnWindow(total, total - TURN_RAIL_WINDOW) : clampTurnWindow(total, curr);
      });
    } else if (total !== prev.total) {
      setWinStart((curr) => clampTurnWindow(total, curr));
    }
    prevRef.current = { firstId, total, activeIndex };
  }, [firstId, total, activeIndex]);

  const { nodes } = useMemo(() => buildTurnRailNodes(total, winStart), [total, winStart]);

  if (total === 0) return null;

  const hoverTitle = hovered
    ? hovered.node.kind === "dot"
      ? `第 ${hovered.node.index + 1} 轮`
      : `第 ${hovered.node.start + 1}–${hovered.node.end} 轮 · 点击展开`
    : "";
  const hoverText = hovered
    ? hovered.node.kind === "dot"
      ? turns[hovered.node.index]?.text || "（空白消息）"
      : turns[hovered.node.start]?.text || "（空白消息）"
    : "";
  const tipTop = hovered
    ? Math.max(12, Math.min(window.innerHeight - 92, hovered.rect.top + hovered.rect.height / 2))
    : 0;
  const tipLeft = hovered ? hovered.rect.left + hovered.rect.width + 12 : 0;

  return (
    <nav className="tr-rail" aria-label="对话轮次导航">
      <div className="tr-track" onMouseLeave={() => setHovered(null)}>
        {nodes.map((node, nodeIdx) => {
          const isBar = node.kind === "bar";
          const key = isBar ? `bar:${node.side}:${node.start}-${node.end}` : `dot:${turns[node.index]?.id ?? node.index}`;
          const isActive = isBar
            ? activeIndex >= node.start && activeIndex < node.end
            : activeIndex === node.index;
          const dist = hovered ? Math.abs(hovered.nodeIdx - nodeIdx) : -1;
          const distAttr = dist === 0 ? "0" : dist === 1 ? "1" : undefined;

          return (
            <button
              key={key}
              type="button"
              className={cx("tr-item", isBar ? "is-bar" : "is-dot", isActive && "is-active")}
              data-dist={distAttr}
              aria-label={
                isBar
                  ? `展开第 ${node.start + 1} 到 ${node.end} 轮对话`
                  : `跳转到第 ${node.index + 1} 轮对话`
              }
              aria-current={!isBar && isActive ? "location" : undefined}
              onMouseEnter={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                setHovered({
                  key,
                  nodeIdx,
                  node,
                  rect: { top: r.top, left: r.left, width: r.width, height: r.height },
                });
              }}
              onFocus={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                setHovered({
                  key,
                  nodeIdx,
                  node,
                  rect: { top: r.top, left: r.left, width: r.width, height: r.height },
                });
              }}
              onBlur={() => setHovered((curr) => (curr?.key === key ? null : curr))}
              onClick={() => {
                if (isBar) {
                  setWinStart(expandTurnBar(total, node));
                  setHovered(null);
                  return;
                }
                const target = turns[node.index];
                if (target) onSelectTurn(target.id, node.index);
              }}
            >
              <span className="tr-glyph" aria-hidden />
            </button>
          );
        })}
      </div>

      {hovered && (
        <div
          className="tr-tip"
          role="tooltip"
          style={{ top: `${tipTop}px`, left: `${tipLeft}px` }}
        >
          <div className="tr-tip-head">{hoverTitle}</div>
          <div className="tr-tip-body">{hoverText}</div>
        </div>
      )}
    </nav>
  );
}
