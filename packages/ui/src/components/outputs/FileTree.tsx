"use client";

import { lazy, Suspense, useEffect, useState } from "react";
import { filesUrl } from "../../lib/client";
import { useFile } from "./FileDrawer";
import { ISearch, IX } from "../shared/Icons";
import { FileExtBadge } from "../shared/KindIcon";

const DirectoryTree = lazy(() => import("./DirectoryTree"));

export function FileTree({ sessionId, activePath, refreshKey, onOpen, searchable }: {
  sessionId: string; activePath?: string; refreshKey: string; onOpen(path: string): void; searchable?: boolean;
}) {
  const { res } = useFile(sessionId, ".", refreshKey, true);
  const [query, setQuery] = useState("");
  if (!sessionId) return <div className="panel-empty">工作区暂无文件。</div>;
  if (!res) return <div className="panel-empty" role="status">读取中…</div>;
  if ("error" in res) return <div className="panel-empty">{res.error === "文件不存在" ? "工作区暂无文件。" : res.error}</div>;
  if (res.type !== "dir" || !res.items.length) return <div className="panel-empty">工作区暂无文件。</div>;
  return (
    <div className="workspace-file-tree">
      {searchable && <div className="tree-search" onKeyDown={(event) => {
        if (event.key === "Escape") { event.stopPropagation(); setQuery(""); }
      }}>
        <ISearch width={14} height={14} />
        <input placeholder="搜索文件" aria-label="搜索文件" value={query} onChange={(e) => setQuery(e.target.value)} />
        {query && <button type="button" aria-label="清除搜索" onClick={() => setQuery("")}><IX width={13} height={13} /></button>}
      </div>}
      <div className="tree-viewport" hidden={!!query.trim()}>
        <Suspense fallback={<div className="panel-empty">加载目录…</div>}>
          <DirectoryTree key={sessionId} sessionId={sessionId} res={res} activePath={activePath} onOpen={onOpen} />
        </Suspense>
      </div>
      {query.trim() && <FileSearch key={query.trim()} sessionId={sessionId} query={query.trim()} refreshKey={refreshKey}
        onOpen={(path) => { setQuery(""); onOpen(path); }} />}
    </div>
  );
}

/** 搜索也覆盖尚未展开的目录。切换关键字时取消旧请求，避免迟到的结果替换当前列表。 */
function FileSearch({ sessionId, query, refreshKey, onOpen }: {
  sessionId: string; query: string; refreshKey: string; onOpen(path: string): void;
}) {
  const [paths, setPaths] = useState<string[]>();
  const [error, setError] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const response = await fetch(filesUrl(sessionId, { search: query }), { signal: controller.signal, cache: "no-store" });
        if (!response.ok) throw new Error();
        const data = await response.json();
        if (!controller.signal.aborted) { setPaths(data.paths); setError(false); }
      } catch {
        if (!controller.signal.aborted) setError(true);
      }
    }, 180);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [sessionId, query, refreshKey]);
  if (error || !paths?.length) return <div className="panel-empty">{error ? "搜索失败" : paths ? "未找到文件" : "搜索中…"}</div>;
  return <div className="tree-results">{paths.map((path) => (
    <button type="button" key={path} title={path} onClick={() => onOpen(path)}>
      <FileExtBadge path={path} /><span className="ellipsis">{path}</span>
    </button>
  ))}</div>;
}
