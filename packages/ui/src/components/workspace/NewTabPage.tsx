"use client";

import { useMemo, useState } from "react";
import type { OutputItem, View } from "../../../../protocol/src/lib/outputs";
import type { SubagentThread } from "../../../../subagent/subagent-recovery/src/ownership-claim";
import { cx } from "../../utils/cx";
import { KindIcon } from "../shared/KindIcon";
import {
  IArrowUp,
  IDocOutline,
  IFile,
  IFileEdit,
  IFolder,
  IGlobe,
  ISearch,
  ITerminal,
  IThreads,
} from "../shared/Icons";
import { subagentStatusLabels } from "../subagent/SubagentTasks";
import { parseBrowserInput } from "./browser-search";
import type { SessionContextSummary } from "./session-context";
import "./NewTabPage.css";

interface SearchHit {
  id: string;
  label: string;
  sub: string;
  icon: "file" | "output" | "subagent" | "url" | "search";
  run(): void;
}

/**
 * 图三：浏览器式新建标签页启动器（New Tab Launcher Page）。
 * - 关键词在右栏加载真实搜索页，也支持打开网址与检索文件、产出和子 Agent。
 * - 下方 Open 模块卡片：平铺全部可用模块，点击原地替换当前空白 New Tab。
 */
export function NewTabPage(props: {
  fileSessionId: string;
  context: SessionContextSummary;
  outputs: OutputItem[];
  threads: SubagentThread[];
  /** 仅项目内对话展示独立线程入口；常规对话隐藏线程卡片与检索项。 */
  threadsEnabled?: boolean;
  onOpenModule(kind: "agents" | "changes" | "terminal" | "files" | "outputs" | "sources" | "browser"): void;
  onOpenView(view: View, title?: string, turnId?: string): void;
  onOpenSubagent(task: { id: string; name: string }): void;
  onOpenBrowser(url: string): void;
  onSearchWeb(query: string): void;
}) {
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const [error, setError] = useState("");

  const trimmed = query.trim();

  const hits = useMemo<SearchHit[]>(() => {
    if (!trimmed) return [];
    const kw = trimmed.toLowerCase();
    const parsed = parseBrowserInput(trimmed, { allowBareDomain: true });
    const list: SearchHit[] = [];

    if (parsed.kind === "url") {
      list.push({
        id: "direct:url",
        label: `打开网址：${parsed.url}`,
        sub: "网页",
        icon: "url",
        run: () => props.onOpenBrowser(parsed.url),
      });
      list.push({
        id: "direct:web-search",
        label: `搜索「${trimmed}」`,
        sub: "互联网搜索",
        icon: "search",
        run: () => props.onSearchWeb(trimmed),
      });
    } else if (parsed.kind === "invalid-url") {
      list.push({
        id: "direct:url",
        label: `打开网址：${trimmed}`,
        sub: "网页",
        icon: "url",
        run: () => setError(parsed.error),
      });
    } else if (parsed.kind === "search") {
      // 默认首项保持为互联网搜索，确保直接回车或点击箭头按钮即发起搜索。
      list.push({
        id: "direct:web-search",
        label: `搜索「${trimmed}」`,
        sub: "互联网搜索",
        icon: "search",
        run: () => props.onSearchWeb(trimmed),
      });
    }

    for (const o of props.outputs) {
      if (!o.name.toLowerCase().includes(kw) && !o.ext.toLowerCase().includes(kw)) continue;
      const base = o.view.type === "file" ? o.name.split("/").pop() || o.name : o.name;
      list.push({
        id: `out:${o.key}`,
        label: base,
        sub: `产出 · ${o.ext.toUpperCase() || "FILE"}`,
        icon: "output",
        run: () => props.onOpenView(o.view, base, o.turnId),
      });
    }

    if (props.threadsEnabled !== false) for (const t of props.threads) {
      if (!t.name.toLowerCase().includes(kw)) continue;
      list.push({
        id: `sub:${t.id}`,
        label: t.name,
        sub: `线程 · ${t.awaitingApproval ? "待审批" : subagentStatusLabels[t.status]}`,
        icon: "subagent",
        run: () => props.onOpenSubagent({ id: t.id, name: t.name }),
      });
    }

    for (const u of props.context.sources.used) {
      if (!u.detail.toLowerCase().includes(kw)) continue;
      list.push({
        id: `src:${u.key}`,
        label: u.detail,
        sub: `引用源 · ${u.label}`,
        icon: u.icon === "web" ? "url" : "file",
        run: () => {
          if (u.view) props.onOpenView(u.view, u.detail.split("/").pop() || u.detail);
          else if (u.href) props.onOpenBrowser(u.href);
        },
      });
    }

    if (parsed.kind === "search" && props.fileSessionId) {
      list.push({
        id: "direct:path",
        label: `打开路径：${trimmed}`,
        sub: "工作区",
        icon: "file",
        run: () => props.onOpenView({ type: "file", path: trimmed }, trimmed.split("/").pop() || trimmed),
      });
    }

    return list.slice(0, 12);
  }, [trimmed, props]);

  const { context, threads } = props;

  const tiles: {
    kind: "agents" | "changes" | "terminal" | "files" | "outputs" | "sources" | "browser";
    label: string;
    meta?: string;
    icon: React.ReactNode;
  }[] = [
    ...(props.threadsEnabled !== false ? [{
      kind: "agents" as const,
      label: "线程",
      meta: threads.length > 0 ? `${threads.length}` : undefined,
      icon: <IThreads width={16} height={16} aria-hidden />,
    }] : []),
    {
      kind: "changes",
      label: "Changes",
      meta: context.changes.files.length > 0 ? `+${context.changes.totalAdd} -${context.changes.totalDel}` : undefined,
      icon: <IFileEdit width={16} height={16} aria-hidden />,
    },
    {
      kind: "terminal",
      label: "Terminal",
      meta: context.terminals.length > 0 ? `${context.terminals.length}` : undefined,
      icon: <ITerminal width={16} height={16} aria-hidden />,
    },
    {
      kind: "outputs",
      label: "Outputs",
      meta: context.outputsCount > 0 ? `${context.outputsCount}` : undefined,
      icon: <IDocOutline width={16} height={16} aria-hidden />,
    },
    {
      kind: "files",
      label: "Files",
      icon: <IFolder width={16} height={16} aria-hidden />,
    },
    {
      kind: "sources",
      label: "Sources",
      meta: context.sources.total > 0 ? `${context.sources.total}` : undefined,
      icon: <IFile width={16} height={16} aria-hidden />,
    },
    {
      kind: "browser",
      label: "Browser",
      icon: <IGlobe width={16} height={16} aria-hidden />,
    },
  ];

  return (
    <section className="nt-page" aria-label="新标签页">
      <div className="nt-inner">
        <div className="nt-omni-wrap">
          <div className="nt-omni">
            <ISearch width={16} height={16} aria-hidden />
            <input
              type="text"
              autoFocus
              aria-label="搜索网页、文件或输入网址"
              placeholder="搜索网页，或输入网址、查找文件与产出…"
              value={query}
              onChange={(e) => { setQuery(e.target.value); setCursor(0); setError(""); }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "ArrowDown" && hits.length) {
                  e.preventDefault();
                  setCursor((c) => (c + 1) % hits.length);
                } else if (e.key === "ArrowUp" && hits.length) {
                  e.preventDefault();
                  setCursor((c) => (c - 1 + hits.length) % hits.length);
                } else if (e.key === "Enter" && hits[cursor]) {
                  e.preventDefault();
                  hits[cursor].run();
                }
              }}
            />
            {trimmed && (
              <button type="button" className="icon-btn nt-go" aria-label="打开" disabled={!hits.length}
                onClick={() => hits[cursor]?.run()}>
                <IArrowUp width={14} height={14} />
              </button>
            )}
          </div>
          {error && <div className="nt-error" role="status">{error}</div>}
          {hits.length > 0 && (
            <ul className="nt-hits" role="listbox">
              {hits.map((hit, idx) => (
                <li key={hit.id} role="option" aria-selected={idx === cursor}>
                  <button type="button" className={cx("nt-hit", idx === cursor && "on")}
                    onMouseEnter={() => setCursor(idx)} onClick={hit.run}>
                    <span className="nt-hit-ico">
                      {hit.icon === "subagent" ? <IThreads width={14} height={14} />
                        : hit.icon === "search" ? <ISearch width={14} height={14} />
                        : hit.icon === "url" ? <IGlobe width={14} height={14} />
                        : hit.icon === "output" ? <IDocOutline width={14} height={14} />
                        : <KindIcon kind="file" />}
                    </span>
                    <span className="ellipsis">{hit.label}</span>
                    <span className="nt-hit-sub">{hit.sub}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="nt-section">
          <div className="nt-section-head">Open</div>
          <div className="nt-grid">
            {tiles.map((tile) => (
              <button key={tile.kind} type="button" className="nt-tile"
                onClick={() => props.onOpenModule(tile.kind)}>
                <span className="nt-tile-ico">{tile.icon}</span>
                <span className="nt-tile-foot">
                  <span className="nt-tile-label">{tile.label}</span>
                  {tile.meta && <span className="nt-tile-meta tnum">{tile.meta}</span>}
                </span>
              </button>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
