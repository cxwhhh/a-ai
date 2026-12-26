"use client";

import { useMemo, useState } from "react";
import type { Artifact, StoredMessage } from "../../../../protocol/src/lib/shared";
import type { View } from "../../../../protocol/src/lib/outputs";
import { fileChanges, originalOf } from "../../lib/diff";
import { cx } from "../../utils/cx";
import { FileDiff } from "../chat/Code";
import { useFile } from "../outputs/FileDrawer";
import { IChevron, IFileEdit } from "../shared/Icons";
import { FileExtBadge } from "../shared/KindIcon";
import type { ChangedFileSummary } from "./session-context";
import "./ChangesPage.css";

/**
 * 图一：纵向手风琴式代码变更审阅页（Changes Accordion）。
 * - 顶部汇总条展示作用域胶囊、总增删行与「全部展开 / 全部收起」。
 * - 每个变更文件支持行内折叠/展开 Diff（默认展开首项或指定文件）；点击文件名直接在右侧 Tab 栏新开独立文件页签。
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
  const { files, totalAdd, totalDel } = props;
  const [expandedPaths, setExpandedPaths] = useState<ReadonlySet<string>>(() => {
    const initial = props.initialPath && files.some((f) => f.path === props.initialPath)
      ? props.initialPath
      : files[0]?.path;
    return initial ? new Set([initial]) : new Set();
  });

  if (!files.length) {
    return (
      <section className="mod-page changes-empty" aria-label="代码变更">
        <IFileEdit width={20} height={20} aria-hidden />
        <p>当前对话还没有文件变更</p>
      </section>
    );
  }

  const allExpanded = files.every((f) => expandedPaths.has(f.path));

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

  return (
    <section className="mod-page changes-page" aria-label="代码变更">
      <div className="changes-bar">
        <span className="changes-summary">
          <span className="changes-scope-pill">本会话变更</span>
          <span className="wb-diff-stat tnum">
            <b className="add">+{totalAdd.toLocaleString()}</b>
            <b className="del">-{totalDel.toLocaleString()}</b>
          </span>
        </span>
        <button type="button" className="changes-toggle-all" onClick={toggleAll}>
          {allExpanded ? "全部收起" : "全部展开"}
        </button>
      </div>

      <div className="changes-accordion">
        {files.map((item) => {
          const name = item.path.split("/").pop() || item.path;
          const dir = item.path.includes("/") ? item.path.slice(0, item.path.lastIndexOf("/")) : "";
          const isExpanded = expandedPaths.has(item.path);
          return (
            <article key={item.path} className={cx("changes-item", isExpanded && "open")}>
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
    </section>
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
  const changes = useMemo(() => fileChanges(messages, path), [messages, path]);
  const { res } = useFile(sessionId, path, refreshKey, true);
  const file = res && "type" in res && res.type === "file" ? res : null;
  const artifactFallback = useMemo(
    () => artifacts?.find((a) => a.file === path)?.content ?? "",
    [artifacts, path],
  );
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
