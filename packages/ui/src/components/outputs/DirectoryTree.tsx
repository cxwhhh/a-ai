"use client";

import { useEffect, useRef } from "react";
import { FileTree as PierreTree, useFileTree } from "@pierre/trees/react";
import { normalizeOutputPath } from "../../../../protocol/src/lib/outputs";
import { filesUrl } from "../../lib/client";
import { join, type FileRes } from "./FileDrawer";

type Directory = Extract<FileRes, { type: "dir" }>;

/** Pierre 用末尾斜杠区分空目录与文件，服务端路径则不包含末尾斜杠。 */
function listing(dir: Directory) {
  const paths = dir.items.map((entry) => join(dir.path, entry.name) + (entry.dir ? "/" : ""));
  return { paths, unloadedDirectories: paths.filter((path) => path.endsWith("/")) };
}

export default function DirectoryTree({ sessionId, activePath, res, onOpen }: {
  sessionId: string; activePath?: string; res: Directory; onOpen(path: string): void;
}) {
  const active = activePath && (normalizeOutputPath(activePath) ?? activePath);
  // useFileTree 只在初始化读取选项，事件回调必须始终使用当前页签的路径和打开动作。
  const current = useRef({ active, onOpen });
  current.current = { active, onOpen };
  const { model } = useFileTree({
    paths: [], initialExpansion: "closed", itemHeight: 28, flattenEmptyDirectories: true,
    icons: { set: "standard", colored: true },
    labels: { folderLoading: "读取中…", folderLoadError: "读取失败，请重试" },
    onSelectionChange(paths) {
      const path = paths.at(-1);
      if (path && !path.endsWith("/") && path !== current.current.active) current.current.onOpen(path);
    },
  });

  useEffect(() => {
    const connection = model.loadOnExpand(async (directory, { signal }) => {
      const response = await fetch(filesUrl(sessionId, { path: directory.slice(0, -1) }), { signal, cache: "no-store" });
      const data: FileRes = await response.json();
      if ("error" in data || data.type !== "dir") throw new Error("无法读取目录");
      return listing(data);
    });
    return () => connection.dispose();
  }, [model, sessionId]);

  useEffect(() => {
    const root = listing(res);
    const expanded = model.getExpandedPaths();
    model.resetPaths(root.paths, { unloadedDirectories: root.unloadedDirectories });
    model.setExpandedPaths(expanded);
  }, [model, res]);

  const lastActive = useRef<string | undefined>(undefined);
  useEffect(() => {
    const changed = lastActive.current !== active;
    lastActive.current = active;
    if (!active || active === ".") return;
    // 刷新时沿用已展开集合，只有切换路径才自动展开祖先，避免覆盖手动折叠。
    if (changed) {
      const parts = active.split("/").slice(0, -1);
      const parents = parts.map((_, i) => parts.slice(0, i + 1).join("/") + "/");
      model.setExpandedPaths([...model.getExpandedPaths(), ...parents]);
    }
    // 深层文件要等父目录异步返回才存在。定位成功后立即停止订阅，允许用户收起目录。
    let unsubscribe: (() => void) | undefined;
    const reveal = () => {
      const path = model.getItem(active)?.getPath();
      if (!path) return;
      unsubscribe?.();
      model.restoreSelection([path], path);
      model.scrollToPath(path, { focus: false, offset: "nearest" });
    };
    unsubscribe = model.subscribe(reveal);
    reveal();
    return unsubscribe;
  }, [active, model, res]);

  return <PierreTree model={model} className="workspace-tree-host" />;
}
