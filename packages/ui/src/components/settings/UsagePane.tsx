"use client";
import { useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import { api } from "../../lib/client";
import type { UsageStats } from "../../../../protocol/src/lib/settings";
import { SettingsSection as Section, SettingsSeg } from "./SettingsPrimitives";
import "./UsagePane.css";

type UsageRange = "week" | "month" | "year";
type PaletteId = "aurora" | "apple" | "violet";
type DayPoint = { date: string; turns: number; tokens: number };

const PALETTES: Record<PaletteId, { label: string; dot: string; levels: readonly string[]; barGrad: string }> = {
  aurora: {
    label: "极光多色",
    dot: "linear-gradient(135deg, #38bdf8, #8b5cf6, #f43f5e)",
    levels: ["#93c5fd", "#818cf8", "#a855f7", "#ec4899", "#f43f5e"],
    barGrad: "linear-gradient(180deg, #f43f5e 0%, #a855f7 52%, #6366f1 100%)",
  },
  apple: {
    label: "Apple 活力",
    dot: "linear-gradient(135deg, #34d399, #0ea5e9, #fb7185)",
    levels: ["#6ee7b7", "#2dd4bf", "#38bdf8", "#818cf8", "#fb7185"],
    barGrad: "linear-gradient(180deg, #fb7185 0%, #38bdf8 55%, #10b981 100%)",
  },
  violet: {
    label: "经典紫韵",
    dot: "linear-gradient(135deg, #c4b5fd, #8b5cf6, #5b21b6)",
    levels: ["#ddd6fe", "#c4b5fd", "#a78bfa", "#8b5cf6", "#6d28d9"],
    barGrad: "linear-gradient(180deg, #8b5cf6 0%, #a78bfa 60%, #c4b5fd 100%)",
  },
};

const KIND_META: {
  kind: UsageStats["byKind"][number]["kind"];
  label: string;
  shortLabel: string;
  color: string;
  grad: string;
}[] = [
  { kind: "chat", label: "对话", shortLabel: "对话", color: "#6366f1", grad: "linear-gradient(90deg, #6366f1, #818cf8)" },
  { kind: "compact", label: "上下文压缩", shortLabel: "压缩", color: "#ec4899", grad: "linear-gradient(90deg, #a855f7, #ec4899)" },
  { kind: "reflect", label: "记忆整理", shortLabel: "记忆", color: "#0ea5e9", grad: "linear-gradient(90deg, #0ea5e9, #2dd4bf)" },
  { kind: "learn", label: "技能学习", shortLabel: "技能", color: "#d97757", grad: "linear-gradient(90deg, #d97757, #f59e0b)" },
  { kind: "reasoning_summary", label: "思考摘要", shortLabel: "摘要", color: "#14b8a6", grad: "linear-gradient(90deg, #0d9488, #2dd4bf)" },
];

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const COLS = 36;
const ROWS = 7;

const fmtInt = (n: number) => n.toLocaleString();
const fmtTokens = (n: number) => {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(Math.round(n));
};
const fmtSec = (ms: number) => (ms < 1000 ? `${Math.round(ms)}ms` : ms < 60000 ? `${(ms / 1000).toFixed(2)}s` : `${(ms / 60000).toFixed(1)}min`);
const fmtDur = (ms: number) => {
  if (ms <= 0) return "0s";
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return h > 0 ? `${h}h ${String(m).padStart(2, "0")}m` : `${m}m ${String(s).padStart(2, "0")}s`;
};

function formatDateZh(iso: string) {
  const [, m, d] = iso.split("-");
  return `${Number(m)}月${Number(d)}日`;
}

function weekdayZh(iso: string) {
  const [y, m, d] = iso.split("-").map(Number);
  return WEEKDAYS[new Date(y, m - 1, d).getDay()];
}

/** 补齐 252 天（36 周 × 7 天）窗口，兼容只返回 14 天 byDay 的旧后端。 */
function build252Days(u: UsageStats): DayPoint[] {
  if (u.byDayLong && u.byDayLong.length >= COLS * ROWS) return u.byDayLong.slice(-(COLS * ROWS));
  const map = new Map<string, DayPoint>();
  for (const d of u.byDayLong ?? u.byDay) map.set(d.date, d);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const out: DayPoint[] = [];
  for (let i = COLS * ROWS - 1; i >= 0; i--) {
    const dt = new Date(today.getTime() - i * 86400000);
    const key = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
    out.push(map.get(key) ?? { date: key, turns: 0, tokens: 0 });
  }
  return out;
}

function longestStreak(days: DayPoint[]): { len: number; start: number; end: number } {
  let bestLen = 0, bestStart = -1, bestEnd = -1;
  let curLen = 0, curStart = -1;
  days.forEach((d, i) => {
    if (d.turns > 0 || d.tokens > 0) {
      if (curLen === 0) curStart = i;
      curLen++;
      if (curLen >= bestLen) {
        bestLen = curLen;
        bestStart = curStart;
        bestEnd = i;
      }
    } else {
      curLen = 0;
    }
  });
  return { len: bestLen, start: bestStart, end: bestEnd };
}

function onCardMove(e: MouseEvent<HTMLDivElement>) {
  const r = e.currentTarget.getBoundingClientRect();
  e.currentTarget.style.setProperty("--mx", `${e.clientX - r.left}px`);
  e.currentTarget.style.setProperty("--my", `${e.clientY - r.top}px`);
}

interface TipState {
  x: number;
  y: number;
  title: string;
  sub: string;
  dot?: string;
  isPeak?: boolean;
}

/**
 * 设置 → 用量：与预览产物完全一致的统一分析 Hero 卡 + 4 列 KPI + 36 周多色光谱热力图
 * + 每周/每月/每年原地切换 + 峰值/连续区间联动 + 按用途分布比例条 + 工具明细表。
 * 全部指标来自真实 GET /api/usage，不虚构数据。
 */
export function UsagePane() {
  const [u, setU] = useState<UsageStats | null>(null);
  const [err, setErr] = useState("");
  const [range, setRange] = useState<UsageRange>("year");
  const [palette, setPalette] = useState<PaletteId>("aurora");
  const [filterLevel, setFilterLevel] = useState<number | null>(null);
  const [kpiLink, setKpiLink] = useState<"peak" | "streak" | null>(null);
  const [hoveredKind, setHoveredKind] = useState<string | null>(null);
  const [replayKey, setReplayKey] = useState(0);
  const [tip, setTip] = useState<TipState | null>(null);
  const [heroNum, setHeroNum] = useState(0);
  const prevHeroRef = useRef(0);

  useEffect(() => {
    api.usage().then(setU).catch((e) => setErr(String(e)));
  }, []);

  const allDays = useMemo(() => (u ? build252Days(u) : []), [u]);
  const pal = PALETTES[palette];

  const derived = useMemo(() => {
    if (!u || !allDays.length) return null;
    const slice = range === "year" ? allDays : range === "month" ? allDays.slice(-30) : allDays.slice(-7);
    const prevSlice = range === "month" ? allDays.slice(-60, -30) : range === "week" ? allDays.slice(-14, -7) : [];
    const rangeTurns = range === "year" ? Math.max(u.turns, slice.reduce((a, b) => a + b.turns, 0)) : slice.reduce((a, b) => a + b.turns, 0);
    const prevTurns = prevSlice.reduce((a, b) => a + b.turns, 0);
    const rangeTokens = range === "year" ? (u.inputTokens + u.outputTokens) : slice.reduce((a, b) => a + b.tokens, 0);

    let peakIdx = -1;
    let peakTokens = 0;
    let peakTurns = 0;
    slice.forEach((d, idx) => {
      if (d.tokens > peakTokens || (d.tokens === peakTokens && d.turns > peakTurns && (d.tokens > 0 || d.turns > 0))) {
        peakTokens = d.tokens;
        peakTurns = d.turns;
        peakIdx = idx;
      }
    });

    const maxScore = Math.max(0, ...slice.map((d) => (d.tokens > 0 ? d.tokens : d.turns)));
    const cells = slice.map((d, idx) => {
      const score = d.tokens > 0 ? d.tokens : d.turns;
      let level = 0;
      if (score > 0 && maxScore > 0) {
        const ratio = score / maxScore;
        level = ratio >= 0.85 ? 5 : ratio >= 0.62 ? 4 : ratio >= 0.4 ? 3 : ratio >= 0.18 ? 2 : 1;
      }
      return {
        ...d,
        idx,
        col: Math.floor(idx / ROWS),
        row: idx % ROWS,
        level,
        isPeak: idx === peakIdx && (d.tokens > 0 || d.turns > 0),
      };
    });

    const streak = longestStreak(slice);
    const cacheRate = u.inputTokens > 0 ? Math.round((u.cacheHitTokens / u.inputTokens) * 100) : 0;

    let deltaLabel = `${u.sessions} 个会话`;
    if (prevTurns > 0) {
      const pct = ((rangeTurns - prevTurns) / prevTurns) * 100;
      deltaLabel = `${pct >= 0 ? "↑ +" : "↓ "}${pct.toFixed(1)}%`;
    }

    // 按实际 36 周起止日期提取月份刻度
    const months: string[] = [];
    let lastM = -1;
    for (let c = 0; c < COLS; c++) {
      const item = allDays[c * ROWS];
      if (!item) continue;
      const m = Number(item.date.split("-")[1]);
      if (m !== lastM) {
        months.push(`${m}月`);
        lastM = m;
      }
    }

    const rangeMeta: Record<UsageRange, { label: string; hint: string }> = {
      year: { label: "今年的活跃贡献", hint: "36 周多色光谱 · 悬停峰值/连续卡片可联动定位" },
      month: { label: "本月活跃贡献", hint: "近 30 天每日消耗趋势" },
      week: { label: "本周活跃贡献", hint: "近 7 天对话与 Token 分布" },
    };

    return {
      meta: rangeMeta[range],
      rangeTurns,
      rangeTokens,
      peakIdx,
      peakTokens,
      peakTurns,
      streak,
      cacheRate,
      deltaLabel,
      cells,
      months,
    };
  }, [u, allDays, range]);

  // 活跃贡献数字顺滑滚动过渡
  useEffect(() => {
    if (!derived) return;
    const target = derived.rangeTurns;
    const from = replayKey > 0 ? 0 : prevHeroRef.current;
    prevHeroRef.current = target;
    if (typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setHeroNum(target);
      return;
    }
    const start = performance.now();
    const dur = 380;
    let raf = 0;
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / dur);
      setHeroNum(Math.round(from + (target - from) * (1 - Math.pow(1 - t, 3))));
      if (t < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [derived?.rangeTurns, replayKey]);

  if (err) return <div className="set-hint">读取失败：{err}</div>;
  if (!u || !derived) return <div className="set-hint">统计中…</div>;

  const cellColor = (lv: number) => (lv === 0 ? "var(--set-empty-cell)" : pal.levels[lv - 1]);

  const showFloatTip = (e: MouseEvent, next: Omit<TipState, "x" | "y">) => {
    setTip({ ...next, x: e.clientX, y: e.clientY });
  };

  const kindEntries = KIND_META.map((meta) => {
    const item = u.byKind.find((entry) => entry.kind === meta.kind);
    return { ...meta, calls: item?.calls ?? 0, tokens: item?.tokens ?? 0 };
  });
  const kindTokenTotal = kindEntries.reduce((sum, item) => sum + item.tokens, 0);
  const defaultKindSummary = kindEntries
    .map((item) => `${item.shortLabel} ${kindTokenTotal > 0 ? Math.round((item.tokens / kindTokenTotal) * 100) : 0}%`)
    .join(" · ");
  const activeKindEntry = hoveredKind ? kindEntries.find((item) => item.kind === hoveredKind) : null;
  const kindReadout = activeKindEntry
    ? `${activeKindEntry.label} · ${kindTokenTotal > 0 ? Math.round((activeKindEntry.tokens / kindTokenTotal) * 100) : 0}% · ${fmtTokens(activeKindEntry.tokens)} tokens`
    : defaultKindSummary;

  const maxBarScore = Math.max(1, ...derived.cells.map((c) => (c.tokens > 0 ? c.tokens : c.turns)));

  return (
    <div className="usage">
      {/* 统一 Hero 分析卡片（对齐原型结构：贡献大数 + 光谱切换 + 重播动效 + 4 列 KPI + 活动趋势） */}
      <div className="set-card usage-hero">
        <div className="usage-hero-head">
          <div>
            <div className="usage-hero-label">{derived.meta.label}</div>
            <div className="usage-hero-metric">
              <span className="usage-hero-val tnum">{fmtInt(heroNum)}</span>
              <span className="set-soft-pill tnum" style={{ ["--pill-c" as string]: "#10b981" }}>{derived.deltaLabel}</span>
            </div>
          </div>
          <div className="usage-hero-controls">
            <div className="usage-pal-pill" role="group" aria-label="光谱配色">
              <span>光谱</span>
              {(Object.keys(PALETTES) as PaletteId[]).map((id) => (
                <button
                  key={id}
                  type="button"
                  className={`usage-pal-btn${palette === id ? " active" : ""}`}
                  style={{ background: PALETTES[id].dot }}
                  title={PALETTES[id].label}
                  aria-label={PALETTES[id].label}
                  aria-pressed={palette === id}
                  onClick={() => setPalette(id)}
                />
              ))}
            </div>
            <button type="button" className="btn usage-replay-btn" onClick={() => setReplayKey((k) => k + 1)}>
              重播动效
            </button>
          </div>
        </div>

        <div className="usage-kpis">
          <div
            className="kpi-card"
            style={{
              ["--glow" as string]: "rgba(110, 86, 207, 0.16)",
              ["--glow-shadow" as string]: "rgba(110, 86, 207, 0.25)",
              ["--accent-ring" as string]: "rgba(110, 86, 207, 0.45)",
            }}
            onMouseMove={onCardMove}
          >
            <div className="kpi-head">
              <span>累计 Token</span>
              <span className="kpi-dot" style={{ background: "linear-gradient(135deg, #6366f1, #a855f7)", boxShadow: "0 0 8px rgba(129, 140, 248, 0.65)" }} aria-hidden />
            </div>
            <div className="kpi-val tnum">{fmtTokens(derived.rangeTokens)}</div>
            <div className="kpi-sub tnum">缓存命中 {derived.cacheRate}%</div>
          </div>

          <div
            className={`kpi-card${kpiLink === "peak" ? " linked" : ""}`}
            style={{
              ["--glow" as string]: "rgba(244, 63, 94, 0.16)",
              ["--glow-shadow" as string]: "rgba(244, 63, 94, 0.25)",
              ["--accent-ring" as string]: "rgba(244, 63, 94, 0.48)",
            }}
            onMouseMove={onCardMove}
            onMouseEnter={() => { if (range === "year" && derived.peakIdx >= 0) setKpiLink("peak"); }}
            onMouseLeave={() => setKpiLink(null)}
          >
            <div className="kpi-head">
              <span>峰值 Token</span>
              <span className="kpi-dot" style={{ background: "linear-gradient(135deg, #f43f5e, #fb923c)", boxShadow: "0 0 8px rgba(244, 63, 94, 0.65)" }} aria-hidden />
            </div>
            <div className="kpi-val tnum">{fmtTokens(derived.peakTokens)}</div>
            <div className="kpi-sub">{derived.peakIdx >= 0 ? "悬停定位峰值日" : "暂无峰值记录"}</div>
          </div>

          <div
            className="kpi-card"
            style={{
              ["--glow" as string]: "rgba(14, 165, 233, 0.16)",
              ["--glow-shadow" as string]: "rgba(14, 165, 233, 0.25)",
              ["--accent-ring" as string]: "rgba(14, 165, 233, 0.45)",
            }}
            onMouseMove={onCardMove}
          >
            <div className="kpi-head">
              <span>最长任务时长</span>
              <span className="kpi-dot" style={{ background: "linear-gradient(135deg, #0ea5e9, #22d3ee)", boxShadow: "0 0 8px rgba(14, 165, 233, 0.65)" }} aria-hidden />
            </div>
            <div className="kpi-val tnum">{fmtDur(u.longestTaskMs ?? (u.modelMs + u.toolMs))}</div>
            <div className="kpi-sub tnum">含 {fmtInt(u.toolCalls)} 次工具调用</div>
          </div>

          <div
            className={`kpi-card${kpiLink === "streak" ? " linked" : ""}`}
            style={{
              ["--glow" as string]: "rgba(16, 185, 129, 0.16)",
              ["--glow-shadow" as string]: "rgba(16, 185, 129, 0.25)",
              ["--accent-ring" as string]: "rgba(16, 185, 129, 0.48)",
            }}
            onMouseMove={onCardMove}
            onMouseEnter={() => { if (range === "year" && derived.streak.len > 0) setKpiLink("streak"); }}
            onMouseLeave={() => setKpiLink(null)}
          >
            <div className="kpi-head">
              <span>最长连续活跃</span>
              <span className="kpi-dot" style={{ background: "linear-gradient(135deg, #10b981, #34d399)", boxShadow: "0 0 8px rgba(16, 185, 129, 0.65)" }} aria-hidden />
            </div>
            <div className="kpi-val tnum">{derived.streak.len} 天</div>
            <div className="kpi-sub">{derived.streak.len > 0 ? "悬停高亮连续区间" : "开始对话后自动统计"}</div>
          </div>
        </div>

        {/* 活动趋势区：每周 / 每月 / 每年 */}
        <div className="usage-trend">
          <div className="usage-trend-head">
            <div className="usage-trend-title">
              <h3>活动趋势</h3>
              <span className="set-hint">{derived.meta.hint}</span>
            </div>
            <SettingsSeg
              ariaLabel="趋势时间范围"
              value={range}
              options={[["week", "每周"], ["month", "每月"], ["year", "每年"]]}
              onChange={(v) => {
                setRange(v as UsageRange);
                setFilterLevel(null);
                setKpiLink(null);
                setTip(null);
              }}
            />
          </div>

          {range === "year" ? (
            <div className="hm-grid" key={`hm-${replayKey}`} onMouseLeave={() => setTip(null)}>
              {derived.cells.map((c) => {
                const inStreak = derived.streak.len > 0 && c.idx >= derived.streak.start && c.idx <= derived.streak.end;
                let stateClass = "";
                if (filterLevel !== null) {
                  if (c.level !== filterLevel) stateClass = " dimmed";
                } else if (kpiLink === "peak") {
                  stateClass = c.isPeak ? " peak-pulse" : " dimmed";
                } else if (kpiLink === "streak") {
                  stateClass = inStreak ? " streak-hi" : " dimmed";
                }
                return (
                  <button
                    key={c.date}
                    type="button"
                    className={`hm-cell entering${stateClass}`}
                    style={{
                      background: cellColor(c.level),
                      ["--delay" as string]: `${c.col * 8 + c.row * 12}ms`,
                    }}
                    aria-label={`${formatDateZh(c.date)} · ${c.turns} 轮对话 · ${fmtTokens(c.tokens)} tokens`}
                    onMouseMove={(e) => showFloatTip(e, {
                      title: formatDateZh(c.date),
                      sub: `${c.turns} 轮对话 · ${fmtTokens(c.tokens)} tokens`,
                      dot: cellColor(c.level),
                      isPeak: c.isPeak,
                    })}
                    onMouseLeave={() => setTip(null)}
                  />
                );
              })}
            </div>
          ) : (
            <div className="bar-track" key={`bar-${range}-${replayKey}`} onMouseLeave={() => setTip(null)}>
              {derived.cells.map((c, idx) => {
                const score = c.tokens > 0 ? c.tokens : c.turns;
                const pct = score > 0 ? Math.max(10, (score / maxBarScore) * 100) : 4;
                const bg = score === 0
                  ? "var(--set-empty-cell)"
                  : c.isPeak
                    ? "linear-gradient(180deg, #f43f5e, #fb923c)"
                    : pal.barGrad;
                return (
                  <button
                    key={c.date}
                    type="button"
                    className="bar-item"
                    aria-label={`${formatDateZh(c.date)} · ${c.turns} 轮对话 · ${fmtTokens(c.tokens)} tokens`}
                    onMouseMove={(e) => showFloatTip(e, {
                      title: range === "week" ? `${weekdayZh(c.date)} (${c.date.slice(5)})` : formatDateZh(c.date),
                      sub: `${c.turns} 轮对话 · ${fmtTokens(c.tokens)} tokens`,
                      isPeak: c.isPeak,
                    })}
                    onMouseLeave={() => setTip(null)}
                  >
                    <span
                      className="bar-fill"
                      style={{
                        height: `${pct}%`,
                        background: bg,
                        maxWidth: range === "week" ? "48px" : undefined,
                        ["--delay" as string]: `${idx * (range === "month" ? 12 : 34)}ms`,
                      }}
                    />
                  </button>
                );
              })}
            </div>
          )}

          <div className="usage-axis-row">
            <div className={`usage-axis${range === "week" ? " week" : ""}`}>
              {range === "year" ? (
                derived.months.map((m, i) => <span key={`${m}-${i}`}>{m}</span>)
              ) : range === "month" ? (
                [0, 7, 14, 21, derived.cells.length - 1].map((idx) => (
                  <span key={idx}>{derived.cells[idx]?.date.slice(5)}</span>
                ))
              ) : (
                derived.cells.map((c) => <span key={c.date}>{weekdayZh(c.date)}</span>)
              )}
            </div>
            {range === "year" && (
              <div className="usage-legend" aria-label="活跃强度图例">
                <span>少</span>
                <span className="usage-legend-swatches">
                  {[0, 1, 2, 3, 4, 5].map((lv) => (
                    <button
                      key={lv}
                      type="button"
                      className={`usage-legend-dot${filterLevel === lv ? " active" : ""}`}
                      style={{ background: cellColor(lv) }}
                      title={lv === 0 ? "无活跃" : `强度等级 ${lv}`}
                      aria-label={lv === 0 ? "筛选无活跃日期" : `筛选强度等级 ${lv}`}
                      onMouseEnter={() => setFilterLevel(lv)}
                      onMouseLeave={() => setFilterLevel(null)}
                    />
                  ))}
                </span>
                <span>多</span>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* 按用途分布 */}
      <Section title="按用途分布" action={<span className="set-hint tnum">{kindReadout}</span>}>
        <div className="usage-kind-block">
          <div
            className={`multi-bar${hoveredKind ? " filtering" : ""}`}
            role="img"
            aria-label={`按用途分布：${defaultKindSummary}`}
          >
            {kindTokenTotal > 0 ? kindEntries.filter((item) => item.tokens > 0).map((item) => (
              <span
                key={item.kind}
                className={`multi-seg${hoveredKind === item.kind ? " hi" : ""}`}
                style={{ flexGrow: item.tokens / kindTokenTotal, background: item.grad }}
                onMouseEnter={() => setHoveredKind(item.kind)}
                onMouseLeave={() => setHoveredKind(null)}
              />
            )) : (
              <span className="multi-seg-empty" />
            )}
          </div>
          <div className="usage-kind-list">
            {kindEntries.map((item) => (
              <div
                key={item.kind}
                className={`usage-kind-item${hoveredKind && hoveredKind !== item.kind ? " dimmed" : ""}`}
                onMouseEnter={() => item.tokens > 0 && setHoveredKind(item.kind)}
                onMouseLeave={() => setHoveredKind(null)}
              >
                <span className="usage-kind-dot" style={{ background: item.color }} aria-hidden />
                <span className="usage-kind-name">{item.label}</span>
                <span className="usage-kind-val tnum">{item.calls} 次 · {fmtTokens(item.tokens)}</span>
              </div>
            ))}
          </div>
        </div>
      </Section>

      {/* 工具调用明细 */}
      <Section title="工具调用明细">
        <table className="usage-table">
          <thead>
            <tr>
              <th scope="col">工具</th>
              <th scope="col">次数</th>
              <th scope="col">出错</th>
              <th scope="col">平均耗时</th>
            </tr>
          </thead>
          <tbody>
            {u.byTool.length ? u.byTool.map((tool) => (
              <tr key={tool.name}>
                <th scope="row" className="mono">{tool.name}</th>
                <td>{tool.count}</td>
                <td className={tool.errors ? "err" : ""}>{tool.errors}</td>
                <td>{fmtSec(tool.avgMs)}</td>
              </tr>
            )) : (
              <tr><td colSpan={4} className="set-hint">还没有工具调用</td></tr>
            )}
          </tbody>
        </table>
      </Section>

      <div className="set-hint">
        Token 来自 API 返回的用量，包括对话、上下文压缩、记忆整理和技能学习。
        {u.estimatedTokens > 0 && ` 其中 ${fmtTokens(u.estimatedTokens)} 按字数估算。`}
      </div>

      {tip && typeof document !== "undefined" && createPortal(
        <div
          className="usage-float-tip"
          style={{
            left: `${Math.min(window.innerWidth - 210, Math.max(12, tip.x - 86))}px`,
            top: `${Math.max(12, tip.y - 58)}px`,
          }}
        >
          <div className="usage-tip-head">
            {tip.dot && <span className="usage-tip-dot" style={{ background: tip.dot }} />}
            <strong>{tip.title}</strong>
            {tip.isPeak && <span className="usage-tip-peak">★ 峰值</span>}
          </div>
          <div className="usage-tip-sub">{tip.sub}</div>
        </div>,
        document.body,
      )}
    </div>
  );
}
