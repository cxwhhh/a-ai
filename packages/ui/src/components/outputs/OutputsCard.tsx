"use client";
import { toolStatus, type Artifact, type StoredMessage } from "../../../../protocol/src/lib/shared";
import { collectChangedPaths, normalizeOutputPath, type OutputItem, type UsedItem, type View } from "../../../../protocol/src/lib/outputs";
import { describeStep, rowState, type RowState } from "../trace/Trace";
import { useEffect, useId, useMemo, useState } from "react";
import { computeFileChangeStats, fileChanges } from "../../lib/diff";
import "./OutputsCard.css";
import { ICheck, IChevron, IDiffDoc, IX } from "../shared/Icons";
import { FileExtBadge, KindIcon } from "../shared/KindIcon";
import { IconPicker } from "../sidebar/IconPicker";
import { subagentIcon } from "../../../../protocol/src/lib/agentIcons";
import type { RunningDelegation } from "../../../../subagent/subagent-recovery/src/ownership-claim";
import { api } from "../../lib/client";
import { WebThumbnail } from "./WebThumbnail";

/** 类型图标带颜色（KindIcon）：代码绿、网页蓝、文档橙、图表粉 */
const ICON = {
  code: <KindIcon kind="code" />,
  doc: <KindIcon kind="doc" />,
  web: <KindIcon kind="web" />,
  chart: <KindIcon kind="chart" />,
  file: <KindIcon kind="file" />,
  folder: <KindIcon kind="folder" />,
};

/**
 * 任务面板：点右上角的“任务与文件”按钮弹出的悬浮卡片（仿 Claude），大小固定，不能拖动。
 * 它是“钉住”的：点空白处、打开文件都不会收起，只有点右上角的 × 才关。
 * 从上到下（2026-10-29 改）：
 *   - 输出：标题行“输出 ×”，下面两列缩略图卡片（内容开头的小白纸 + 名字 + 产出物/新建/已修改 · 类型），
 *     默认只显示最新 2 个，多的点“展开全部”
 *   - 进度：最近一次任务里 agent 走过的每一步（工具调用），节点连成的链路，右侧是每步耗时（可折叠）
 *   - 本次会话中已使用：读过的文件、看过的目录、抓过的网页（可折叠）
 * 原来顶部的“已完成 · N 步 · 耗时”状态行、进度条和用户原话已去掉。折叠状态存在 localStorage 的 a.panelOpen 里。
 */
export function OutputsCard(props: {
  id?: string;
  messages: StoredMessage[];
  /** 本对话的产出物全文：输出缩略图里要显示内容开头 */
  artifacts: Artifact[];
  running: Record<string, number>;
  streaming: boolean;
  outputs: OutputItem[];
  used: UsedItem[];
  active?: View | null;
  hidden?: boolean;
  subagents?: { sessionId: string; runId: string | null; open(task: RunningDelegation): void };
  onOpen(v: View): void;
  onClose(): void;
}) {
  const { outputs, used, active, messages, streaming } = props;
  const isActive = (v?: View) => !!v && !!active && JSON.stringify(v) === JSON.stringify(active);
  const steps = lastTaskSteps(messages, props.running, streaming);
  const real = steps.filter((s) => s.id !== "thinking");
  const done = real.filter((s) => s.state === "done").length;
  const [open, setOpen] = useState<Record<string, boolean>>({ steps: true, out: true, subagents: true });
  useEffect(() => {
    try {
      const saved = localStorage.getItem("a.panelOpen");
      if (saved) setOpen((initial) => ({ ...initial, ...JSON.parse(saved) }));
    } catch {}
  }, []);
  const toggle = (k: string) =>
    setOpen((o) => {
      const n = { ...o, [k]: !o[k] };
      try {
        localStorage.setItem("a.panelOpen", JSON.stringify(n));
      } catch {}
      return n;
    });

  // 每个写过的文件：新建还是修改、净增删行数（与 TurnFileChanges 和 Changes 页共用 computeFileChangeStats）
  const stats = useMemo(() => {
    const artifactByPath = new Map<string, Artifact>();
    for (const artifact of props.artifacts) {
      if (artifact.workspaceApp || !artifact.file) continue;
      artifactByPath.set(normalizeOutputPath(artifact.file) ?? artifact.file, artifact);
    }
    const m = new Map<string, { add: number; del: number; isNew: boolean }>();
    for (const o of outputs) {
      if (o.view.type !== "file") continue;
      const artifact = artifactByPath.get(normalizeOutputPath(o.view.path) ?? o.view.path);
      const ch = fileChanges(messages, o.view.path, artifact);
      if (!ch.length) continue;
      const count = computeFileChangeStats(messages, o.view.path, artifact, messages);
      if (!count) continue;
      m.set(o.key, { ...count, isNew: ch[0].isNew });
    }
    return m;
  }, [outputs, messages, props.artifacts]);

  const [allOuts, setAllOuts] = useState(false);
  // 网页使用真实首屏，文档和代码保留正文摘要。已部署网页的源码通过应用接口读取。
  const previews = useMemo(() => {
    const m = new Map<string, { text?: string; svg?: string; html?: string; app?: Artifact["workspaceApp"] }>();
    const artifacts = new Map(props.artifacts.map((artifact) => [artifact.id, artifact]));
    for (const o of outputs) {
      let raw = "";
      if (o.view.type === "artifact") {
        const artifact = artifacts.get(o.view.id);
        if (artifact?.workspaceApp) { m.set(o.key, { app: artifact.workspaceApp }); continue; }
        raw = artifact?.content ?? "";
      } else {
        const ch = fileChanges(messages, o.view.path);
        raw = ch.length ? ch[ch.length - 1].after : "";
      }
      if (raw && /^(html|htm)$/.test(o.ext)) m.set(o.key, { html: raw });
      else if (o.ext === "svg" && /<svg[\s>]/i.test(raw)) m.set(o.key, { svg: raw });
      else if (raw) m.set(o.key, { text: previewText(raw, o.ext) });
    }
    return m;
  }, [outputs, messages, props.artifacts]);

  // 定时重绘：运行中每秒一次（总耗时在走），平时 30 秒一次（刷新“几分钟前”）
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), streaming ? 1000 : 30_000);
    return () => clearInterval(t);
  }, [streaming]);


  return (
    <aside id={props.id} className="panel oc" aria-label="任务面板" data-panel hidden={props.hidden}>
      {/* 输出放在最上面（2026-10-29，仿 Claude）：标题行“输出 ×”，下面两列缩略图卡片。
          默认只显示最新的 2 个，多了点“展开全部”看其余的 */}
      <section className="oc-outs">
        <div className="oc-outs-head">
          <b>输出</b>
          <button className="icon-btn oc-x" onClick={props.onClose} title="关闭">
            <IX width={14} height={14} />
          </button>
        </div>
        {outputs.length === 0 ? (
          <div className="panel-empty">生成的网页、文档、代码和写入的文件会出现在这里。</div>
        ) : (
          <div className="oc-thumbs">
            {(allOuts ? outputs : outputs.slice(0, 2)).map((o) => {
              const pv = previews.get(o.key);
              const st = stats.get(o.key);
              const slash = o.name.lastIndexOf("/");
              const base = o.view.type === "file" && slash >= 0 ? o.name.slice(slash + 1) : o.name;
              return (
                <button key={o.key} className={`oc-thumb ${isActive(o.view) ? "active" : ""}`} onClick={() => props.onOpen(o.view)} title={o.name}>
                  <span className={`oc-thumb-pv ${o.icon}${pv?.app || pv?.html ? " has-web-thumbnail" : ""}`}>
                    {pv?.app ? <WebThumbnail appId={pv.app.id} revision={pv.app.revision} />
                    : pv?.html ? <WebThumbnail html={pv.html} />
                    : pv?.svg ? (
                      // SVG 用 <img> 画，里面的脚本不会执行
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(pv.svg)}`} alt="" />
                    ) : pv?.text ? (
                      <>
                        <b>{base}</b>
                        <span>{pv.text}</span>
                      </>
                    ) : (
                      <span className="oc-thumb-ico">{ICON[o.icon]}</span>
                    )}
                  </span>
                  <span className="oc-thumb-name ellipsis">{base}</span>
                  <span className="oc-thumb-sub ellipsis">
                    {pv?.app ? "云端" : o.view.type === "artifact" ? "产出物" : st && !st.isNew ? "已修改" : "新建"} · {o.ext.toUpperCase() || "文件"}
                  </span>
                </button>
              );
            })}
          </div>
        )}
        {outputs.length > 2 && (
          <button className="oc-more" onClick={() => setAllOuts((v) => !v)}>
            {allOuts ? "收起" : `展开全部 ${outputs.length} 个`}
            <IChevron className={allOuts ? "up" : ""} width={12} height={12} />
          </button>
        )}
      </section>

      {/* 原来这里是“已完成 · N 步 · 耗时”状态行、进度条和用户这次说的话（2026-10-29 按用户要求去掉）。
          状态还能从下面“进度”一栏和对话里看到 */}
      <Sec k="steps" open={open} onToggle={toggle} label="进度" meta={real.length ? `${done}/${real.length}` : undefined}>
        {steps.length === 0 ? (
          <div className="panel-empty">这次对话还没有调用工具。</div>
        ) : (
          <ol className="chain">
            {steps.map((s) => (
              <li key={s.id} className={`chain-step s-${s.state}`}>
                <span className="chain-dot">{s.state === "done" && <ICheck width={9} height={9} strokeWidth={2.2} />}</span>
                <span className="chain-verb">{s.verb}</span>
                {s.target ? <span className="chain-target ellipsis">{s.target}</span> : <span className="chain-target" />}
                {s.ms !== undefined && <span className="chain-ms">{fmtMs(s.ms)}</span>}
              </li>
            ))}
          </ol>
        )}
      </Sec>

      {!props.hidden && props.subagents && <Sec k="subagents" open={open} onToggle={toggle} label="子 Agent">
        <RunningSubagents key={`${props.subagents.sessionId}:${props.subagents.runId}`} {...props.subagents} />
      </Sec>}

      <Sec k="used" open={open} onToggle={toggle} label="本次会话中已使用" meta={used.length ? String(used.length) : undefined}>
        {used.length === 0 && <div className="panel-empty">读过的文件、看过的网页会出现在这里。</div>}
        {used.map((u) =>
          u.view ? (
            <button key={u.key} className={`out-row used ${isActive(u.view) ? "active" : ""}`} onClick={() => props.onOpen(u.view!)}>
              <span className="out-ico">{ICON[u.icon]}</span>
              <span className="out-label">{u.label}</span>
              <span className="out-name ellipsis mono">{u.detail}</span>
            </button>
          ) : (
            <a key={u.key} className="out-row used" href={u.href} target="_blank" rel="noreferrer">
              <span className="out-ico">{ICON[u.icon]}</span>
              <span className="out-label">{u.label}</span>
              <span className="out-name ellipsis">{u.detail}</span>
            </a>
          ),
        )}
      </Sec>
    </aside>
  );
}

/** 每次挂载只查询当前父运行，关闭或切换会话时撤销旧请求。 */
function RunningSubagents({ sessionId, runId, open }: NonNullable<Parameters<typeof OutputsCard>[0]["subagents"]>) {
  const [tasks, setTasks] = useState<RunningDelegation[]>([]);
  useEffect(() => {
    if (!sessionId || !runId) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const data = await api.runningSubagents(sessionId, runId!, controller.signal);
        if (!controller.signal.aborted) setTasks(data.tasks);
      } catch { /* 连接恢复后按当前运行重新读。 */ }
      if (!controller.signal.aborted) timer = setTimeout(refresh, 700);
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [sessionId, runId]);

  if (!tasks.length) return <div className="panel-empty">暂无运行中的子 Agent</div>;
  return <>{tasks.map((task) => <button type="button" key={task.id} className="out-row" onClick={() => open(task)} title={task.name}>
    <span className="out-ico"><IconPicker value={subagentIcon(task.id)} size={15} /></span>
    <span className="out-name ellipsis">{task.name}</span>
    <span className="chain-ms" title={task.estimated ? "含估算 token 用量" : "累计输入和输出 token"}>
      {fmtMs(Math.max(0, Date.now() - task.createdAt))} · {task.estimated ? "约 " : ""}{task.tokens.toLocaleString()} token
    </span>
  </button>)}</>;
}

/** 缩略图用的纯文字：网页去掉 <style>/<script> 和标签，Markdown 去掉 # * ` 这些符号，代码保留换行 */
function previewText(raw: string, ext: string) {
  let t = raw.slice(0, 4000);
  if (ext === "html" || ext === "htm") t = t.replace(/<(style|script)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ");
  else if (ext === "md") t = t.replace(/[#>*_`|-]+/g, " ");
  if (ext === "html" || ext === "htm" || ext === "md" || ext === "txt") t = t.replace(/\s+/g, " ");
  return t.trim().slice(0, 240);
}

export function fmtMs(ms: number) {
  if (ms < 100) return "<0.1s";
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
  const m = Math.floor(ms / 60_000);
  return `${m}m ${Math.round((ms % 60_000) / 1000)}s`;
}

function ago(ts: number) {
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return "刚刚";
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

/** 面板里的一行：标题 + 折叠箭头 + 右侧的简短数字。
 *  必须定义在组件外面：定义在里面的话，每次重绘都是一个“新组件”，整段 DOM 会被拆掉重建，转圈动画会一直从头开始 */
function Sec(props: {
  k: string;
  label: string;
  meta?: string;
  open: Record<string, boolean>;
  onToggle(k: string): void;
  children: React.ReactNode;
}) {
  const on = !!props.open[props.k];
  return (
    <section className={`psec ${on ? "open" : ""}`}>
      <div className="psec-head">
        <button className="psec-btn" onClick={() => props.onToggle(props.k)} aria-expanded={on}>
          <span>{props.label}</span>
          <IChevron className="psec-chev" width={13} height={13} />
          {props.meta && <span className="psec-meta">{props.meta}</span>}
        </button>
      </div>
      {on && <div className="psec-body">{props.children}</div>}
    </section>
  );
}

/** 按本轮成功的工具结果汇总工作区文件。默认收起为单行紧凑条，点击展开各文件明细。 */
export function TurnFileChanges({ steps, artifacts, allMessages, defaultOpen = false, excludePaths, onOpenView, emptyMessage }: {
  steps: StoredMessage[];
  artifacts: Artifact[];
  /** 全会话消息，用于在多轮对话中回溯上一轮的完整基线内容。 */
  allMessages?: StoredMessage[];
  defaultOpen?: boolean;
  excludePaths?: ReadonlySet<string>;
  onOpenView(view: View): void;
  emptyMessage?: string;
}) {
  const [open, setOpen] = useState(Boolean(defaultOpen));
  const listId = useId();
  const files = useMemo(() => {
    const referenced = new Set<string>();
    for (const step of steps) {
      if (step.role !== "tool" || toolStatus(step) !== "ok") continue;
      if (step.artifactId) referenced.add(step.artifactId);
      for (const aid of step.artifactIds ?? []) referenced.add(aid);
    }
    const linked = new Map<string, Artifact>();
    const artifactByPath = new Map<string, Artifact>();
    for (const artifact of artifacts) {
      if (!artifact.file || artifact.workspaceApp) continue;
      const normPath = normalizeOutputPath(artifact.file) ?? artifact.file;
      artifactByPath.set(normPath, artifact);
      if (referenced.has(artifact.id)) linked.set(normPath, artifact);
    }
    return collectChangedPaths(steps, artifacts)
      .filter((path) => !excludePaths?.has(path))
      .map((path) => {
        const normPath = normalizeOutputPath(path) ?? path;
        const artifact = linked.get(normPath);
        const statArtifact = artifact ?? artifactByPath.get(normPath);
        const view: View = artifact ? { type: "artifact", id: artifact.id } : { type: "file", path };
        const stats = computeFileChangeStats(steps, path, statArtifact, allMessages);
        return { path, view, stats };
      });
  }, [artifacts, steps, allMessages, excludePaths]);
  if (!files.length) return emptyMessage ? <div className="panel-empty">{emptyMessage}</div> : null;

  const heading = `${files.length} ${files.length === 1 ? "file" : "files"} changed`;
  const hasAnyStats = files.some((file) => file.stats !== null);
  const completeCounts = files.every((file) => file.stats !== null);
  const total = files.reduce((sum, { stats }) => ({ add: sum.add + (stats?.add ?? 0), del: sum.del + (stats?.del ?? 0) }), { add: 0, del: 0 });
  const review = files.find((file) => file.stats) ?? files[0];
  return (
    <section className={`turn-files ${open ? "open" : ""}`} aria-label={heading}>
      <div className="turn-files-heading">
        <button
          type="button"
          className="turn-files-toggle-bar"
          aria-controls={listId}
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <span className="turn-files-title">{heading}</span>
          {hasAnyStats && <ChangeCount {...total} partial={!completeCounts} />}
          <IChevron width={13} height={13} className="turn-files-chev" aria-hidden="true" />
        </button>
        <button type="button" className="turn-files-review" onClick={() => onOpenView({ ...review.view, source: true })}>
          <IDiffDoc width={13} height={13} aria-hidden="true" />
          <span>Review</span>
        </button>
      </div>
      {open && (
        <ul id={listId} className="turn-files-list">
          {files.map(({ path, stats, view }) => {
            const slash = path.lastIndexOf("/");
            const dir = slash >= 0 ? path.slice(0, slash + 1) : "";
            const name = slash >= 0 ? path.slice(slash + 1) : path;
            return (
              <li key={path}>
                <button type="button" className="turn-files-entry" title={path} onClick={() => onOpenView({ ...view, source: true })}>
                  <FileExtBadge path={path} className="turn-files-ico" />
                  <span className="ellipsis turn-files-path">
                    {dir && <span className="turn-files-dir">{dir}</span>}
                    <span className="turn-files-name">{name}</span>
                  </span>
                  {stats ? <ChangeCount {...stats} /> : <span className="turn-files-unmeasured" aria-label="行数未记录">—</span>}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function ChangeCount({ add, del, partial }: { add: number; del: number; partial?: boolean }) {
  return <span
    className="turn-files-count"
    aria-label={partial ? `已统计新增 ${add} 行，删除 ${del} 行（部分文件行数未记录）` : `新增 ${add} 行，删除 ${del} 行`}
    title={partial ? "部分文件行数未记录" : undefined}
  >
    <span className="oc-add">+{add}</span><span className="oc-del">-{del}</span>
  </span>;
}

/** 鼠标停在右上角文件按钮上时弹出的文件列表（只看文件，点一下直接打开） */
export function FilesPeek({ outputs, onOpen }: { outputs: OutputItem[]; onOpen(v: View): void }) {
  return (
    <div className="peek" data-panel>
      <div className="pop-group">文件</div>
      {outputs.length === 0 && <div className="panel-empty">还没有生成文件，点击查看任务进度。</div>}
      {outputs.map((o) => (
        <button key={o.key} className="pop-item" onClick={() => onOpen(o.view)} title={o.name}>
          <span className="out-ico">{ICON[o.icon]}</span>
          <span className="ellipsis">{o.name}</span>
          <span className="pop-dim">{o.ext.toUpperCase()}</span>
        </button>
      ))}
    </div>
  );
}

/** 最近一次任务（最后一条用户消息之后）的每一步：工具调用 + 状态；还在运行且在等模型时，末尾补一个“思考中” */
export function lastTaskSteps(messages: StoredMessage[], running: Record<string, number>, streaming: boolean) {
  let from = 0;
  for (let i = messages.length - 1; i >= 0; i--)
    if (messages[i].role === "user" && !messages[i].feedback) { // 自动检查的反馈不算新任务
      from = i + 1;
      break;
    }
  const turn = messages.slice(from);
  const results = new Map<string, StoredMessage>();
  for (const m of turn) if (m.role === "tool" && m.toolCallId) results.set(m.toolCallId, m);

  const steps: { id: string; state: RowState; verb: string; target: string; ms?: number }[] = [];
  for (const m of turn) {
    if (m.role !== "assistant") continue;
    // 正在生成参数的调用（drafts）也算一步，这样“正在写代码”时链路上就有它
    const calls = m.toolCalls ?? m.drafts?.map((d, i) => ({ id: `${m.id}:${i}`, name: d.name, arguments: d.arguments })) ?? [];
    for (const c of calls) {
      if (!c.name) continue;
      const r = results.get(c.id);
      // 和过程面板用同一套状态：退出码 1 是失败，用户拒绝 / 取消 / 跳过是灰色，不算失败（M1-02）
      const state: RowState = r ? rowState(toolStatus(r)) : streaming || running[c.id] ? "run" : "err";
      steps.push({ id: c.id, state, ms: r?.durationMs, ...describeStep(c.name, c.arguments, state) });
    }
  }
  if (!steps.length) return steps;
  const last = turn[turn.length - 1];
  const waiting = streaming && !steps.some((s) => s.state === "run") && (last?.role === "tool" || last?.durationMs !== undefined);
  if (waiting) steps.push({ id: "thinking", state: "run", verb: "思考下一步", target: "" });
  return steps;
}
