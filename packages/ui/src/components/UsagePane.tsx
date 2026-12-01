"use client";
import { useEffect, useState, type MouseEvent } from "react";
import { api } from "../lib/client";
import type { UsageStats } from "../../../protocol/src/lib/settings";
import { SettingsSection as Section, SettingsSeg } from "./SettingsPrimitives";

const KIND_META: {
  kind: UsageStats["byKind"][number]["kind"];
  label: string;
  color: string;
  grad: string;
}[] = [
  { kind: "chat", label: "对话", color: "#6e56cf", grad: "linear-gradient(90deg, #6e56cf, #8b5cf6)" },
  { kind: "compact", label: "上下文压缩", color: "#0284c7", grad: "linear-gradient(90deg, #0284c7, #38bdf8)" },
  { kind: "reflect", label: "记忆整理", color: "#d97757", grad: "linear-gradient(90deg, #d97757, #f59e0b)" },
  { kind: "learn", label: "技能学习", color: "#0d9488", grad: "linear-gradient(90deg, #0d9488, #2dd4bf)" },
];

type PaletteId = "aurora" | "apple" | "violet";

const CHART_PALETTES: Record<PaletteId, { label: string; dot: string; bar: string; peak: string }> = {
  aurora: {
    label: "极光光谱",
    dot: "linear-gradient(135deg, #38bdf8, #a855f7, #f43f5e)",
    bar: "linear-gradient(180deg, #f43f5e 0%, #a855f7 52%, #6366f1 100%)",
    peak: "linear-gradient(180deg, #fb7185 0%, #c084fc 50%, #38bdf8 100%)",
  },
  apple: {
    label: "青岚多色",
    dot: "linear-gradient(135deg, #10b981, #38bdf8, #fb7185)",
    bar: "linear-gradient(180deg, #fb7185 0%, #38bdf8 55%, #10b981 100%)",
    peak: "linear-gradient(180deg, #f43f5e 0%, #0ea5e9 55%, #14b8a6 100%)",
  },
  violet: {
    label: "暮光纯紫",
    dot: "linear-gradient(135deg, #c4b5fd, #8b5cf6, #6d28d9)",
    bar: "linear-gradient(180deg, #8b5cf6 0%, #a78bfa 62%, #c4b5fd 100%)",
    peak: "linear-gradient(180deg, #7c3aed 0%, #8b5cf6 58%, #ddd6fe 100%)",
  },
};

const fmt = (n: number) => (n >= 10000 ? `${(n / 1000).toFixed(1)}k` : n.toLocaleString());
const sec = (ms: number) => (ms < 1000 ? `${Math.round(ms)}ms` : ms < 60000 ? `${(ms / 1000).toFixed(1)}s` : `${(ms / 60000).toFixed(1)}min`);

function onTileMove(e: MouseEvent<HTMLDivElement>) {
  const rect = e.currentTarget.getBoundingClientRect();
  e.currentTarget.style.setProperty("--mx", `${e.clientX - rect.left}px`);
  e.currentTarget.style.setProperty("--my", `${e.clientY - rect.top}px`);
}

/**
 * 设置 → 用量：全部数据来自 GET /api/usage，不虚构时间跨度；
 * 保留鼠标悬停与键盘聚焦同一套固定标题读数，并支持在“对话轮次 / Token 消耗”与多色光谱间原地切换。
 */
export function UsagePane() {
  const [u, setU] = useState<UsageStats | null>(null);
  const [metric, setMetric] = useState<"turns" | "tokens">("turns");
  const [palette, setPalette] = useState<PaletteId>("aurora");
  const [hoveredDay, setHoveredDay] = useState<string>();
  const [focusedDay, setFocusedDay] = useState<string>();
  const [activeKind, setActiveKind] = useState<string | null>(null);
  const [err, setErr] = useState("");

  useEffect(() => {
    api.usage().then(setU).catch((e) => setErr(String(e)));
  }, []);

  if (err) return <div className="set-hint">读取失败：{err}</div>;
  if (!u) return <div className="set-hint">统计中…</div>;

  const valueOf = (day: UsageStats["byDay"][number]) => (metric === "turns" ? day.turns : day.tokens);
  const peak = Math.max(0, ...u.byDay.map(valueOf));
  const activeDay = u.byDay.find((day) => day.date === (hoveredDay ?? focusedDay));
  const totalTokens = u.inputTokens + u.outputTokens;
  const pal = CHART_PALETTES[palette];

  const tiles: { label: string; value: string; detail: string; accent: string }[] = [
    {
      label: "对话轮次",
      value: fmt(u.turns),
      detail: `${u.sessions} 个会话${u.artifacts ? ` · ${u.artifacts} 个产出` : ""}`,
      accent: "#d97757",
    },
    {
      label: "模型调用",
      value: fmt(u.modelCalls),
      detail: `平均 ${sec(u.modelCalls ? u.modelMs / u.modelCalls : 0)}`,
      accent: "#6e56cf",
    },
    {
      label: "工具调用",
      value: fmt(u.toolCalls),
      detail: [
        u.toolErrors ? `${u.toolErrors} 次出错` : "全部成功",
        u.toolSkipped ? `${u.toolSkipped} 次未执行` : "",
      ].filter(Boolean).join(" · "),
      accent: "#0284c7",
    },
    {
      label: "Tokens",
      value: fmt(totalTokens),
      detail: `输入 ${fmt(u.inputTokens)} · 输出 ${fmt(u.outputTokens)} · 缓存 ${fmt(u.cacheHitTokens)}`,
      accent: "#0d9488",
    },
  ];

  const kindEntries = KIND_META.map((meta) => {
    const item = u.byKind.find((entry) => entry.kind === meta.kind);
    return { ...meta, calls: item?.calls ?? 0, tokens: item?.tokens ?? 0 };
  });
  const kindTokenTotal = kindEntries.reduce((sum, item) => sum + item.tokens, 0);

  return (
    <div className="usage">
      <div className="tiles">
        {tiles.map((tile) => (
          <div
            className="set-card tile"
            key={tile.label}
            style={{ ["--tile-accent" as string]: tile.accent }}
            onMouseMove={onTileMove}
          >
            <div className="tile-head">
              <span className="tile-k">{tile.label}</span>
              <span className="tile-dot" aria-hidden />
            </div>
            <div className="tile-v">{tile.value}</div>
            <div className="tile-sub">{tile.detail}</div>
          </div>
        ))}
      </div>

      <section className="set-card chart-block" aria-label={metric === "turns" ? "近 14 天对话轮次" : "近 14 天 Token 消耗"}>
        <div className="chart-head">
          <div className="chart-title-group">
            <h3>{metric === "turns" ? "近 14 天对话轮次" : "近 14 天 Token 消耗"}</h3>
            <span className="set-hint">
              {activeDay
                ? `${activeDay.date.slice(5)} · ${activeDay.turns} 轮 · ${fmt(activeDay.tokens)} tokens`
                : `峰值 ${metric === "turns" ? `${peak} 轮` : `${fmt(peak)} tokens`} · 模型 ${sec(u.modelMs)} · 工具 ${sec(u.toolMs)}`}
            </span>
          </div>
          <div className="chart-tools">
            <div className="usage-palettes" role="group" aria-label="图表配色">
              {(Object.keys(CHART_PALETTES) as PaletteId[]).map((id) => (
                <button
                  key={id}
                  type="button"
                  className={`usage-pal-btn${palette === id ? " active" : ""}`}
                  style={{ background: CHART_PALETTES[id].dot }}
                  title={CHART_PALETTES[id].label}
                  aria-label={CHART_PALETTES[id].label}
                  aria-pressed={palette === id}
                  onClick={() => setPalette(id)}
                />
              ))}
            </div>
            <SettingsSeg
              ariaLabel="图表指标"
              value={metric}
              options={[["turns", "轮次"], ["tokens", "Tokens"]]}
              onChange={(v) => setMetric(v as "turns" | "tokens")}
            />
          </div>
        </div>

        <div className="bars" onMouseLeave={() => setHoveredDay(undefined)}>
          {u.byDay.map((day) => {
            const v = valueOf(day);
            const isPeak = peak > 0 && v === peak;
            const isActive = activeDay?.date === day.date;
            return (
              <button
                key={day.date}
                type="button"
                className="bar-col"
                data-active={isActive || undefined}
                aria-label={`${day.date} · ${day.turns} 轮 · ${fmt(day.tokens)} tokens`}
                onMouseEnter={() => setHoveredDay(day.date)}
                onFocus={() => setFocusedDay(day.date)}
                onBlur={() => setFocusedDay(undefined)}
              >
                <span
                  className="bar"
                  style={{
                    height: v === 0 ? "3px" : `${Math.max(8, (v / Math.max(1, peak)) * 100)}%`,
                    background: v === 0 ? undefined : isPeak ? pal.peak : pal.bar,
                  }}
                  data-zero={v === 0 || undefined}
                  data-peak={isPeak || undefined}
                />
              </button>
            );
          })}
        </div>
        <div className="bar-axis">
          <span>{u.byDay[0]?.date.slice(5)}</span>
          <span>近 14 天</span>
          <span>今天</span>
        </div>
      </section>

      <Section title="按用途分布">
        <div className="usage-kind-wrap">
          <div
            className={`usage-kind-bar${activeKind ? " filtering" : ""}`}
            role="img"
            aria-label={`按用途 Token 占比：${kindEntries.map((item) => `${item.label} ${fmt(item.tokens)}`).join("、")}`}
          >
            {kindTokenTotal > 0 ? kindEntries.filter((item) => item.tokens > 0).map((item) => (
              <span
                key={item.kind}
                className={`usage-kind-seg${activeKind === item.kind ? " hi" : ""}`}
                style={{ flexGrow: item.tokens / kindTokenTotal, background: item.grad }}
                onMouseEnter={() => setActiveKind(item.kind)}
                onMouseLeave={() => setActiveKind(null)}
                title={`${item.label}：${item.calls} 次 · ${fmt(item.tokens)} tokens`}
              />
            )) : <span className="usage-kind-empty" />}
          </div>
          <div className="usage-kinds">
            {kindEntries.map((item) => (
              <div
                key={item.kind}
                className={activeKind && activeKind !== item.kind ? "dimmed" : undefined}
                onMouseEnter={() => item.tokens > 0 && setActiveKind(item.kind)}
                onMouseLeave={() => setActiveKind(null)}
              >
                <strong><i style={{ background: item.color }} aria-hidden />{item.label}</strong>
                <span>{item.calls} 次 · {fmt(item.tokens)} tokens</span>
              </div>
            ))}
          </div>
        </div>
      </Section>

      <Section title="按工具统计">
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
                <td>{sec(tool.avgMs)}</td>
              </tr>
            )) : (
              <tr><td colSpan={4} className="set-hint">还没有工具调用</td></tr>
            )}
          </tbody>
        </table>
      </Section>

      <div className="set-hint">
        Token 来自 API 返回的用量，包括对话、上下文压缩、记忆整理和技能学习。
        {u.estimatedTokens > 0 && ` 其中 ${fmt(u.estimatedTokens)} 按字数估算。`}
      </div>
    </div>
  );
}
