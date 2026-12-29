"use client";

import { useEffect, useState } from "react";
import { extOf, iconForExt } from "../../../../protocol/src/lib/outputs";
import { cx } from "../../utils/cx";
import { join, useFile } from "./FileDrawer";
import { IChevron } from "../shared/Icons";
import { KindIcon } from "../shared/KindIcon";
import { Button } from "../shadcn/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../shadcn/collapsible";

/** 目录展开时按需读取一层，仅展示当前会话工作区文件。 */
export function FileTree({ sessionId, activePath, refreshKey, onOpen }: {
  sessionId: string; activePath?: string; refreshKey: string; onOpen(path: string): void;
}) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());

  // 从变更卡或路径栏进入时只展开当前路径的祖先，手动收起后刷新不要强行展开。
  useEffect(() => {
    if (!activePath?.includes("/")) return;
    setExpanded((previous) => {
      const next = new Set(previous);
      for (let i = activePath.indexOf("/"); i >= 0; i = activePath.indexOf("/", i + 1)) {
        next.add(activePath.slice(0, i));
      }
      return next;
    });
  }, [activePath]);

  return (
    <div className="workspace-file-tree">
      {sessionId ? <FileTreeBranch sessionId={sessionId} path="."
        refreshKey={refreshKey} activePath={activePath}
        expanded={expanded} setExpanded={setExpanded} onOpen={onOpen} />
        : <div className="panel-empty">工作区暂无文件。</div>}
    </div>
  );
}

function FileTreeBranch({ path, ...props }: {
  path: string;
  sessionId: string;
  refreshKey: string;
  activePath?: string;
  expanded: ReadonlySet<string>;
  setExpanded(update: (previous: ReadonlySet<string>) => ReadonlySet<string>): void;
  onOpen(path: string): void;
}) {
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
        const active = props.activePath === childPath;
        return (
          <li key={childPath}>
            {entry.dir ? (
              <Collapsible open={props.expanded.has(childPath)} onOpenChange={(open) => props.setExpanded((previous) => {
                const next = new Set(previous);
                if (open) next.add(childPath);
                else next.delete(childPath);
                return next;
              })}>
                <CollapsibleTrigger render={<Button className={cx("workspace-tree-row", active && "active")} />} title={childPath}
                  aria-current={active || undefined}>
                  <IChevron className="workspace-tree-chevron" width={13} height={13} aria-hidden />
                  <KindIcon kind="folder" />
                  <span className="ellipsis">{entry.name}</span>
                </CollapsibleTrigger>
                <CollapsibleContent className="workspace-tree-children">
                  <FileTreeBranch {...props} path={childPath} />
                </CollapsibleContent>
              </Collapsible>
            ) : (
              <Button className={cx("workspace-tree-row workspace-tree-file", active && "active")} aria-current={active || undefined}
                title={childPath} onClick={() => props.onOpen(childPath)}>
                <KindIcon kind={iconForExt(extOf(entry.name))} />
                <span className="ellipsis">{entry.name}</span>
              </Button>
            )}
          </li>
        );
      })}
    </ul>
  );
}
