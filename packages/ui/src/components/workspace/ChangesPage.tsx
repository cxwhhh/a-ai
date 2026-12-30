"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { Artifact, StoredMessage } from "../../../../protocol/src/lib/shared";
import { normalizeOutputPath, type View } from "../../../../protocol/src/lib/outputs";
import { fileChanges, originalOf } from "../../lib/diff";
import { cx } from "../../utils/cx";
import { FileDiff } from "../chat/Code";
import { FileTree } from "../outputs/FileTree";
import { useFile } from "../outputs/FileDrawer";
import { ICheck, IChevron, IFileEdit, IListOutline, ISearch, IX } from "../shared/Icons";
import { FileExtBadge } from "../shared/KindIcon";
import {
  buildChangedFileTree,
  CHANGES_MODES,
  filterChangesByMode,
  type ChangedTreeNode,
  type ChangesMode,
} from "./changes-helpers";
import type { ChangedFileSummary } from "./session-context";
import "./ChangesPage.css";

/**
 * 纵向手风琴式代码变更审阅页（图一模式切换 + 图二按钮 + 图五双区侧栏）：
 * - 顶部工具栏固定在标签栏下方，支持切换模式（Agent Edits / Current Turn / New Files）、路径搜索、全部展开/收起，以及切换右侧文件树侧栏。
 * - 右侧侧栏包含可折叠的「Changed files」（嵌套目录树 + 增删数 + 状态圆点）与「All files」（完整工作区文件树）。
 */
export function ChangesPage(props: {
  sessionId: string;
  messages: StoredMessage[];
  artifacts?: Artifact[];
  files: ChangedFileSummary[];
  totalAdd: number;
  totalDel: number;
  initialPath?: string;
  refreshKey: string;
  onOpenView(view: View, title?: string): void;
}) {
  const [mode, setMode] = useState<ChangesMode>("agent");
  const [modeMenuOpen, setModeMenuOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [changedSecOpen, setChangedSecOpen] = useState(true);
  const [allSecOpen, setAllSecOpen] = useState(true);
  const [selectedPath, setSelectedPath] = useState<string | undefined>(props.initialPath);

  const modeRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Map<string, HTMLElement>>(new Map());

  useEffect(() => {
    if (!modeMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (modeRef.current && !modeRef.current.contains(event.target as Node)) setModeMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setModeMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [modeMenuOpen]);

  const modeResult = useMemo(
    () => filterChangesByMode(mode, props.files, props.messages, props.artifacts),
    [mode, props.files, props.messages, props.artifacts],
  );
  const kw = query.trim().toLowerCase();
  const files = useMemo(
    () => (kw ? modeResult.files.filter((f) => f.path.toLowerCase().includes(kw)) : modeResult.files),
    [modeResult.files, kw],
  );
  const totalAdd = kw ? files.reduce((sum, f) => sum + f.add, 0) : modeResult.totalAdd;
  const totalDel = kw ? files.reduce((sum, f) => sum + f.del, 0) : modeResult.totalDel;
  const changedTree = useMemo(() => buildChangedFileTree(files), [files]);

  const [expandedPaths, setExpandedPaths] = useState<ReadonlySet<string>>(() => {
    const initial = props.initialPath && props.files.some((f) => f.path === props.initialPath)
      ? props.initialPath
      : props.files[0]?.path;
    return initial ? new Set([initial]) : new Set();
  });

  const activeModeMeta = CHANGES_MODES.find((m) => m.id === mode) ?? CHANGES_MODES[0];
  const allExpanded = files.length > 0 && files.every((f) => expandedPaths.has(f.path));

  const toggleExpand = (path: string) => {
    setExpandedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const toggleAll = () => {
    if (allExpanded) setExpandedPaths(new Set());
    else setExpandedPaths(new Set(files.map((f) => f.path)));
  };

  const focusChangedFile = (path: string) => {
    setSelectedPath(path);
    setExpandedPaths((prev) => {
      const next = new Set(prev);
      next.add(path);
      return next;
    });
    requestAnimationFrame(() => {
      itemRefs.current.get(path)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
  };

  return (
    <section className="mod-page changes-page" aria-label="代码变更">
      <div className="changes-bar">
        <div className="changes-mode-wrap" ref={modeRef}>
          <button
            type="button"
            className={cx("changes-mode-btn", modeMenuOpen && "open")}
            aria-haspopup="menu"
            aria-expanded={modeMenuOpen}
            onClick={() => setModeMenuOpen((v) => !v)}
          >
            <span>{activeModeMeta.label}</span>
            <IChevron width={12} height={12} className="changes-mode-chev" aria-hidden />
          </button>
          {modeMenuOpen && (
            <div className="changes-mode-menu" role="menu" aria-label="选择变更范围">
              {CHANGES_MODES.map((opt) => {
                const active = opt.id === mode;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={active}
                    className={cx("changes-mode-item", active && "active")}
                    onClick={() => { setMode(opt.id); setModeMenuOpen(false); }}
                  >
                    <span className="changes-mode-copy">
                      <strong>{opt.label}</strong>
                      <small>{opt.description}</small>
                    </span>
                    {active && <ICheck width={14} height={14} className="changes-mode-check" aria-hidden />}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <span className="wb-diff-stat tnum changes-bar-stat">
          <b className="add">+{totalAdd.toLocaleString()}</b>
          <b className="del">-{totalDel.toLocaleString()}</b>
        </span>

        <div className="changes-bar-actions">
          {searchOpen ? (
            <div className="changes-search">
              <ISearch width={12} height={12} aria-hidden />
              <input
                type="text"
                value={query}
                placeholder="筛选路径…"
                aria-label="筛选变更路径"
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Escape") { setQuery(""); setSearchOpen(false); } }}
                autoFocus
              />
              <button
                type="button"
                className="icon-btn"
                aria-label="关闭筛选"
                onClick={() => { setQuery(""); setSearchOpen(false); }}
              >
                <IX width={11} height={11} />
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="icon-btn changes-bar-icon"
              title="筛选变更文件"
              aria-label="筛选变更文件"
              onClick={() => setSearchOpen(true)}
            >
              <ISearch width={14} height={14} />
            </button>
          )}
          {files.length > 0 && (
            <button type="button" className="changes-toggle-all" onClick={toggleAll}>
              {allExpanded ? "全部收起" : "全部展开"}
            </button>
          )}
          <button
            type="button"
            className={cx("icon-btn changes-bar-icon changes-sidebar-btn", sidebarOpen && "on")}
            aria-pressed={sidebarOpen}
            title={sidebarOpen ? "收起文件列表" : "展开文件列表"}
            aria-label={sidebarOpen ? "收起文件列表" : "展开文件列表"}
            onClick={() => setSidebarOpen((v) => !v)}
          >
            <IListOutline width={15} height={15} />
          </button>
        </div>
      </div>

      <div className="changes-body">
        <div className="changes-main">
          {!files.length ? (
            <div className="changes-empty">
              <IFileEdit width={20} height={20} aria-hidden />
              <p>
                {kw
                  ? `没有匹配“${query}”的变更文件`
                  : mode === "turn"
                    ? "最新一轮没有文件变更"
                    : mode === "created"
                      ? "当前对话没有新建文件"
                      : "当前对话还没有文件变更"}
              </p>
            </div>
          ) : (
            <div className="changes-accordion">
              {files.map((item) => {
                const name = item.path.split("/").pop() || item.path;
                const dir = item.path.includes("/") ? item.path.slice(0, item.path.lastIndexOf("/")) : "";
                const isExpanded = expandedPaths.has(item.path);
                return (
                  <article
                    key={item.path}
                    ref={(el) => {
                      if (el) itemRefs.current.set(item.path, el);
                      else itemRefs.current.delete(item.path);
                    }}
                    className={cx("changes-item", isExpanded && "open", selectedPath === item.path && "selected")}
                  >
                    <div className="changes-row">
                      <button
                        type="button"
                        className="changes-row-main"
                        title={`在新页签中打开 ${item.path}`}
                        onClick={() => props.onOpenView({ type: "file", path: item.path, source: true }, name)}
                      >
                        <FileExtBadge path={item.path} />
                        <span className="changes-file-name ellipsis">{name}</span>
                        {dir && <span className="changes-file-dir ellipsis">{dir}</span>}
                      </button>
                      <div className="changes-row-tail">
                        {item.isNew && <span className="changes-status-pill">新建</span>}
                        <span className="wb-diff-stat tnum">
                          <b className="add">+{item.add}</b>
                          <b className="del">-{item.del}</b>
                        </span>
                        <button
                          type="button"
                          className={cx("icon-btn changes-chev-btn", isExpanded && "open")}
                          aria-expanded={isExpanded}
                          aria-label={isExpanded ? `收起 ${name} 差异` : `展开 ${name} 差异`}
                          title={isExpanded ? "收起差异" : "展开差异"}
                          onClick={() => toggleExpand(item.path)}
                        >
                          <IChevron width={13} height={13} aria-hidden />
                        </button>
                      </div>
                    </div>

                    {isExpanded && (
                      <div className="changes-diff-body">
                        <ChangesFileDiff
                          sessionId={props.sessionId}
                          path={item.path}
                          messages={props.messages}
                          artifacts={props.artifacts}
                          refreshKey={props.refreshKey}
                        />
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </div>

        {sidebarOpen && (
          <aside className="changes-sidebar" aria-label="文件列表侧栏">
            <section className="changes-side-sec">
              <button
                type="button"
                className="changes-side-head"
                aria-expanded={changedSecOpen}
                onClick={() => setChangedSecOpen((v) => !v)}
              >
                <IChevron width={12} height={12} className={cx("changes-side-chev", changedSecOpen && "open")} aria-hidden />
                <span>Changed files</span>
                <span className="changes-side-count">{files.length}</span>
              </button>
              {changedSecOpen && (
                <div className="changes-side-body">
                  {changedTree.length === 0 ? (
                    <div className="changes-side-empty">暂无变更文件</div>
                  ) : (
                    <ChangedTreeList
                      nodes={changedTree}
                      selectedPath={selectedPath}
                      onSelect={focusChangedFile}
                      onOpen={(path) => props.onOpenView({ type: "file", path, source: true }, path.split("/").pop() || path)}
                    />
                  )}
                </div>
              )}
            </section>

            <section className="changes-side-sec changes-side-all">
              <button
                type="button"
                className="changes-side-head"
                aria-expanded={allSecOpen}
                onClick={() => setAllSecOpen((v) => !v)}
              >
                <IChevron width={12} height={12} className={cx("changes-side-chev", allSecOpen && "open")} aria-hidden />
                <span>All files</span>
              </button>
              {allSecOpen && (
                <div className="changes-side-body changes-side-tree">
                  <FileTree
                    sessionId={props.sessionId}
                    activePath={selectedPath}
                    refreshKey={props.refreshKey}
                    onOpen={(path) => {
                      setSelectedPath(path);
                      props.onOpenView({ type: "file", path }, path.split("/").pop() || path);
                    }}
                  />
                </div>
              )}
            </section>
          </aside>
        )}
      </div>
    </section>
  );
}

function ChangedTreeList({ nodes, selectedPath, onSelect, onOpen }: {
  nodes: ChangedTreeNode[];
  selectedPath?: string;
  onSelect(path: string): void;
  onOpen(path: string): void;
}) {
  const [closedDirs, setClosedDirs] = useState<ReadonlySet<string>>(() => new Set());
  const toggleDir = (path: string) => {
    setClosedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  return (
    <ul className="changes-tree-list" role="list">
      {nodes.map((node) => {
        if (node.kind === "dir") {
          const isOpen = !closedDirs.has(node.path);
          return (
            <li key={`dir:${node.path}`}>
              <button
                type="button"
                className="changes-tree-dir"
                aria-expanded={isOpen}
                title={node.path}
                onClick={() => toggleDir(node.path)}
              >
                <IChevron width={11} height={11} className={cx("changes-side-chev", isOpen && "open")} aria-hidden />
                <span className="ellipsis">{node.name}</span>
              </button>
              {isOpen && (
                <div className="changes-tree-children">
                  <ChangedTreeList nodes={node.children} selectedPath={selectedPath} onSelect={onSelect} onOpen={onOpen} />
                </div>
              )}
            </li>
          );
        }
        const active = selectedPath === node.path;
        return (
          <li key={`file:${node.path}`}>
            <button
              type="button"
              className={cx("changes-tree-file", active && "active")}
              title={`${node.path}（双击打开文件页签）`}
              onClick={() => onSelect(node.path)}
              onDoubleClick={() => onOpen(node.path)}
            >
              <FileExtBadge path={node.path} />
              <span className="changes-tree-name ellipsis">{node.name}</span>
              <span className="changes-tree-stat tnum">
                <b className="add">+{node.file.add}</b>
                {node.file.del > 0 && <b className="del">-{node.file.del}</b>}
              </span>
              <span className="changes-tree-dot" aria-hidden />
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** 仅在手风琴项展开时挂载并懒加载文件内容，避免大量变更文件同时请求接口。 */
function ChangesFileDiff({ sessionId, path, messages, artifacts, refreshKey }: {
  sessionId: string;
  path: string;
  messages: StoredMessage[];
  artifacts?: Artifact[];
  refreshKey: string;
}) {
  const normPath = normalizeOutputPath(path) ?? path;
  const matchedArtifact = useMemo(
    () => artifacts?.find((a) => !a.workspaceApp && a.file && (normalizeOutputPath(a.file) ?? a.file) === normPath),
    [artifacts, normPath],
  );
  const changes = useMemo(() => fileChanges(messages, path, matchedArtifact), [messages, path, matchedArtifact]);
  const { res } = useFile(sessionId, path, refreshKey, true);
  const file = res && "type" in res && res.type === "file" ? res : null;
  const artifactFallback = matchedArtifact?.content ?? "";
  const latestFallback = changes.length ? changes[changes.length - 1].after : artifactFallback;
  const after = file && !file.binary && !file.truncated ? file.content : latestFallback;
  const before = useMemo(() => {
    if (!changes.length) return "";
    if (file && !file.binary && !file.truncated) return originalOf(file.content, changes);
    return changes[0].before;
  }, [changes, file]);

  if (!changes.length && !after) {
    return <div className="changes-diff-empty">当前文件暂无可对比的文本差异</div>;
  }
  return <FileDiff before={before} after={after} lang={path} />;
}
