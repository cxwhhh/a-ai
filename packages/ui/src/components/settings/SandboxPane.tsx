"use client";
import { useEffect, useState, type ReactNode } from "react";
import type { ToolInfo } from "../../../../protocol/src/lib/shared";
import { IRetry } from "../shared/Icons";
import { SettingsRow, SettingsSection, SettingsSeg, SettingsSwitch } from "./SettingsPrimitives";
import "./SandboxPane.css";

/**
 * 设置 → 运行里的「沙箱与审计」：
 *   上半部分：隔离方式与目录展示部署配置；Docker 联网可由管理账号在这里保存。
 *   下半部分：审计日志，审批、执行和拦截记录（最近 200 条）
 * 数据来自 /api/sandbox。类型在这里单独写一份：服务端的 sandbox.ts / audit.ts 是 server-only，前端不能引用。
 */
type Info = { mode: "docker" | "seatbelt" | "bwrap" | "local"; isolated: boolean; network: boolean; dirs: { path: string; mode: "ro" | "rw" }[]; warnings: string[] };
type Entry = {
  id: number;
  sessionId: string;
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
  bwrap: "Linux Bubblewrap 沙箱",
  local: "本机，未隔离",
};
const DECISION: Record<Entry["decision"], string> = { allowed: "已执行", denied: "未批准", blocked: "已拦截" };

const AUDIT_TIME = new Intl.DateTimeFormat("sv-SE", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });

export function SandboxPane({ policy, tools, skillsEnabled, onViewChange }: { skillsEnabled: boolean; policy: ReactNode; tools: ToolInfo[]; onViewChange(): void }) {
  const [data, setData] = useState<{ info: Info; audit: Entry[]; unavailable?: Record<string, string>; canManageNetwork: boolean } | null>(null);
  const [savingNetwork, setSavingNetwork] = useState(false);
  const [networkMessage, setNetworkMessage] = useState("");
  const [err, setErr] = useState("");
  const [view, setView] = useState<"policy" | "audit" | "tools">("policy");
  const [auditSearch, setAuditSearch] = useState("");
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
      setNetworkMessage("已保存。已通知后台终端停止，运行中的前台命令沿用原策略，新命令使用新设置。");
    } catch (e) {
      setNetworkMessage(e instanceof Error ? e.message : "保存失败，请重试");
    } finally {
      setSavingNetwork(false);
    }
  };

  const info = data?.info;
  const keyword = auditSearch.trim().toLowerCase();
  const rows = data?.audit.filter((entry) => (filter === "all" || entry.decision !== "allowed") &&
    [entry.sessionId, entry.tool, entry.command, entry.reason, entry.cwd].some(value => value.toLowerCase().includes(keyword))) ?? [];
  const needle = query.trim().toLowerCase();
  const visibleTools = tools.filter((tool) => `${tool.name} ${tool.description}`.toLowerCase().includes(needle));

  return <>
    <SettingsSeg
      ariaLabel="运行视图"
      className="set-run-tabs"
      value={view}
      options={[
        ["policy", "策略与沙箱"],
        ["audit", data ? `审计日志 (${data.audit.length})` : "审计日志"],
        ["tools", `可用工具 (${tools.length})`],
      ]}
      onChange={(next) => {
        const value = next as "policy" | "audit" | "tools";
        if (value !== view) {
          setView(value);
          onViewChange();
        }
      }}
    />
    {view === "policy" && <>
      {policy}
      <SettingsSection title="沙箱环境" hint="终端命令与 Python 在这里执行">
        {loading && !info && <div className="set-skeleton" role="status" aria-label="正在读取沙箱环境"><span /><span /><span /></div>}
        {err && <div className="set-notice error" role="alert">沙箱信息读取失败：{err}</div>}
        {info && data && <>
          <SettingsRow label="隔离方式" hint={info.isolated ? "命令只能访问工作区和授权目录" : "命令可访问本机，仍受路径检查与审批约束"}>
            <span className={`sbx-badge ${info.isolated ? "ok" : "warn"}`}>{MODE[info.mode]}</span>
          </SettingsRow>
          <SettingsRow label="沙箱联网" hint="切换适用于 Docker、macOS Seatbelt 与 Linux Bubblewrap；会停止后台终端，前台命令下次执行时生效"
            footer={!info.isolated || !data.canManageNetwork || networkMessage ? <div className="set-hint" role="status">
              {networkMessage || (!info.isolated ? "当前是未隔离的本机模式，命令不受沙箱联网开关控制。" : "请使用部署管理账号修改全局联网设置。")}
            </div> : undefined}>
            <SettingsSwitch ariaLabel="允许沙箱联网" checked={info.network}
              disabled={savingNetwork || !data.canManageNetwork || !info.isolated} onChange={(checked) => void changeNetwork(checked)} />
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

    {view === "audit" && <SettingsSection title="审计日志" hint="最近 200 条审批和执行记录。批准只代表允许操作，删除对话会保留审计记录。" action={
      <button type="button" className="icon-btn" title="刷新审计日志" aria-label="刷新审计日志" disabled={loading} onClick={() => void load()}><IRetry /></button>
    }>
      <div className="sbx-bar">
        <input className="set-input" type="search" aria-label="搜索审计记录" placeholder="搜索工具、会话 ID、命令、目录或原因"
          value={auditSearch} onChange={(event) => setAuditSearch(event.target.value)} />
        <SettingsSeg
          ariaLabel="审计筛选"
          value={filter}
          options={[["all", "全部"], ["blocked", "拒绝与拦截"]]}
          onChange={(v) => setFilter(v as "all" | "blocked")}
        />
      </div>
      {err && <div className="set-notice error" role="alert">审计日志读取失败：{err}</div>}
      {!rows.length && !err && <div className="set-empty">{loading ? "正在读取审计日志…" : "暂无匹配记录"}</div>}
      {rows.map((entry) => <div key={entry.id} className="sbx-item">
        <button type="button" className="sbx-line" aria-expanded={open === entry.id} onClick={() => setOpen(open === entry.id ? null : entry.id)}>
          <time className="sbx-time" dateTime={new Date(entry.createdAt).toISOString()}>{AUDIT_TIME.format(entry.createdAt)}</time>
          <span className={`sbx-dec ${entry.decision}`}>{["approval", "tool"].includes(entry.sandbox) && entry.decision === "allowed" ? "已记录" : DECISION[entry.decision]}</span>
          <code className="sbx-cmd">{entry.tool} · {entry.command.split("\n")[0]}</code>
          <span className="sbx-exit ellipsis" title={entry.reason}>{["approval", "tool"].includes(entry.sandbox) ? entry.reason : entry.decision === "allowed" ? (entry.timedOut ? "超时" : `退出码 ${entry.exitCode ?? "—"}`) : "—"}</span>
        </button>
        {open === entry.id && <div className="sbx-detail">
          <pre className="sbx-pre">{entry.command}</pre>
          <div className="set-hint">会话 {entry.sessionId} · {entry.cwd && `目录 ${entry.cwd} · `}{entry.sandbox} · {entry.durationMs}ms{entry.reason ? ` · ${entry.reason}` : ""}</div>
        </div>}
      </div>)}
    </SettingsSection>}

    {view === "tools" && <SettingsSection bare title="可用工具" hint={`显示 ${visibleTools.length} / ${tools.length} 个注册工具，实际可用性取决于轮次与授权`} action={
      <input type="search" className="set-input set-tool-search" aria-label="搜索工具" placeholder="搜索工具" value={query} onChange={(event) => setQuery(event.target.value)} />
    }>
      <div className="tool-grid">{visibleTools.map((tool) => <article key={tool.name} className="set-card tool-cell" title={tool.description}>
        <div className="mono">{tool.name}{tool.deferred && " · 按需"}</div>
        <div className="set-hint">{tool.name === "load_skill" && !skillsEnabled ? "技能已关闭" :
          !data?.unavailable ? "运行条件待确认" : data.unavailable[tool.name] ||
            (["stop_terminal", "list_terminals", "write_stdin"].includes(tool.name) ? "仅 Docker 临时轮次" : "")}</div>
        <div className="tool-cell-desc">{tool.description.split(/(?<=[。!！?？])\s*|(?<=\.)(?=\s|$)/)[0]}</div>
      </article>)}</div>
      {!visibleTools.length && <div className="set-empty">没有匹配的工具</div>}
    </SettingsSection>}
  </>;
}
