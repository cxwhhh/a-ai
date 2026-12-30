import { toolStatus, type Artifact, type StoredMessage } from "../../../protocol/src/lib/shared";
import { normalizeOutputPath } from "../../../protocol/src/lib/outputs";

/**
 * 按行对比两段文字，算出哪些行是新增（+）、删除（-）、不变（空格）。
 * 算法：最长公共子序列（LCS）。用一张表 dp[i][j] 记“a 的后 i 行和 b 的后 j 行最多有几行相同”，
 * 再从头走一遍：两行相同就是“不变”，否则看往哪边走公共部分更长，决定先删还是先加。
 * 复杂度 O(n×m)：几百行的代码毫无压力；超过 2000×2000 时直接当作“全删 + 全加”，避免卡住页面。
 */
export type DiffLine = { kind: "add" | "del" | "same"; text: string; oldNo?: number; newNo?: number };

export function diffLines(before: string, after: string): DiffLine[] {
  const a = before === "" ? [] : before.replace(/\n$/, "").split("\n");
  const b = after === "" ? [] : after.replace(/\n$/, "").split("\n");
  const n = a.length, m = b.length;
  if (n * m > 4_000_000) {
    return [...a.map((t, i) => ({ kind: "del" as const, text: t, oldNo: i + 1 })), ...b.map((t, j) => ({ kind: "add" as const, text: t, newNo: j + 1 }))];
  }
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out: DiffLine[] = [];
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) out.push({ kind: "same", text: a[i], oldNo: ++i, newNo: ++j });
    // 两边都能走时先删后加（和 git diff 一样：先显示旧的红色行，再显示新的绿色行）
    else if (i < n && (j >= m || dp[i + 1][j] >= dp[i][j + 1])) out.push({ kind: "del", text: a[i], oldNo: ++i });
    else out.push({ kind: "add", text: b[j], newNo: ++j });
  }
  return out;
}

export const countDiff = (d: DiffLine[]) => ({ add: d.filter((x) => x.kind === "add").length, del: d.filter((x) => x.kind === "del").length });

/** 按字面量替换首个匹配项，避免 String.prototype.replace 把 replacement 里的 $& / $$ 当作占位符解释。 */
function replaceOnce(source: string, search: string, replacement: string): string {
  if (!search) return source;
  const idx = source.indexOf(search);
  if (idx === -1) return source;
  return source.slice(0, idx) + replacement + source.slice(idx + search.length);
}

/**
 * 超过差异算法的精确比较范围时返回 null，不展示估算的增删数。
 * 两段文本完全相同时直接返回 0/0，避免无谓的 LCS 计算。
 */
export function recordedLineCounts(before: string, after: string): { add: number; del: number } | null {
  const a = before.replace(/\r\n/g, "\n");
  const b = after.replace(/\r\n/g, "\n");
  if (a === b) return { add: 0, del: 0 };
  const n = a === "" ? 0 : a.replace(/\n$/, "").split("\n").length;
  const m = b === "" ? 0 : b.replace(/\n$/, "").split("\n").length;
  if (n * m > 4_000_000) return null;
  return countDiff(diffLines(a, b));
}

export type DiffSegment =
  | { type: "lines"; start: number; end: number }
  | { type: "fold"; id: string; start: number; end: number };

export type FoldExpansion = { top: number; bottom: number; all?: boolean };

/**
 * 将平铺的 diff 行按 context（改动上下保留的未变行数）切分成可见段与可展开折叠段。
 * 每个折叠段记录原始区间 [start, end)，配合独立的 { top, bottom, all } 状态支持 +10 双向展开或全部展开。
 */
export function buildDiffSegments(lines: Pick<DiffLine, "kind">[], context?: number): DiffSegment[] {
  if (!lines.length) return [];
  if (context === undefined) return [{ type: "lines", start: 0, end: lines.length }];
  const near = lines.map(() => false);
  lines.forEach((line, i) => {
    if (line.kind === "same") return;
    for (let k = Math.max(0, i - context); k <= Math.min(lines.length - 1, i + context); k++) near[k] = true;
  });
  const segments: DiffSegment[] = [];
  let i = 0;
  while (i < lines.length) {
    const isFold = !near[i] && lines[i].kind === "same";
    const start = i;
    while (i < lines.length && (!near[i] && lines[i].kind === "same") === isFold) i++;
    if (isFold) segments.push({ type: "fold", id: `fold:${start}:${i}`, start, end: i });
    else segments.push({ type: "lines", start, end: i });
  }
  return segments;
}

/** 计算单个折叠段在当前展开状态下的顶部可见行数、底部可见行数与剩余折叠行数。 */
export function resolveFoldWindow(start: number, end: number, exp?: FoldExpansion) {
  const total = Math.max(0, end - start);
  if (exp?.all) return { top: total, bottom: 0, remaining: 0 };
  const top = Math.min(total, Math.max(0, exp?.top ?? 0));
  const bottom = Math.min(total - top, Math.max(0, exp?.bottom ?? 0));
  return { top, bottom, remaining: total - top - bottom };
}

/**
 * 一个文件在本次对话里被改过的每一次：
 * - edit_file：old_string → new_string 就是改动本身；line 是工具返回的起始行号（行号对齐用）
 * - write_file：如果之前在这个对话里写过同一个文件，就和上一次的内容对比；否则整篇都算新增
 * 纯前端从消息里算，不需要额外接口。
 */
export interface FileChange {
  id: string;
  tool: "edit_file" | "write_file";
  before: string;
  after: string;
  startLine: number;
  isNew: boolean; // write_file 且之前没写过：整篇新增
  /** edit_file 是否启用 replace_all；无全文基线时仍标为 uncountable，有全文基线时可精确重放。 */
  replaceAll?: boolean;
  /** 统计行数时只使用有明确基线的单次改动。 */
  countable: boolean;
  ts: number;
}

const norm = (p: string) => normalizeOutputPath(p) ?? p;

export function fileChanges(messages: StoredMessage[], path: string, artifact?: Artifact): FileChange[] {
  const target = norm(path);
  const artifactMatchesPath = Boolean(artifact && !artifact.workspaceApp && artifact.file && norm(artifact.file) === target);
  const results = new Map<string, StoredMessage>();
  for (const m of messages) if (m.role === "tool" && m.toolCallId) results.set(m.toolCallId, m);
  const out: FileChange[] = [];
  let last: string | null = null; // 本对话里上一次 write_file / create_artifact 写进去的全文
  for (const m of messages) {
    for (const c of m.toolCalls ?? []) {
      const isFileTool = c.name === "edit_file" || c.name === "write_file";
      const r = results.get(c.id);
      if (!r || toolStatus(r) !== "ok") continue;
      const isArtifactWrite = !isFileTool && artifactMatchesPath && referencesArtifact(r, artifact!.id);
      if (!isFileTool && !isArtifactWrite) continue;
      let a: Record<string, unknown> = {};
      try {
        a = JSON.parse(c.arguments || "{}");
      } catch {
        if (isFileTool) continue;
      }
      if (isArtifactWrite) {
        // sourceToolCallId 对应最后一次落盘版本（含 polishHtml 规范化结果），优先使用以匹配后续 edit_file 的 old_string。
        const content = c.id === artifact!.sourceToolCallId
          ? artifact!.content
          : c.name === "create_artifact" && typeof a.content === "string"
            ? a.content
            : artifact!.content;
        out.push({ id: c.id, tool: "write_file", before: last ?? "", after: content, startLine: 1, isNew: last === null, countable: true, ts: r.createdAt });
        last = content;
        continue;
      }
      let res: Record<string, unknown> = r.toolResult?.fields ?? {};
      try {
        res = { ...res, ...JSON.parse(r.content) };
      } catch {
        /* 正文被卸载时继续使用结构化回执中的实际路径和行号。 */
      }
      // 模型可能传入容器绝对路径，成功结果里的相对路径与预览一致。
      const written = typeof res.path === "string" && res.path ? res.path : a?.path;
      if (norm(String(written ?? "")) !== target) continue;
      if (c.name === "edit_file") {
        const replaceAll = Boolean(a.replace_all);
        out.push({ id: c.id, tool: "edit_file", before: String(a.old_string ?? ""), after: String(a.new_string ?? ""), startLine: Number(res.line) || 1, isNew: false,
          replaceAll,
          countable: typeof a.old_string === "string" && typeof a.new_string === "string" && !replaceAll, ts: r.createdAt });
        // 如果之前整篇写过，把这次替换也应用上，下一次 write_file 才能和“改完之后”的内容对比
        if (last !== null) {
          const oldStr = String(a.old_string ?? "");
          const newStr = String(a.new_string ?? "");
          last = replaceAll && oldStr ? last.split(oldStr).join(newStr) : replaceOnce(last, oldStr, newStr);
        }
      } else {
        const content = String(a.content ?? "");
        out.push({ id: c.id, tool: "write_file", before: last ?? "", after: content, startLine: 1, isNew: last === null,
          countable: typeof a.content === "string" && (last !== null || res.created === true), ts: r.createdAt });
        last = content;
      }
    }
  }
  return out;
}

/**
 * 整体改动：这个文件“对话开始前”的样子 → 现在的样子。
 * 拿现在的内容，把本次对话里的修改从最后一次开始往回撤销：
 *   - edit_file：把 new_string 换回 old_string
 *   - write_file：整篇被覆盖过。之前在本对话里写过，就退回上一次写入的内容；第一次写入则当作新文件，原样是空的
 */
export function originalOf(current: string, changes: FileChange[]): string {
  let text = current;
  for (let k = changes.length - 1; k >= 0; k--) {
    const c = changes[k];
    if (c.tool === "edit_file") text = replaceOnce(text, c.after, c.before);
    else if (c.isNew) return "";
    else text = c.before;
  }
  return text;
}

function referencesArtifact(step: StoredMessage, artifactId: string): boolean {
  return step.artifactId === artifactId || Boolean(step.artifactIds?.includes(artifactId));
}

function applyChange(text: string, change: FileChange): string {
  if (change.tool === "write_file") return change.after;
  return change.replaceAll && change.before
    ? text.split(change.before).join(change.after)
    : replaceOnce(text, change.before, change.after);
}

function parseArgs(raw: string | undefined): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/** 提取指定消息序列中针对某个 artifact 的所有成功 create_artifact 调用参数 content。 */
function collectCreateArtifactContents(messages: StoredMessage[], artifactId: string): { callId: string; content: string }[] {
  const out: { callId: string; content: string }[] = [];
  let calls = new Map<string, NonNullable<StoredMessage["toolCalls"]>[number]>();
  for (const msg of messages) {
    if (msg.role !== "tool") {
      if (msg.role === "assistant") calls = new Map((msg.toolCalls ?? []).map((call) => [call.id, call]));
      else if (!msg.feedback) calls.clear();
      continue;
    }
    const call = msg.toolCallId ? calls.get(msg.toolCallId) : undefined;
    if (call) calls.delete(call.id);
    if (toolStatus(msg) !== "ok" || !referencesArtifact(msg, artifactId)) continue;
    if (call?.name !== "create_artifact") continue;
    const args = parseArgs(call.arguments);
    if (typeof args.content === "string") {
      out.push({ callId: call.id, content: args.content });
    }
  }
  return out;
}

/**
 * 尝试从前序消息中还原目标文件在进入当前轮次前的完整内容：
 * - 优先回放最近一次 write_file 及其后的 edit_file；
 * - 否则若有对应 artifact，则读取前序最近一次成功的 create_artifact 内容。
 */
function reconstructLastContent(messages: StoredMessage[], path: string, artifact?: Artifact): string | null {
  const changes = fileChanges(messages, path, artifact);
  let lastWriteIdx = -1;
  for (let i = changes.length - 1; i >= 0; i--) {
    if (changes[i].tool === "write_file") {
      lastWriteIdx = i;
      break;
    }
  }
  if (lastWriteIdx >= 0) {
    let current = changes[lastWriteIdx].after;
    for (let i = lastWriteIdx + 1; i < changes.length; i++) {
      current = applyChange(current, changes[i]);
    }
    return current;
  }
  if (artifact) {
    const prevCreated = collectCreateArtifactContents(messages, artifact.id);
    if (prevCreated.length) return prevCreated[prevCreated.length - 1].content;
  }
  return null;
}

function spanLines(text: string): number {
  if (text === "") return 1;
  return text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n").length;
}

/**
 * 计算某个文件在指定消息范围（单轮 steps 或全会话 messages）内的净增删行数。
 * 解决逐次累加中间 edit 导致的虚高与幻影删除（例如新建文件后多次局部修改应为 +最终行数 -0），
 * 同时统一处理 create_artifact 新建/重交以及跨轮次基线回溯。
 */
export function computeFileChangeStats(
  steps: StoredMessage[],
  path: string,
  artifact?: Artifact,
  allMessages?: StoredMessage[],
): { add: number; del: number } | null {
  const target = norm(path);
  let startIdx = -1;
  let endIdx = -1;
  if (allMessages && steps.length > 0 && allMessages !== steps) {
    startIdx = allMessages.indexOf(steps[0]);
    if (startIdx === -1 && steps[0].id) {
      startIdx = allMessages.findIndex((m) => m.id === steps[0].id);
    }
    if (startIdx >= 0) {
      const lastStep = steps[steps.length - 1];
      endIdx = allMessages.indexOf(lastStep, startIdx);
      if (endIdx === -1 && lastStep.id) {
        endIdx = allMessages.findIndex((m, idx) => idx >= startIdx && m.id === lastStep.id);
      }
      if (endIdx === -1) endIdx = startIdx + steps.length - 1;
    }
  }
  const priorContent = startIdx > 0 && allMessages
    ? reconstructLastContent(allMessages.slice(0, startIdx), path, artifact)
    : null;

  const changes = fileChanges(steps, path, artifact);
  if (changes.length > 0) {
    // 1a. 前序已有完整基线：按序重放本轮全部写入/编辑，计算净差异
    if (priorContent !== null) {
      let current = priorContent;
      for (const c of changes) current = applyChange(current, c);
      return recordedLineCounts(priorContent, current);
    }
    // 1b. 本轮首操作为可计数 write_file（如新建文件）：以 initial 为基线重放后续所有修改
    if (changes[0].tool === "write_file" && changes[0].countable) {
      const initial = changes[0].before;
      let current = changes[0].after;
      for (let i = 1; i < changes.length; i++) current = applyChange(current, changes[i]);
      return recordedLineCounts(initial, current);
    }
    // 1c. 仅有 edit_file 且无全文基线：合并同区域连续编辑 hunk，避免重复计数
    if (changes.every((c) => c.tool === "edit_file" && c.countable)) {
      const hunks: { startLine: number; before: string; after: string }[] = [];
      for (const c of changes) {
        const match = hunks.find(
          (h) =>
            c.before !== "" &&
            c.startLine >= h.startLine &&
            c.startLine <= h.startLine + spanLines(h.after) - 1 &&
            h.after.includes(c.before),
        );
        if (match) match.after = replaceOnce(match.after, c.before, c.after);
        else hunks.push({ startLine: c.startLine, before: c.before, after: c.after });
      }
      let add = 0;
      let del = 0;
      for (const h of hunks) {
        const count = recordedLineCounts(h.before, h.after);
        if (!count) return null;
        add += count.add;
        del += count.del;
      }
      return { add, del };
    }
    return null;
  }

  // 2. 无 write_file/edit_file 但关联了产出物落盘文件（如 create_artifact）
  if (!artifact || !artifact.file || normalizeOutputPath(artifact.file) !== target || artifact.workspaceApp) {
    return null;
  }
  const hasOkRef = steps.some((step) => step.role === "tool" && toolStatus(step) === "ok" && referencesArtifact(step, artifact.id));
  if (!hasOkRef) return null;

  const createdCalls = collectCreateArtifactContents(steps, artifact.id);
  const hasSourceCall = Boolean(
    artifact.sourceToolCallId &&
    steps.some(
      (step) =>
        step.role === "tool" &&
        toolStatus(step) === "ok" &&
        step.toolCallId === artifact.sourceToolCallId &&
        referencesArtifact(step, artifact.id),
    ),
  );
  const hasLaterCall = Boolean(
    allMessages &&
    endIdx >= 0 &&
    allMessages.slice(endIdx + 1).some((step) => step.role === "tool" && toolStatus(step) === "ok" && referencesArtifact(step, artifact.id)),
  );
  const afterContent = hasSourceCall || !hasLaterCall
    ? artifact.content
    : (createdCalls.length ? createdCalls[createdCalls.length - 1].content : artifact.content);
  const beforeContent = priorContent !== null
    ? priorContent
    : (artifact.fileCreated || Boolean(artifact.file) ? "" : null);
  if (beforeContent === null) return null;
  return recordedLineCounts(beforeContent, afterContent);
}
