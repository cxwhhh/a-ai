import { toolStatus, type Artifact, type StoredMessage } from "../../../../protocol/src/lib/shared";
import { collectChangedPaths, normalizeOutputPath } from "../../../../protocol/src/lib/outputs";
import { computeFileChangeStats, fileChanges } from "../../lib/diff";
import type { ChangedFileSummary } from "./session-context";

export type ChangesMode = "agent" | "turn" | "created";

export interface ChangesModeOption {
  id: ChangesMode;
  label: string;
  description: string;
}

export const CHANGES_MODES: readonly ChangesModeOption[] = [
  { id: "agent", label: "Agent Edits", description: "Files modified by the agent in this conversation" },
  { id: "turn", label: "Current Turn", description: "Files modified in the latest turn" },
  { id: "created", label: "New Files", description: "Files created in this conversation" },
];

export type ChangedTreeNode =
  | { kind: "dir"; name: string; path: string; children: ChangedTreeNode[] }
  | { kind: "file"; name: string; path: string; file: ChangedFileSummary };

/**
 * 将扁平的变更文件列表构造成嵌套目录树，并对单链空目录（仅含唯一子目录）做路径段压缩，
 * 例如 `output/smy8d1iu0zxb639/天气页面.html` 只显示一层 `output/smy8d1iu0zxb639`。
 */
export function buildChangedFileTree(files: ChangedFileSummary[]): ChangedTreeNode[] {
  interface MutableDir {
    name: string;
    path: string;
    dirs: Map<string, MutableDir>;
    files: ChangedFileSummary[];
  }
  const root: MutableDir = { name: "", path: "", dirs: new Map(), files: [] };

  for (const file of files) {
    const clean = normalizeOutputPath(file.path) ?? file.path;
    const parts = clean.split("/").filter(Boolean);
    if (!parts.length) continue;
    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i];
      const nextPath = cur.path ? `${cur.path}/${seg}` : seg;
      let child = cur.dirs.get(seg);
      if (!child) {
        child = { name: seg, path: nextPath, dirs: new Map(), files: [] };
        cur.dirs.set(seg, child);
      }
      cur = child;
    }
    cur.files.push({ ...file, path: clean });
  }

  const finalize = (dir: MutableDir): ChangedTreeNode[] => {
    const dirNodes: ChangedTreeNode[] = [...dir.dirs.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((child) => {
        let cur = child;
        const segments = [child.name];
        while (cur.dirs.size === 1 && cur.files.length === 0) {
          const only = [...cur.dirs.values()][0];
          segments.push(only.name);
          cur = only;
        }
        return {
          kind: "dir" as const,
          name: segments.join("/"),
          path: cur.path,
          children: finalize(cur),
        };
      });

    const fileNodes: ChangedTreeNode[] = dir.files
      .map((file) => ({
        kind: "file" as const,
        name: file.path.split("/").pop() || file.path,
        path: file.path,
        file,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    return [...dirNodes, ...fileNodes];
  };

  return finalize(root);
}

/** 按顶部模式（会话全部编辑 / 最新一轮 / 仅新建文件）过滤并计算对应的净增删统计。 */
export function filterChangesByMode(
  mode: ChangesMode,
  allFiles: ChangedFileSummary[],
  messages: StoredMessage[],
  artifacts: Artifact[] = [],
): { files: ChangedFileSummary[]; totalAdd: number; totalDel: number } {
  let files: ChangedFileSummary[];
  if (mode === "agent") {
    files = allFiles;
  } else if (mode === "created") {
    files = allFiles.filter((f) => f.isNew);
  } else {
    let from = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === "user" && !messages[i].feedback) {
        from = i + 1;
        break;
      }
    }
    const turnSteps = messages.slice(from);
    const referenced = new Set<string>();
    for (const step of turnSteps) {
      if (step.role !== "tool" || toolStatus(step) !== "ok") continue;
      if (step.artifactId) referenced.add(step.artifactId);
      for (const aid of step.artifactIds ?? []) referenced.add(aid);
    }
    const linked = new Map<string, Artifact>();
    const artifactByPath = new Map<string, Artifact>();
    for (const artifact of artifacts) {
      if (!artifact.file || artifact.workspaceApp) continue;
      const normPath = normalizeOutputPath(artifact.file) ?? artifact.file;
      artifactByPath.set(normPath, artifact);
      if (referenced.has(artifact.id)) linked.set(normPath, artifact);
    }
    const paths = collectChangedPaths(turnSteps, artifacts);
    files = paths.map((path) => {
      const normalized = normalizeOutputPath(path) ?? path;
      const statArtifact = linked.get(normalized) ?? artifactByPath.get(normalized);
      const ch = fileChanges(turnSteps, normalized, statArtifact);
      const stats = computeFileChangeStats(turnSteps, normalized, statArtifact, messages);
      return {
        path: normalized,
        add: stats?.add ?? 0,
        del: stats?.del ?? 0,
        isNew: ch.length ? ch[0].isNew : true,
      };
    });
  }

  let totalAdd = 0;
  let totalDel = 0;
  for (const f of files) {
    totalAdd += f.add;
    totalDel += f.del;
  }
  return { files, totalAdd, totalDel };
}
