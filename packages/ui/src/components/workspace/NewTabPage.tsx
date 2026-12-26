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
import type { SessionContextSummary } from "./session-context";
import "./NewTabPage.css";

interface SearchHit {
  id: string;
  label: string;
  sub: string;
  icon: "file" | "output" | "subagent" | "url";
  run(): void;
}

/**
 * 图三：浏览器式新建标签页启动器（New Tab Launcher Page）。
 * - 上方 Omnibox：统一检索文件/产出/子 Agent，或输入路径与 HTTP(S) URL 直接打开。
 * - 下方 Open 模块卡片：平铺全部可用模块，点击原地替换当前空白 New Tab。
 */
export function NewTabPage(props: {
  fileSessionId: string;
  context: SessionContextSummary;
  outputs: OutputItem[];
  threads: SubagentThread[];
  onOpenModule(kind: "agents" | "changes" | "terminal" | "files" | "outputs" | "sources" | "browser"): void;
  onOpenView(view: View, title?: string, turnId?: string): void;
  onOpenSubagent(task: { id: string; name: string }): void;
  onOpenBrowser(url: string): void;
}) {
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const [error, setError] = useState("");

  const trimmed = query.trim();
  const isUrl = /^[a-z][a-z\d+.-]*:/i.test(trimmed) || trimmed.startsWith("//");

  const hits = useMemo<SearchHit[]>(() => {
    if (!trimmed) return [];
    const kw = trimmed.toLowerCase();
    const list: SearchHit[] = [];

    if (isUrl) {
      list.push({
        id: "direct:url",
        label: `在 Browser 页签打开 ${trimmed}`,
        sub: "网页",
        icon: "url",
        run() {
          const parsed = URL.canParse(trimmed) ? new URL(trimmed) : null;
          if (!parsed || !["http:", "https:"].includes(parsed.protocol) || !/^https?:\/\//i.test(trimmed)) {
            setError("请输入以 http:// 或 https:// 开头的网址");
            return;
          }
          props.onOpenBrowser(parsed.href);
        },
      });
    } else if (props.fileSessionId) {
      list.push({
        id: "direct:path",
        label: `打开路径：${trimmed}`,
        sub: "工作区",
        icon: "file",
        run: () => props.onOpenView({ type: "file", path: trimmed }, trimmed.split("/").pop() || trimmed),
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

    for (const t of props.threads) {
      if (!t.name.toLowerCase().includes(kw)) continue;
      list.push({
        id: `sub:${t.id}`,
        label: t.name,
        sub: `子 Agent · ${t.awaitingApproval ? "待审批" : subagentStatusLabels[t.status]}`,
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

    return list.slice(0, 12);
  }, [trimmed, isUrl, props]);

  const { context, threads } = props;

  const tiles: {
    kind: "agents" | "changes" | "terminal" | "files" | "outputs" | "sources" | "browser";
    label: string;
    meta?: string;
    icon: React.ReactNode;
  }[] = [
    {
      kind: "agents",
      label: "Side chat",
      meta: threads.length > 0 ? `${threads.length}` : undefined,
      icon: <IThreads width={16} height={16} aria-hidden />,
    },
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
              aria-label="搜索文件或输入网址"
              placeholder="搜索文件、产出、子 Agent，或输入网址…"
              value={query}
              onChange={(e) => { setQuery(e.target.value); setCursor(0); setError(""); }}
              onKeyDown={(e) => {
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
