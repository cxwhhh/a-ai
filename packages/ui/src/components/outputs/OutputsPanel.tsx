"use client";

import { useMemo, useState } from "react";
import type { Artifact, StoredMessage } from "../../../../protocol/src/lib/shared";
import { normalizeOutputPath, type OutputItem, type View } from "../../../../protocol/src/lib/outputs";
import { computeFileChangeStats, fileChanges } from "../../lib/diff";
import { filesUrl } from "../../lib/client";
import { cx } from "../../utils/cx";
import { FileExtBadge, KindIcon } from "../shared/KindIcon";
import { ICards, ICode, IDownload, IListRows, ISearch, IX } from "../shared/Icons";
import { FileTree } from "./FileTree";
import { WebThumbnail } from "./WebThumbnail";
import "./OutputsPanel.css";

const isImageExt = (ext: string) => /^(png|jpe?g|gif|webp|bmp|avif)$/i.test(ext);
const isVisualOutput = (o: OutputItem, artifact?: Artifact) =>
  Boolean(artifact?.workspaceApp || o.ext === "html" || o.ext === "htm" || o.ext === "svg" || isImageExt(o.ext));

function relativeTime(ts: number) {
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return "刚刚";
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

/**
 * 产出物与文件视图（无内部二级头部，由外层单层 48px 顶栏统一驱动 mode）：
 * - deliverables：存在视觉产出（网页/SVG/图片/应用）时默认卡片预览网格；支持一键切换卡片/列表、按名筛选与下载。
 * - files：直接渲染工作区 FileTree。
 */
export function OutputsPanel(props: {
  mode: "deliverables" | "files";
  sessionId: string;
  messages: StoredMessage[];
  artifacts: Artifact[];
  outputs: OutputItem[];
  activeView?: View | null;
  refreshKey: string;
  onModeChange?(mode: "deliverables" | "files"): void;
  onOpenView(view: View, title?: string, turnId?: string): void;
  onLocateTurn?(turnId: string): void;
}) {
  const { mode, outputs, artifacts, messages, activeView } = props;
  const [viewOverride, setViewOverride] = useState<"cards" | "list" | null>(null);
  const [query, setQuery] = useState("");

  const artifactMap = useMemo(() => new Map(artifacts.map((a) => [a.id, a])), [artifacts]);

  const stats = useMemo(() => {
    const m = new Map<string, { add: number; del: number; hasStats: boolean; content: string; path?: string }>();
    for (const o of outputs) {
      if (o.view.type === "artifact") {
        const artifact = artifactMap.get(o.view.id);
        const targetPath = artifact?.file ? normalizeOutputPath(artifact.file) ?? artifact.file : undefined;
        const net = targetPath ? computeFileChangeStats(messages, targetPath, artifact, messages) : null;
        m.set(o.key, {
          add: net?.add ?? 0,
          del: net?.del ?? 0,
          hasStats: net !== null,
          content: artifact?.content ?? "",
          path: targetPath,
        });
        continue;
      }
      const ch = fileChanges(messages, o.view.path);
      const net = computeFileChangeStats(messages, o.view.path, undefined, messages);
      m.set(o.key, {
        add: net?.add ?? 0,
        del: net?.del ?? 0,
        hasStats: net !== null,
        content: ch.length ? ch[ch.length - 1].after : "",
        path: o.view.path,
      });
    }
    return m;
  }, [outputs, messages, artifactMap]);

  const kw = query.trim().toLowerCase();
  const filtered = useMemo(() => (
    kw ? outputs.filter((o) => o.name.toLowerCase().includes(kw) || o.ext.toLowerCase().includes(kw)) : outputs
  ), [outputs, kw]);

  const hasVisual = useMemo(() => filtered.some((o) => {
    const artifact = o.view.type === "artifact" ? artifactMap.get(o.view.id) : undefined;
    return isVisualOutput(o, artifact);
  }), [filtered, artifactMap]);

  const showCards = viewOverride ? viewOverride === "cards" : hasVisual;

  const visualItems = useMemo(() => (showCards ? filtered.filter((o) => {
    const artifact = o.view.type === "artifact" ? artifactMap.get(o.view.id) : undefined;
    return isVisualOutput(o, artifact);
  }) : []), [filtered, artifactMap, showCards]);

  const listItems = useMemo(() => (showCards ? filtered.filter((o) => {
    const artifact = o.view.type === "artifact" ? artifactMap.get(o.view.id) : undefined;
    return !isVisualOutput(o, artifact);
  }) : filtered), [filtered, artifactMap, showCards]);

  const isActive = (v: View) => !!activeView && activeView.type === v.type
    && (v.type === "artifact" ? activeView.type === "artifact" && activeView.id === v.id : activeView.type === "file" && activeView.path === v.path);

  const downloadItem = (o: OutputItem, content: string) => {
    if (!content) return;
    const base = o.view.type === "file" ? o.view.path.split("/").pop() || o.name : `${o.name.replace(/[\\/:*?"<>|]+/g, "_").slice(0, 60) || "artifact"}.${o.ext || "txt"}`;
    const url = URL.createObjectURL(new Blob([content], { type: "text/plain;charset=utf-8" }));
    Object.assign(document.createElement("a"), { href: url, download: base }).click();
    URL.revokeObjectURL(url);
  };

  if (mode === "files") {
    return (
      <section className="outputs-panel" aria-label="工作区文件">
        <div className="outputs-panel-body outputs-files-body">
          <FileTree key={props.sessionId} sessionId={props.sessionId}
            activePath={activeView?.type === "file" ? activeView.path : undefined}
            refreshKey={props.refreshKey}
            onOpen={(path) => props.onOpenView({ type: "file", path }, path.split("/").pop() || path)} />
        </div>
      </section>
    );
  }

  return (
    <section className="outputs-panel" aria-label="产出物">
      <div className="outputs-panel-body">
        {outputs.length > 0 && (
          <div className="outputs-inline-bar">
            <span className="outputs-count-pill">{outputs.length} 个产出</span>
            {outputs.length > 3 ? (
              <div className="outputs-filter">
                <ISearch width={13} height={13} aria-hidden />
                <input type="text" placeholder="筛选产出…" value={query} aria-label="筛选产出物"
                  onChange={(e) => setQuery(e.target.value)} />
                {query && (
                  <button type="button" className="icon-btn" aria-label="清空筛选" onClick={() => setQuery("")}>
                    <IX width={12} height={12} />
                  </button>
                )}
              </div>
            ) : <div className="spacer" />}
            {hasVisual && (
              <div className="outputs-mode-seg" role="group" aria-label="产出物视图切换">
                <button type="button" className={cx("outputs-mode-btn", showCards && "on")}
                  aria-pressed={showCards} title="卡片预览" aria-label="卡片预览"
                  onClick={() => setViewOverride("cards")}>
                  <ICards width={13} height={13} />
                </button>
                <button type="button" className={cx("outputs-mode-btn", !showCards && "on")}
                  aria-pressed={!showCards} title="列表视图" aria-label="列表视图"
                  onClick={() => setViewOverride("list")}>
                  <IListRows width={13} height={13} />
                </button>
              </div>
            )}
          </div>
        )}

        {outputs.length === 0 ? (
          <div className="outputs-empty">
            <p>生成的网页、文档与文件会出现在这里</p>
            {props.onModeChange && (
              <button type="button" className="outputs-empty-link" onClick={() => props.onModeChange?.("files")}>浏览工作区文件</button>
            )}
          </div>
        ) : filtered.length === 0 ? (
          <div className="outputs-empty"><p>没有匹配“{query}”的产出物</p></div>
        ) : (
          <>
            {visualItems.length > 0 && (
              <div className="outputs-visual-grid">
                {visualItems.map((o) => {
                  const artifact = o.view.type === "artifact" ? artifactMap.get(o.view.id) : undefined;
                  const st = stats.get(o.key);
                  const slash = o.name.lastIndexOf("/");
                  const base = o.view.type === "file" && slash >= 0 ? o.name.slice(slash + 1) : o.name;
                  const sourceLabel = artifact?.workspaceApp ? "云端应用" : o.view.type === "artifact" ? "成品" : "工作区";
                  const rawHtml = st?.content && /^(html|htm)$/.test(o.ext) ? st.content : undefined;
                  const rawSvg = st?.content && o.ext === "svg" && /<svg[\s>]/i.test(st.content) ? st.content : undefined;
                  const imgSrc = o.view.type === "file" && isImageExt(o.ext) && props.sessionId
                    ? filesUrl(props.sessionId, { path: o.view.path, raw: "1" })
                    : undefined;
                  const hasLineStats = Boolean(st?.hasStats && (st.add > 0 || st.del > 0));
                  const badgePath = st?.path ?? (o.ext ? `file.${o.ext}` : "");
                  return (
                    <article key={o.key} className={cx("outputs-vcard", isActive(o.view) && "active")}>
                      <button type="button" className="outputs-vcard-main" title={o.name}
                        onClick={() => props.onOpenView(o.view, base, o.turnId)}>
                        <span className="outputs-vcard-pv">
                          {artifact?.workspaceApp ? (
                            <WebThumbnail appId={artifact.workspaceApp.id} revision={artifact.workspaceApp.revision} />
                          ) : rawHtml ? (
                            <WebThumbnail html={rawHtml} />
                          ) : rawSvg ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(rawSvg)}`} alt="" />
                          ) : imgSrc ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img src={imgSrc} alt={base} />
                          ) : (
                            <span className="outputs-vcard-ico"><KindIcon kind={o.icon} /></span>
                          )}
                        </span>
                        <span className="outputs-vcard-foot">
                          <span className="outputs-vcard-title-row">
                            {badgePath && !artifact?.workspaceApp ? <FileExtBadge path={badgePath} /> : <KindIcon kind={o.icon} size={14} />}
                            <span className="outputs-vcard-name ellipsis">{base}</span>
                          </span>
                          <span className="outputs-vcard-meta">
                            <span>{sourceLabel}</span>
                            {o.ts > 0 && <span>· {relativeTime(o.ts)}</span>}
                            {hasLineStats && st && (
                              <span className="outputs-row-diff">
                                <span className="oc-add">+{st.add}</span>
                                <span className="oc-del">-{st.del}</span>
                              </span>
                            )}
                          </span>
                        </span>
                      </button>
                      <div className="outputs-vcard-actions">
                        {!artifact?.workspaceApp && (
                          <button type="button" className="icon-btn" title="查看源码/改动" aria-label={`查看 ${base} 的源码或改动`}
                            onClick={() => props.onOpenView({ ...o.view, source: true }, base, o.turnId)}>
                            <ICode width={12} height={12} />
                          </button>
                        )}
                        {st?.content && !artifact?.workspaceApp && (
                          <button type="button" className="icon-btn" title="下载" aria-label={`下载 ${base}`}
                            onClick={() => downloadItem(o, st.content)}>
                            <IDownload width={12} height={12} />
                          </button>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}

            {listItems.length > 0 && (
              <ul className="outputs-list" role="list">
                {listItems.map((o) => {
                  const artifact = o.view.type === "artifact" ? artifactMap.get(o.view.id) : undefined;
                  const st = stats.get(o.key);
                  const slash = o.name.lastIndexOf("/");
                  const base = o.view.type === "file" && slash >= 0 ? o.name.slice(slash + 1) : o.name;
                  const dir = o.view.type === "file" && slash >= 0 ? o.name.slice(0, slash) : (st?.path && st.path.includes("/") ? st.path.slice(0, st.path.lastIndexOf("/")) : "");
                  const sourceLabel = artifact?.workspaceApp ? "云端应用" : o.view.type === "artifact" ? "成品" : "工作区";
                  const hasLineStats = Boolean(st?.hasStats && (st.add > 0 || st.del > 0));
                  const tag = artifact?.workspaceApp ? "云端" : (o.ext.toUpperCase() || "FILE");
                  const badgePath = st?.path ?? (o.ext ? `file.${o.ext}` : "");
                  return (
                    <li key={o.key} className={cx("outputs-row", isActive(o.view) && "active")}>
                      <button type="button" className="outputs-row-main" title={st?.path ?? o.name}
                        onClick={() => props.onOpenView(o.view, base, o.turnId)}>
                        {badgePath && !artifact?.workspaceApp ? <FileExtBadge path={badgePath} /> : <KindIcon kind={o.icon} />}
                        <span className="outputs-row-copy">
                          <span className="outputs-row-name ellipsis">{base}</span>
                          <span className="outputs-row-sub ellipsis">
                            <span>{sourceLabel}</span>
                            {dir && <span className="mono">· {dir}</span>}
                            {o.ts > 0 && <span>· {relativeTime(o.ts)}</span>}
                          </span>
                        </span>
                        <span className="outputs-row-tail">
                          {hasLineStats && st ? (
                            <span className="outputs-row-diff" aria-label={`新增 ${st.add} 行，删除 ${st.del} 行`}>
                              <span className="oc-add">+{st.add}</span>
                              <span className="oc-del">-{st.del}</span>
                            </span>
                          ) : (
                            <span className="outputs-row-ext">{tag}</span>
                          )}
                        </span>
                      </button>
                      <div className="outputs-row-actions">
                        {!artifact?.workspaceApp && (
                          <button type="button" className="icon-btn" title="查看改动" aria-label={`查看 ${base} 的改动`}
                            onClick={() => props.onOpenView({ ...o.view, source: true }, base, o.turnId)}>
                            <ICode width={13} height={13} />
                          </button>
                        )}
                        {st?.content && !artifact?.workspaceApp && (
                          <button type="button" className="icon-btn" title="下载" aria-label={`下载 ${base}`}
                            onClick={() => downloadItem(o, st.content)}>
                            <IDownload width={13} height={13} />
                          </button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        )}
      </div>
    </section>
  );
}
