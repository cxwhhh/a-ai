/**
 * 对话左侧轮次导航条（TurnRail）的纯函数布局模型。
 * - 当总轮次数 <= windowSize 时，全部渲染为可点击圆点（dot）。
 * - 当总轮次数 > windowSize 时，活跃窗口 [winStart, winEnd) 渲染为圆点；
 *   窗口上方与下方超出的轮次分别按 chunk 折叠成圆角竖条（bar），单侧最多 maxBarsPerSide 条。
 * - 点击任意竖条后，将其覆盖的轮次展开为圆点，同时把另一端超出窗口的圆点自动折叠成竖条。
 */

export const TURN_RAIL_WINDOW = 12;
export const TURN_RAIL_CHUNK = 4;
export const TURN_RAIL_MAX_BARS_PER_SIDE = 4;

export type TurnRailNode =
  | { kind: "dot"; index: number }
  | { kind: "bar"; side: "top" | "bottom"; start: number; end: number };

/** 将窗口起点钳制在合法区间 [0, max(0, total - windowSize)] 内。 */
export function clampTurnWindow(total: number, start: number, windowSize = TURN_RAIL_WINDOW): number {
  if (total <= windowSize) return 0;
  const maxStart = total - windowSize;
  if (start <= 0) return 0;
  if (start >= maxStart) return maxStart;
  return start;
}

/** 按指定侧边折叠区间切分出不超过 maxBarsPerSide 个竖条节点。 */
function buildBars(
  side: "top" | "bottom",
  start: number,
  end: number,
  chunkSize: number,
  maxBarsPerSide = TURN_RAIL_MAX_BARS_PER_SIDE,
): TurnRailNode[] {
  const count = end - start;
  if (count <= 0) return [];
  const effectiveChunk = Math.max(chunkSize, Math.ceil(count / maxBarsPerSide));
  const bars: TurnRailNode[] = [];
  for (let i = start; i < end; i += effectiveChunk) {
    bars.push({ kind: "bar", side, start: i, end: Math.min(end, i + effectiveChunk) });
  }
  return bars;
}

/** 生成左侧导航条的渲染节点序列与实际活跃窗口范围 [winStart, winEnd)。 */
export function buildTurnRailNodes(
  total: number,
  windowStart: number,
  windowSize = TURN_RAIL_WINDOW,
  chunkSize = TURN_RAIL_CHUNK,
): { nodes: TurnRailNode[]; winStart: number; winEnd: number } {
  if (total <= 0) return { nodes: [], winStart: 0, winEnd: 0 };
  if (total <= windowSize) {
    const nodes: TurnRailNode[] = [];
    for (let i = 0; i < total; i++) nodes.push({ kind: "dot", index: i });
    return { nodes, winStart: 0, winEnd: total };
  }
  const winStart = clampTurnWindow(total, windowStart, windowSize);
  const winEnd = Math.min(total, winStart + windowSize);
  const nodes: TurnRailNode[] = [
    ...buildBars("top", 0, winStart, chunkSize),
  ];
  for (let i = winStart; i < winEnd; i++) {
    nodes.push({ kind: "dot", index: i });
  }
  nodes.push(...buildBars("bottom", winEnd, total, chunkSize));
  return { nodes, winStart, winEnd };
}

/** 计算点击某一折叠竖条后的新窗口起点，使该条展开为圆点并把另一侧超出的点折叠成竖条。 */
export function expandTurnBar(
  total: number,
  bar: { side: "top" | "bottom"; start: number; end: number },
  windowSize = TURN_RAIL_WINDOW,
): number {
  if (total <= windowSize) return 0;
  if (bar.side === "top") {
    if (bar.end <= windowSize) return 0;
    return clampTurnWindow(total, bar.start, windowSize);
  }
  if (total - bar.start <= windowSize) {
    return clampTurnWindow(total, total - windowSize, windowSize);
  }
  return clampTurnWindow(total, bar.end - windowSize, windowSize);
}
