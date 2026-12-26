"use client";

import { useMemo, useState } from "react";
import type { Artifact, StoredMessage } from "../../../../protocol/src/lib/shared";
import type { OutputItem, View } from "../../../../protocol/src/lib/outputs";
import { countDiff, diffLines, fileChanges } from "../../lib/diff";
import { cx } from "../../utils/cx";
import { KindIcon } from "../shared/KindIcon";
import { ICards, IClock, ICode, IDownload, IListRows, ISearch, IX } from "../shared/Icons";
import { FileTree } from "./FileTree";
import { WebThumbnail } from "./WebThumbnail";
import "./OutputsPanel.css";

const isVisualOutput = (o: OutputItem, artifact?: Artifact) =>
  Boolean(artifact?.workspaceApp || o.ext === "html" || o.ext === "htm" || o.ext === "svg" || /^(png|jpe?g|gif|webp|avif)$/.test(o.ext));

/**
 * 极简产出物与文件视图（无内部二级头部，由外层单层 48px 顶栏统一驱动 mode）：
 * - deliverables：默认扁平无框列表；有视觉产出时可按需切换缩略图预览。
 * - files：直接渲染工作区 FileTree。
 */
export function OutputsPanel(props: {
  mode: "deliverables" | "files";
  sessionId: string;
  messages: StoredMessage[];
  artifacts: Artifact[];
  outputs: OutputItem[];
  activeView?: View | null;
  canImport: boolean;
  refreshKey: string;
  onModeChange?(mode: "deliverables" | "files"): void;
  onOpenView(view: View, title?: string, turnId?: string): void;
  onLocateTurn?(turnId: string): void;
}) {
  const { mode, outputs, artifacts, messages, activeView } = props;
  const [showThumbs, setShowThumbs] = useState(false);
  const [query, setQuery] = useState("");

  const artifactMap = useMemo(() => new Map(artifacts.map((a) => [a.id, a])), [artifacts]);

  const stats = useMemo(() => {
    const m = new Map<string, { add: number; del: number; isNew: boolean; content: string }>();
    for (const o of outputs) {
      if (o.view.type === "artifact") {
        const artifact = artifactMap.get(o.view.id);
        m.set(o.key, { add: 0, del: 0, isNew: true, content: artifact?.content ?? "" });
        continue;
      }
      const ch = fileChanges(messages, o.view.path);
      if (!ch.length) continue;
      let add = 0, del = 0;
      for (const c of ch) {
        const d = countDiff(diffLines(c.before, c.after));
        add += d.add;
        del += d.del;
      }
      m.set(o.key, { add, del, isNew: ch[0].isNew, content: ch[ch.length - 1].after });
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

  const visualItems = useMemo(() => (showThumbs ? filtered.filter((o) => {
    const artifact = o.view.type === "artifact" ? artifactMap.get(o.view.id) : undefined;
    return isVisualOutput(o, artifact);
  }) : []), [filtered, artifactMap, showThumbs]);

  const listItems = useMemo(() => (showThumbs ? filtered.filter((o) => {
    const artifact = o.view.type === "artifact" ? artifactMap.get(o.view.id) : undefined;
    return !isVisualOutput(o, artifact);
  }) : filtered), [filtered, artifactMap, showThumbs]);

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
            canImport={props.canImport} refreshKey={props.refreshKey}
            onOpen={(path) => props.onOpenView({ type: "file", path }, path.split("/").pop() || path)} />
        </div>
      </section>
    );
  }

  return (
    <section className="outputs-panel" aria-label="产出物">
      <div className="outputs-panel-body">
        {(outputs.length > 5 || hasVisual) && (
          <div className="outputs-inline-bar">
            {outputs.length > 5 ? (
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
              <button type="button" className={cx("icon-btn outputs-tool-btn", showThumbs && "on")}
                aria-pressed={showThumbs}
                title={showThumbs ? "切回列表" : "显示缩略图"}
                aria-label={showThumbs ? "切回列表" : "显示缩略图"}
                onClick={() => setShowThumbs((v) => !v)}>
                {showThumbs ? <IListRows width={14} height={14} /> : <ICards width={14} height={14} />}
              </button>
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
                  const rawHtml = st?.content && /^(html|htm)$/.test(o.ext) ? st.content : undefined;
                  const rawSvg = st?.content && o.ext === "svg" && /<svg[\s>]/i.test(st.content) ? st.content : undefined;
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
                          ) : (
                            <span className="outputs-vcard-ico"><KindIcon kind={o.icon} /></span>
                          )}
                        </span>
                        <span className="outputs-vcard-name ellipsis">{base}</span>
                      </button>
                      <div className="outputs-vcard-actions">
                        {o.turnId && props.onLocateTurn && (
                          <button type="button" className="icon-btn" title="定位到生成轮次" aria-label={`定位 ${base} 的生成轮次`}
                            onClick={() => props.onLocateTurn?.(o.turnId!)}>
                            <IClock width={12} height={12} />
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
                  const dir = o.view.type === "file" && slash >= 0 ? o.name.slice(0, slash) : "";
                  const hasLineStats = o.view.type === "file" && st && (st.add > 0 || st.del > 0);
                  const tag = artifact?.workspaceApp ? "云端" : (o.ext.toUpperCase() || "FILE");
                  return (
                    <li key={o.key} className={cx("outputs-row", isActive(o.view) && "active")}>
                      <button type="button" className="outputs-row-main" title={o.name}
                        onClick={() => props.onOpenView(o.view, base, o.turnId)}>
                        <KindIcon kind={o.icon} />
                        <span className="outputs-row-name ellipsis">{base}</span>
                        {dir && <span className="outputs-row-dir ellipsis mono">{dir}</span>}
                        <span className="outputs-row-tail">
                          {hasLineStats ? (
                            <span className="outputs-row-diff" aria-label={`新增 ${st.add} 行，删除 ${st.del} 行`}>
                              <span className="oc-add">+{st.add}</span>
                              <span className="oc-del">−{st.del}</span>
                            </span>
                          ) : (
                            <span className="outputs-row-ext">{tag}</span>
                          )}
                        </span>
                      </button>
                      <div className="outputs-row-actions">
                        {o.turnId && props.onLocateTurn && (
                          <button type="button" className="icon-btn" title="定位到生成轮次" aria-label={`定位 ${base} 的生成轮次`}
                            onClick={() => props.onLocateTurn?.(o.turnId!)}>
                            <IClock width={13} height={13} />
                          </button>
                        )}
                        {hasLineStats && (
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
