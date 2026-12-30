import { toolStatus, type Artifact, type StoredMessage } from "../../../../protocol/src/lib/shared";
import { collectChangedPaths, normalizeOutputPath, type OutputItem, type UsedItem } from "../../../../protocol/src/lib/outputs";
import { splitAttachments } from "../../../../protocol/src/lib/attachments";
import { computeFileChangeStats, fileChanges } from "../../lib/diff";

export interface ChangedFileSummary {
  path: string;
  add: number;
  del: number;
  isNew: boolean;
}

export interface TerminalCommandLog {
  id: string;
  command: string;
  cwd?: string;
  exitCode?: number;
  timedOut?: boolean;
  status: string;
  stdout: string;
  stderr: string;
  durationMs?: number;
  createdAt: number;
}

export interface SessionContextSummary {
  changes: {
    files: ChangedFileSummary[];
    totalAdd: number;
    totalDel: number;
  };
  sources: {
    attachments: string[];
    used: UsedItem[];
    total: number;
  };
  terminals: TerminalCommandLog[];
  outputsCount: number;
  subagentsCount: number;
  hasAnyContent: boolean;
}

function safeJson(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/**
 * 聚合当前会话的全部上下文模块数据，驱动图一「内容驱动显露（Content-Driven Visibility）」浮层：
 * 只有实际产生数据的模块才会出现在上下文摘要浮层中，避免空态占位噪音。
 */
export function buildSessionContext(params: {
  messages: StoredMessage[];
  artifacts: Artifact[];
  outputs: OutputItem[];
  used: UsedItem[];
  subagentsCount: number;
}): SessionContextSummary {
  const { messages, artifacts, outputs, used, subagentsCount } = params;

  // 1. Changes：代码/文件变更汇总与净增删行（与 TurnFileChanges 复用同一套 computeFileChangeStats）
  const referencedArtifacts = new Set<string>();
  for (const step of messages) {
    if (step.role !== "tool" || toolStatus(step) !== "ok") continue;
    if (step.artifactId) referencedArtifacts.add(step.artifactId);
    for (const aid of step.artifactIds ?? []) referencedArtifacts.add(aid);
  }
  const linkedArtifacts = new Map<string, Artifact>();
  for (const artifact of artifacts) {
    if (!artifact.file || !referencedArtifacts.has(artifact.id)) continue;
    const normalized = normalizeOutputPath(artifact.file) ?? artifact.file;
    linkedArtifacts.set(normalized, artifact);
  }
  const changedPaths = collectChangedPaths(messages, artifacts);
  const files: ChangedFileSummary[] = [];
  let totalAdd = 0;
  let totalDel = 0;
  for (const path of changedPaths) {
    const artifact = linkedArtifacts.get(normalizeOutputPath(path) ?? path);
    const ch = fileChanges(messages, path, artifact);
    const stats = computeFileChangeStats(messages, path, artifact, messages);
    const add = stats?.add ?? 0;
    const del = stats?.del ?? 0;
    totalAdd += add;
    totalDel += del;
    files.push({ path, add, del, isNew: ch.length ? ch[0].isNew : true });
  }

  // 2. Sources：用户上传附件 + 会话内读取/浏览/抓取的引用源
  const attachmentSet = new Set<string>();
  for (const m of messages) {
    if (m.role !== "user" || m.feedback) continue;
    for (const f of splitAttachments(m.content).files) attachmentSet.add(f);
  }
  const attachments = [...attachmentSet];

  // 3. Terminals：从工具调用记录提取 run_command 历史命令与执行结果
  const results = new Map<string, StoredMessage>();
  for (const m of messages) {
    if (m.role === "tool" && m.toolCallId) results.set(m.toolCallId, m);
  }
  const terminals: TerminalCommandLog[] = [];
  for (const m of messages) {
    if (m.role !== "assistant" || !m.toolCalls?.length) continue;
    for (const call of m.toolCalls) {
      if (call.name !== "run_command") continue;
      const args = safeJson(call.arguments);
      const command = typeof args.command === "string" ? args.command.trim() : "";
      if (!command) continue;
      const resMsg = results.get(call.id);
      const res = resMsg ? { ...resMsg.toolResult?.fields, ...safeJson(resMsg.content) } : {};
      const exitCode = typeof res.exitCode === "number" ? res.exitCode : undefined;
      const timedOut = Boolean(res.timedOut);
      // 真实 run_command 返回合并输出字段 output；兼容旧格式或测试夹具中的 stdout
      const stdout = typeof res.stdout === "string" && res.stdout
        ? res.stdout
        : typeof res.output === "string"
          ? res.output
          : "";
      const stderr = typeof res.stderr === "string" ? res.stderr : "";
      const cwd = typeof res.cwd === "string"
        ? res.cwd
        : typeof res.ranIn === "string"
          ? res.ranIn
          : typeof args.cwd === "string"
            ? args.cwd
            : undefined;
      const status = resMsg ? toolStatus(resMsg) : "running";
      terminals.push({
        id: call.id,
        command,
        cwd,
        exitCode,
        timedOut,
        status,
        stdout,
        stderr,
        durationMs: resMsg?.durationMs,
        createdAt: resMsg?.createdAt ?? m.createdAt,
      });
    }
  }
  terminals.reverse();

  const sourcesTotal = attachments.length + used.length;
  const hasAnyContent = files.length > 0 || outputs.length > 0 || subagentsCount > 0 || terminals.length > 0 || sourcesTotal > 0;

  return {
    changes: { files, totalAdd, totalDel },
    sources: { attachments, used, total: sourcesTotal },
    terminals,
    outputsCount: outputs.length,
    subagentsCount,
    hasAnyContent,
  };
}
