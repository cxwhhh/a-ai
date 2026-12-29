import path from "node:path";
import { lstatSync, readFileSync } from "node:fs";
import type { ToolSpec } from "../../../llm/src/types";
import type { StoredMessage } from "../../../protocol/src/lib/shared";
import { resolveToolMeta, type ToolRegistry } from "../../../tool-runtime/src/types";
import { findTool, toolSpecs } from "../../../tool-runtime/src/index";
import { catalogFor, loadedNames } from "../../../tool-runtime/src/load-tools";
import { suggestedTools } from "../../../tool-runtime/src/selection";
import { resolvePath } from "../../../workspace/src/access";
import { isSensitivePath, sandboxInfo } from "../../../sandbox/src/sandbox";
import { DELEGATE_SPEC, MANAGE_SPEC, SubagentRequestError, taskReadScope, taskWriteScope, type TaskContract } from "../../subagent-contract/src/task-contract";
import { ARTIFACT_TOOLS, isWorkspaceAccess, normalizeAccess } from "../../subagent-contract/src/role-budget";

export const FILE_TOOLS = new Set(["read_file", "read_document", "grep", "glob", "list_files"]);
const WEB_TOOLS = new Set(["web_search", "web_fetch", "download_file", "http_request"]);
const RESERVED_WRITE_NAMES = new Set(["..", ".git", ".runs", ".task-home", ".npmrc", ".pypirc", ".git-credentials"]);

/** 主对话专属控制/递归工具，子 Agent 不继承以防止无限递归或干扰主会话状态。 */
export const PARENT_ONLY_TOOLS = new Set([
  "ask_user",
  "remember",
  "delegate_tasks",
  "manage_agents",
  "recover_subagent_tasks",
  "research",
  "search_history",
  "read_history_execution",
  "read_tool_result",
  "read_terminal",
  "list_terminal_logs",
  "list_terminals",
  "write_stdin",
  "stop_terminal",
  "load_tools",
]);

/** 项目一等公民工作线程仅屏蔽主会话专属交互/历史/恢复工具，放通终端、长日志、结果回读与按需工具加载。 */
export const PROJECT_WORKER_BLOCKED_TOOLS = new Set([
  "ask_user",
  "remember",
  "recover_subagent_tasks",
  "research",
  "search_history",
  "read_history_execution",
]);
const WORKER_CONTROL_TOOLS = new Set(["write_stdin", "stop_terminal"]);
const WORKER_DELEGATION_SPECS = [DELEGATE_SPEC, MANAGE_SPEC];

/** 判断 resolvedPath 是否位于某个授权根路径本身或其子目录下。 */
function isWithinRoot(fullPath: string, rootPath: string): boolean {
  const relative = path.relative(rootPath, fullPath);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** 微调只接收现有 UTF-8 文本，避免文本替换损坏二进制、通过符号链接越权或误改系统保留目录/凭据文件。 */
export function resolveRevisionFile(workspace: string, requested: string) {
  const spelling = requested.replace(/\\/g, "/");
  const normalized = spelling === "/workspace" || spelling.startsWith("/workspace/") ? "." + spelling.slice("/workspace".length) : spelling;
  const file = resolvePath(workspace, spelling, "write");
  const segments = [...spelling.split("/"), ...file.shown.split("/")];
  if (!file.inWorkspace || file.shown === "."
      || (!path.isAbsolute(normalized) && path.posix.normalize(normalized) !== file.shown)
      || segments.some((name) => RESERVED_WRITE_NAMES.has(name.toLowerCase()))
      || isSensitivePath(spelling) || isSensitivePath(file.full)) {
    throw new Error("只能微调当前对话内的普通文本文件");
  }
  const lexical = path.isAbsolute(normalized) ? path.resolve(normalized) : path.resolve(workspace, normalized);
  const stat = lstatSync(lexical);
  if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error("仅支持不超过 1 MB 的文本文件微调");
  const bytes = readFileSync(file.full);
  if (bytes.includes(0) || !Buffer.from(bytes.toString("utf8")).equals(bytes)) throw new Error("仅支持 UTF-8 文本文件微调");
  return file;
}

/** 校验工作区写入目标：禁止越界、通配符、敏感凭据及保留目录（支持目录或单文件作用域校验）。 */
function resolveWriteTarget(workspace: string, requested: string) {
  const spelling = requested.replace(/\\/g, "/");
  const parts = spelling.split("/");
  const file = resolvePath(workspace, spelling, "write");
  if (!file.inWorkspace || file.shown === "." || path.posix.normalize(spelling) !== file.shown ||
      parts.some((name) => RESERVED_WRITE_NAMES.has(name.toLowerCase())) ||
      /[*?<>|:\x00-\x1f]/.test(spelling) || isSensitivePath(spelling) || isSensitivePath(file.full)) {
    throw new Error("只能写入当前工作区内的非敏感普通文件");
  }
  try {
    if (!lstatSync(file.full).isFile()) throw new Error("写入目标必须是普通文件");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return file;
}

/** 解析可选的目录/文件写入边界（writeScope / writePaths）。 */
function resolveScopeRoot(workspace: string, requested: string): { shown: string; full: string; isExactFile: boolean } {
  const spelling = requested.replace(/\\/g, "/").replace(/\/+$/, "") || ".";
  if (/[*?<>|:\x00-\x1f]/.test(spelling)) {
    throw new Error("writeScope 不支持通配符，请传入目录或文件路径");
  }
  const file = resolvePath(workspace, spelling, "write");
  const parts = spelling === "." ? [] : spelling.split("/");
  if (!file.inWorkspace || parts.some((name) => RESERVED_WRITE_NAMES.has(name.toLowerCase())) ||
      isSensitivePath(spelling) || isSensitivePath(file.full)) {
    throw new Error("写入范围必须在当前工作区内且不能包含敏感或保留目录");
  }
  let isExactFile = false;
  try {
    const stat = lstatSync(file.full);
    isExactFile = stat.isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // 未创建路径：末尾不带斜杠且含扩展名时按精确文件静态查重，否则按目录范围处理。
    isExactFile = !requested.replace(/\\/g, "/").endsWith("/") && path.posix.extname(file.shown) !== "";
  }
  return { shown: file.shown, full: file.full, isExactFile };
}

/**
 * V2 最小安全护栏：
 * - 不再使用 4 角色静态白名单封杀工具；
 * - 依据 access（readonly / workspace）与 ToolMeta.effect 自动继承父会话全部可用工具；
 * - writeScope 支持目录与单文件；省略时允许写入工作区内任意非敏感路径（由运行期动态写锁防止并发覆盖）。
 */
export function capabilityScope(task: TaskContract, options: {
  workspace: string;
  disabled: Record<string, string>;
  registry?: Pick<ToolRegistry, "toolSpecs">;
  revisionFile?: ReturnType<typeof resolveRevisionFile>;
  readOnlyFollowup?: boolean;
  readOnlyFiles?: readonly string[];
  canEmitArtifact?: boolean;
  priorTools?: string[];
  /** 仅项目总控台派发的一等公民工作线程启用：工具平权、按需延迟加载、可选二级派生。 */
  projectWorker?: boolean;
  canDelegate?: boolean;
}) {
  const { workspace, disabled, registry, revisionFile, readOnlyFollowup, readOnlyFiles, canEmitArtifact = false } = options;
  const projectWorker = Boolean(options.projectWorker);
  const declaredWrites = taskWriteScope(task);
  const access = readOnlyFollowup ? "readonly" : (task.access ?? normalizeAccess(task.role, Boolean(declaredWrites?.length)));
  const workspaceWritable = isWorkspaceAccess(access) && !readOnlyFollowup;
  const canDelegate = Boolean(projectWorker && options.canDelegate && !revisionFile && !readOnlyFollowup && !disabled.delegate_tasks);
  if (!workspaceWritable && declaredWrites?.length) {
    throw new SubagentRequestError("readonly 子任务不能指定 writeScope/writePaths，请改用 access=\"workspace\"", 403);
  }
  const exactReads = new Set(readOnlyFiles);
  const scopeEntries: { shown: string; full: string; isExactFile: boolean }[] = [];
  if (workspaceWritable && declaredWrites?.length) {
    for (const requested of declaredWrites) {
      try {
        scopeEntries.push(resolveScopeRoot(workspace, requested));
      } catch (error) {
        throw new SubagentRequestError(`写入范围 ${requested} 无效：${(error as Error).message}`, 403);
      }
    }
  }
  const declaredReads = taskReadScope(task);
  const roots = declaredReads?.map((item) => {
    try { return resolvePath(workspace, item, "read").full; }
    catch { throw new SubagentRequestError("子任务的读取范围超出当前工作区或已有授权", 403); }
  }).sort();
  const hosts = task.hosts?.map((host) => {
    if (!/^[a-z0-9.-]+$/i.test(host) || host.startsWith(".") || host.endsWith(".")) {
      throw new SubagentRequestError("hosts 只能填写明确的主机名");
    }
    return host.toLowerCase();
  }).sort();

  const sandboxMode = workspaceWritable ? sandboxInfo().mode : undefined;
  const canRunExec = workspaceWritable && (sandboxMode === "docker" || sandboxMode === "seatbelt" || sandboxMode === "bwrap");
  const parentTools = new Set((registry?.toolSpecs() ?? toolSpecs()).map(({ name }) => name));

  const blocked = projectWorker ? PROJECT_WORKER_BLOCKED_TOOLS : PARENT_ONLY_TOOLS;
  const baseSpecs: ToolSpec[] = toolSpecs().filter(({ name }) => {
    if (disabled[name]) return false;
    if (revisionFile) return name === "read_file" || name === "edit_file";
    if (!parentTools.has(name) || blocked.has(name)) return false;
    if (name === "delegate_tasks" || name === "manage_agents") return false;
    if (task.tools !== undefined && !task.tools.includes(name)) return false;
    const tool = findTool(name);
    if (!tool) return false;
    const effect = resolveToolMeta(tool).effect;
    // todo_write 仅在当前子任务对话历史中维护步骤清单，无外部副作用，对所有子任务开放。
    if (name === "todo_write") return true;
    // 项目工作线程在有执行权限时放通交互式终端控制，与主对话单流程能力平权。
    if (projectWorker && WORKER_CONTROL_TOOLS.has(name)) return workspaceWritable && canRunExec;
    if (effect === "control") return false;
    if (!workspaceWritable && effect !== "readonly") return false;
    if (ARTIFACT_TOOLS.has(name) && !canEmitArtifact) return false;
    if (effect === "exec" && !canRunExec) return false;
    if (hosts && (name === "web_search" || (hosts.length === 0 && WEB_TOOLS.has(name)))) return false;
    return true;
  });
  const delegationSpecs: ToolSpec[] = canDelegate
    ? WORKER_DELEGATION_SPECS.filter(({ name }) => !disabled[name] && (task.tools === undefined || task.tools.includes(name)))
    : [];
  const specs: ToolSpec[] = [...baseSpecs, ...delegationSpecs];
  const granted = new Set(specs.map(({ name }) => name));
  const isDef = (name: string) => Boolean(findTool(name)?.meta?.deferredBrief);
  const useDeferred = projectWorker && !revisionFile && granted.has("load_tools");
  const deferredTools = useDeferred
    ? baseSpecs.map(({ name }) => findTool(name)).filter((t): t is NonNullable<typeof t> => Boolean(t && isDef(t.spec.name)))
    : [];
  const deferredCatalogText = useDeferred ? catalogFor(deferredTools, disabled) : "";
  const workerDisabled: Record<string, string> = { ...disabled };
  if (useDeferred) {
    for (const { name } of toolSpecs()) {
      if (!granted.has(name) && !workerDisabled[name]) workerDisabled[name] = "当前工作线程未开放此工具";
    }
  }
  const toolsFor = (history: Pick<StoredMessage, "toolCalls">[]): ToolSpec[] => {
    if (!useDeferred) return specs;
    const loaded = loadedNames(history, isDef);
    for (const name of suggestedTools([{ role: "user", content: task.task }, ...history])) {
      if (granted.has(name) && isDef(name)) loaded.add(name);
    }
    for (const name of task.tools ?? []) {
      if (granted.has(name) && isDef(name)) loaded.add(name);
    }
    return [
      ...baseSpecs.filter(({ name }) => !isDef(name) || loaded.has(name)),
      ...delegationSpecs,
    ];
  };

  function readPath(requested?: string) {
    const resolved = resolvePath(workspace, requested, "read");
    if (revisionFile && resolved.full !== revisionFile.full) throw new Error("只能读取所选微调文件");
    if (isSensitivePath(requested ?? "") || isSensitivePath(resolved.full)) throw new Error("子任务不能读取敏感文件");
    const allowedExactRead = resolved.inWorkspace && exactReads.has(resolved.shown) && (() => {
      try { return lstatSync(resolved.full).isFile(); }
      catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
    })();
    if (roots && !scopeEntries.some((entry) => isWithinRoot(resolved.full, entry.full)) &&
        !roots.some((root) => isWithinRoot(resolved.full, root)) && !allowedExactRead) {
      throw new Error("文件路径超出此子任务的读取范围");
    }
    return resolved;
  }

  function writePath(requested: string) {
    if (revisionFile) {
      if (readPath(requested).full !== revisionFile.full) throw new Error("只能修改所选微调文件");
      const file = resolveRevisionFile(workspace, requested);
      if (file.full !== revisionFile.full) throw new Error("文件路径已改变，请重新打开文件");
      return file;
    }
    if (!workspaceWritable) throw new Error("当前 readonly 子任务无写入权限");
    const file = resolveWriteTarget(workspace, requested);
    if (scopeEntries.length && !scopeEntries.some((entry) => isWithinRoot(file.full, entry.full))) {
      throw new Error(`文件 ${file.shown} 超出此子任务的 writeScope（${scopeEntries.map((e) => e.shown).join("、")}）`);
    }
    return file;
  }

  function checkUrl(url: URL) {
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
        (hosts && !hosts.includes(url.hostname.toLowerCase()))) {
      throw new Error("网页地址超出此子任务的访问范围");
    }
  }

  // 静态并发锁仅登记显式声明的精确文件；目录级或无限制工作区写入由运行期动态写锁协调。
  const staticWritablePaths = revisionFile
    ? [revisionFile.shown]
    : scopeEntries.filter((entry) => entry.isExactFile).map((entry) => entry.shown);

  return {
    specs, toolsFor, deferredCatalog: deferredCatalogText, workerDisabled,
    projectWorker, canDelegate,
    readPath, checkUrl, writePath,
    access,
    writablePaths: staticWritablePaths,
    writeScopeLabels: revisionFile ? [revisionFile.shown] : scopeEntries.map((e) => e.shown),
    revisionPath: revisionFile?.shown,
    identity: {
      access,
      tools: [...granted].sort(),
      roots,
      hosts,
      workspace,
      revisionPath: revisionFile?.shown,
      writeScope: scopeEntries.length ? scopeEntries.map((e) => e.shown).sort() : undefined,
      readOnlyFiles: exactReads.size ? [...exactReads].sort() : undefined,
      ...(projectWorker ? { projectWorker: true, canDelegate } : {}),
    },
    find(name: string) { return granted.has(name) && !disabled[name] ? findTool(name) : undefined; },
  };
}

export type CapabilityScope = ReturnType<typeof capabilityScope>;
