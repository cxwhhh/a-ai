"use client";

import { useEffect, useState } from "react";
import { normalizeOutputPath } from "../../../../protocol/src/lib/outputs";
import { cx } from "../../utils/cx";
import { join, useFile } from "./FileDrawer";
import { IChevron } from "../shared/Icons";
import { FileExtBadge, KindIcon } from "../shared/KindIcon";
import { Button } from "../shadcn/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../shadcn/collapsible";

const MAX_COMPACT_DEPTH = 8;

/** 目录展开时按需读取一层，仅展示当前会话工作区文件，并折叠单链子目录减少无效缩进。 */
export function FileTree({ sessionId, activePath, refreshKey, onOpen }: {
  sessionId: string; activePath?: string; refreshKey: string; onOpen(path: string): void;
}) {
  const normalizedActive = activePath ? normalizeOutputPath(activePath) ?? activePath : undefined;
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());

  // 从变更卡或路径栏进入时只展开当前路径的祖先，手动收起后刷新不要强行展开。
  useEffect(() => {
    if (!normalizedActive?.includes("/")) return;
    setExpanded((previous) => {
      const next = new Set(previous);
      for (let i = normalizedActive.indexOf("/"); i >= 0; i = normalizedActive.indexOf("/", i + 1)) {
        next.add(normalizedActive.slice(0, i));
      }
      return next;
    });
  }, [normalizedActive]);

  return (
    <div className="workspace-file-tree">
      {sessionId ? <FileTreeBranch sessionId={sessionId} path="."
        refreshKey={refreshKey} activePath={normalizedActive}
        expanded={expanded} setExpanded={setExpanded} onOpen={onOpen} />
        : <div className="panel-empty">工作区暂无文件。</div>}
    </div>
  );
}

interface TreeProps {
  sessionId: string;
  refreshKey: string;
  activePath?: string;
  expanded: ReadonlySet<string>;
  setExpanded(update: (previous: ReadonlySet<string>) => ReadonlySet<string>): void;
  onOpen(path: string): void;
}

function FileTreeBranch({ path, ...props }: TreeProps & { path: string }) {
  const { res } = useFile(props.sessionId, path, props.refreshKey, true, false);
  if (!res) return <div className="panel-empty" role="status">读取中…</div>;
  if ("error" in res) {
    const message = path === "." && res.error === "文件不存在" ? "工作区暂无文件。" : res.error;
    return <div className="panel-empty" role="status">{message}</div>;
  }
  if (res.type !== "dir") return <div className="panel-empty" role="status">此路径已不是目录。</div>;
  if (!res.items.length) return <div className="panel-empty">{path === "." ? "工作区暂无文件。" : "空目录"}</div>;

  return (
    <ul className="workspace-tree-list" role="list">
      {res.items.map((entry) => {
        const childPath = join(path, entry.name);
        if (entry.dir) {
          return <CompactFolderNode key={childPath} basePath={childPath} segments={[entry.name]} {...props} />;
        }
        const active = props.activePath === childPath;
        return (
          <li key={childPath}>
            <Button className={cx("workspace-tree-row workspace-tree-file", active && "active")} aria-current={active || undefined}
              title={childPath} onClick={() => props.onOpen(childPath)}>
              <FileExtBadge path={childPath} />
              <span className="workspace-tree-label">{entry.name}</span>
            </Button>
          </li>
        );
      })}
    </ul>
  );
}

/** 仅当目录已展开且只包含唯一子目录时继续向下折叠展示为 a/b/c，避免深层空阶梯挤压宽度。 */
function CompactFolderNode({ basePath, segments, depth = 1, ...props }: TreeProps & {
  basePath: string;
  segments: string[];
  depth?: number;
}) {
  const isOpen = props.expanded.has(basePath);
  const { res } = useFile(props.sessionId, isOpen ? basePath : "", props.refreshKey, true, false);
  const singleChildDir = isOpen && depth < MAX_COMPACT_DEPTH && res && "type" in res && res.type === "dir" &&
    res.items.length === 1 && res.items[0].dir
    ? res.items[0].name
    : null;

  useEffect(() => {
    if (!singleChildDir) return;
    const nextPath = join(basePath, singleChildDir);
    if (!props.expanded.has(nextPath)) {
      props.setExpanded((prev) => {
        if (prev.has(nextPath)) return prev;
        const next = new Set(prev);
        next.add(nextPath);
        return next;
      });
    }
  }, [basePath, singleChildDir, props.expanded, props.setExpanded]);

  if (singleChildDir) {
    return (
      <CompactFolderNode
        basePath={join(basePath, singleChildDir)}
        segments={[...segments, singleChildDir]}
        depth={depth + 1}
        {...props}
      />
    );
  }

  const active = props.activePath === basePath;
  const label = segments.join(" / ");
  const toggleFolder = (open: boolean) => props.setExpanded((previous) => {
    const next = new Set(previous);
    if (open) next.add(basePath);
    else {
      // 收起折叠链时一并移除所有被合并的祖先节点，确保下次不会停在半展开状态。
      const parts = basePath.split("/");
      for (let i = parts.length - segments.length + 1; i <= parts.length; i++) {
        next.delete(parts.slice(0, i).join("/"));
      }
    }
    return next;
  });

  return (
    <li>
      <Collapsible open={isOpen} onOpenChange={toggleFolder}>
        <CollapsibleTrigger render={<Button className={cx("workspace-tree-row", active && "active")} />} title={basePath}
          aria-current={active || undefined}>
          <IChevron className="workspace-tree-chevron" width={13} height={13} aria-hidden />
          <KindIcon kind="folder" />
          <span className="workspace-tree-label">{label}</span>
        </CollapsibleTrigger>
        <CollapsibleContent className="workspace-tree-children">
          <FileTreeBranch {...props} path={basePath} />
        </CollapsibleContent>
      </Collapsible>
    </li>
  );
}
