"use client";
import { useEffect, useState, type ReactNode } from "react";
import type { ToolInfo } from "../../../protocol/src/lib/shared";
import { IRetry } from "./Icons";
import { SettingsRow, SettingsSection, SettingsSwitch } from "./SettingsPrimitives";

/**
 * 设置 → 运行里的「沙箱与审计」：
 *   上半部分：隔离方式与目录展示部署配置；Docker 联网可由管理账号在这里保存。
 *   下半部分：审计日志，agent 执行过或被拦下的每一条命令（最近 200 条）
 * 数据来自 /api/sandbox。类型在这里单独写一份：服务端的 sandbox.ts / audit.ts 是 server-only，前端不能引用。
 */
type Info = { mode: "docker" | "seatbelt" | "local"; isolated: boolean; network: boolean; dirs: { path: string; mode: "ro" | "rw" }[]; warnings: string[] };
type Entry = {
  id: number;
  tool: string;
  command: string;
  cwd: string;
  sandbox: string;
  decision: "allowed" | "denied" | "blocked";
  reason: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  createdAt: number;
};

const MODE: Record<Info["mode"], string> = {
  docker: "Docker 容器",
  seatbelt: "macOS 系统沙箱",
  local: "本机，未隔离",
};
const DECISION: Record<Entry["decision"], string> = { allowed: "已执行", denied: "用户拒绝", blocked: "已拦截" };

const AUDIT_TIME = new Intl.DateTimeFormat("sv-SE", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });

export function SandboxPane({ policy, tools, onViewChange }: { policy: ReactNode; tools: ToolInfo[]; onViewChange(): void }) {
  const [data, setData] = useState<{ info: Info; audit: Entry[]; canManageNetwork: boolean } | null>(null);
  const [savingNetwork, setSavingNetwork] = useState(false);
  const [networkMessage, setNetworkMessage] = useState("");
  const [err, setErr] = useState("");
  const [view, setView] = useState<"policy" | "audit" | "tools">("policy");
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<"all" | "blocked">("all");
  const [open, setOpen] = useState<number | null>(null);

  const load = async () => {
    setErr("");
    setLoading(true);
    try {
      const response = await fetch("/api/sandbox", { cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      setData(await response.json());
    } catch (error) { setErr(error instanceof Error ? error.message : String(error)); }
    finally { setLoading(false); }
  };
  useEffect(() => void load(), []);

  /** 以服务器回执为准更新开关；失败保留原状态，避免界面显示已联网而实际未保存。 */
  const changeNetwork = async (network: boolean) => {
    if (savingNetwork) return;
    setSavingNetwork(true);
    setNetworkMessage("");
    try {
      const response = await fetch("/api/sandbox", {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ network }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "保存失败");
      setData((old) => old ? { ...old, info: { ...old.info, network: result.network } } : old);
      setNetworkMessage("已保存，从下一次工具执行生效；正在运行的命令不受影响。");
    } catch (e) {
      setNetworkMessage(e instanceof Error ? e.message : "保存失败，请重试");
    } finally {
      setSavingNetwork(false);
    }
  };

  const info = data?.info;
  const rows = data?.audit.filter((entry) => filter === "all" || entry.decision !== "allowed") ?? [];
  const needle = query.trim().toLowerCase();
  const visibleTools = tools.filter((tool) => `${tool.name} ${tool.description}`.toLowerCase().includes(needle));

  return <>
    <div className="seg text set-run-tabs" role="group" aria-label="运行视图">
      {([["policy", "策略与沙箱", undefined], ["audit", "审计日志", data?.audit.length], ["tools", "可用工具", tools.length]] as const).map(([value, label, count]) =>
        <button key={value} type="button" className={view === value ? "on" : ""} aria-pressed={view === value} onClick={() => {
          if (value !== view) { setView(value); onViewChange(); }
        }}>{label}{count !== undefined && <span className="set-count">{count}</span>}</button>
      )}
    </div>
    {view === "policy" && <>
      {policy}
      <SettingsSection title="沙箱环境" hint="终端命令与 Python 在这里执行">
        {loading && !info && <div className="set-skeleton" role="status" aria-label="正在读取沙箱环境"><span /><span /><span /></div>}
        {err && <div className="set-notice error" role="alert">沙箱信息读取失败：{err}</div>}
        {info && data && <>
          <SettingsRow label="隔离方式" hint={info.isolated ? "命令只能访问工作区和授权目录" : "命令可访问本机，仍受路径检查与审批约束"}>
            <span className={`sbx-badge ${info.isolated ? "ok" : "warn"}`}>{MODE[info.mode]}</span>
          </SettingsRow>
          <SettingsRow label="Docker 沙箱联网" hint="允许终端命令和 Python 访问网络，对所有会话生效"
            footer={info.mode !== "docker" || !data.canManageNetwork || networkMessage ? <div className="set-hint" role="status">
              {networkMessage || (info.mode !== "docker" ? "当前未使用 Docker 沙箱。" : "请使用部署管理账号修改全局联网设置。")}
            </div> : undefined}>
            <SettingsSwitch ariaLabel="允许 Docker 沙箱联网" checked={info.network}
              disabled={savingNetwork || !data.canManageNetwork || info.mode !== "docker"} onChange={(checked) => void changeNetwork(checked)} />
          </SettingsRow>
          <SettingsRow stacked label="授权的本机目录" hint="由部署配置提供，敏感路径仍受保护" footer={
            <div className="sbx-dir-list">
              {info.dirs.length ? info.dirs.map((dir) => <div key={dir.path} className="sbx-dir">
                <span className="mono">{dir.path}</span><span className={`sbx-tag ${dir.mode}`}>{dir.mode === "ro" ? "只读" : "读写"}</span>
              </div>) : <div className="set-hint">未配置（只能访问工作区）</div>}
            </div>
          } />
          {info.warnings.map((warning) => <div key={warning} className="set-notice error">{warning}</div>)}
        </>}
      </SettingsSection>
    </>}

    {view === "audit" && <SettingsSection title="审计日志" hint="最近 200 条记录，包含执行、拒绝和拦截的命令" action={
      <button type="button" className="icon-btn" title="刷新审计日志" aria-label="刷新审计日志" disabled={loading} onClick={() => void load()}><IRetry /></button>
    }>
      <div className="sbx-bar">
        <div className="seg text" role="group" aria-label="审计筛选">
          <button type="button" className={filter === "all" ? "on" : ""} aria-pressed={filter === "all"} onClick={() => setFilter("all")}>全部</button>
          <button type="button" className={filter === "blocked" ? "on" : ""} aria-pressed={filter === "blocked"} onClick={() => setFilter("blocked")}>拒绝与拦截</button>
        </div>
      </div>
      {err && <div className="set-notice error" role="alert">审计日志读取失败：{err}</div>}
      {!rows.length && !err && <div className="set-empty">{loading ? "正在读取审计日志…" : "还没有记录"}</div>}
      {rows.map((entry) => <div key={entry.id} className="sbx-item">
        <button type="button" className="sbx-line" aria-expanded={open === entry.id} onClick={() => setOpen(open === entry.id ? null : entry.id)}>
          <time className="sbx-time" dateTime={new Date(entry.createdAt).toISOString()}>{AUDIT_TIME.format(entry.createdAt)}</time>
          <span className={`sbx-dec ${entry.decision}`}>{DECISION[entry.decision]}</span>
          <code className="sbx-cmd">{entry.tool === "run_python" ? "python " : "$ "}{entry.command.split("\n")[0]}</code>
          <span className="sbx-exit">{entry.decision === "allowed" ? (entry.timedOut ? "超时" : `退出码 ${entry.exitCode ?? "—"}`) : "—"}</span>
        </button>
        {open === entry.id && <div className="sbx-detail">
          <pre className="sbx-pre">{entry.command}</pre>
          <div className="set-hint">目录 {entry.cwd} · {entry.sandbox} · {entry.durationMs}ms{entry.reason ? ` · ${entry.reason}` : ""}</div>
        </div>}
      </div>)}
    </SettingsSection>}

    {view === "tools" && <SettingsSection bare title="可用工具" hint={`显示 ${visibleTools.length} / ${tools.length} 个`} action={
      <input type="search" className="set-input set-tool-search" aria-label="搜索工具" placeholder="搜索工具" value={query} onChange={(event) => setQuery(event.target.value)} />
    }>
      <div className="tool-grid">{visibleTools.map((tool) => <article key={tool.name} className="set-card tool-cell" title={tool.description}>
        <div className="mono">{tool.name}</div>
        <div className="tool-cell-desc">{tool.description.split(/(?<=[。.!！?？])\s*/)[0]}</div>
      </article>)}</div>
      {!visibleTools.length && <div className="set-empty">没有匹配的工具</div>}
    </SettingsSection>}
  </>;
}
