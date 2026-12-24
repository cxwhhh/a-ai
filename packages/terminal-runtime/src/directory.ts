import { promises as fs, realpathSync } from "node:fs";
import path from "node:path";
import { dockerScratch } from "../../sandbox/src/docker-storage";
import { isSensitivePath, sandboxInfo, sandboxRoot, within } from "../../sandbox/src/sandbox";
import { currentRunScope, useTemporaryStorage } from "../../storage-manager/src/index";
import type { ToolContext } from "../../tool-runtime/src/types";

/** Bash 单引号只包裹路径，不允许路径里的引号、空格或命令替换变成命令。 */
export const quote = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'";

/** 目录状态只属于同一账号、同一会话和同一工作区。Docker 内部路径始终是 /workspace，不能用它区分挂载。 */
export const executionKey = (ctx: ToolContext) => JSON.stringify([ctx.userId, ctx.sessionId, ctx.workspace]);
const dirs = new Map<string, string>();

/** 统一处理命令、环境探测和 Python 的入口目录。临时执行始终从本轮临时根开始，不继承持久 cd。 */
export async function executionDirectory(ctx: ToolContext, requested?: string, temporary = useTemporaryStorage()) {
  const root = sandboxRoot(ctx.workspace);
  const docker = sandboxInfo().mode === "docker";
  if (temporary && !docker) throw new Error("临时执行模式需要 Docker 沙箱");
  await fs.mkdir(ctx.workspace, { recursive: true });
  const key = executionKey(ctx);
  const remember = !temporary && requested == null;
  const saved = remember ? dirs.get(key) : undefined;
  let resolved;
  if (requested != null) {
    resolved = await commandDirectory(root, requested, temporary);
  } else if (saved) {
    // 缓存不代表授权。目录失效时拒绝本次操作，避免相对写入静默落到工作区根。
    try { resolved = await commandDirectory(root, saved, false); }
    catch {
      if (dirs.get(key) === saved) dirs.delete(key);
      throw new Error("上次工作目录已失效，请核实目录后显式指定 cwd。本次未执行");
    }
  }
  const cwd = resolved?.dir ?? root;
  const ranIn = temporary && !resolved ? (currentRunScope() ? dockerScratch : "临时目录") : showDir(root, cwd);
  // 容器内目录只能在启动脚本中校验。只清除仍指向失败路径的缓存，不重新执行原命令。
  function forgetInvalid(code: number | null, output: string) {
    if (docker && saved && code === 125 && output.includes("AAI_CWD_INVALID") && dirs.get(key) === saved) dirs.delete(key);
  }
  return { root, cwd, spawnCwd: docker ? root : cwd, ranIn, remember, setup: resolved?.setup ?? "", temporary, forgetInvalid };
}

/** 仅普通前台 Shell 在退出时更新会话目录。超时或中止没有目录回执时沿用原值。 */
export function saveDir(ctx: ToolContext, root: string, finalDir: string) {
  const key = executionKey(ctx);
  const realRoot = sandboxInfo().mode === "docker" ? root : realpathSync(root);
  let dir = finalDir || dirs.get(key) || root;
  if (within(dir, [realRoot])) dir = root + dir.slice(realRoot.length);
  const reset = isSensitivePath(dir) || !within(dir, [root, ...sandboxInfo().dirs.map(d => d.path)]);
  if (reset) dir = root;
  dirs.delete(key);
  if (dir !== root) {
    if (dirs.size >= 1024) dirs.delete(dirs.keys().next().value!);
    dirs.set(key, dir);
  }
  return { shown: showDir(root, dir), reset };
}

/** 工作区内部展示相对路径，外部授权目录保留绝对路径。 */
function showDir(root: string, dir: string) {
  const paths = sandboxInfo().mode === "docker" ? path.posix : path;
  const rel = paths.relative(root, dir);
  return rel.startsWith("..") || paths.isAbsolute(rel) ? dir : rel || ".";
}

/**
 * 显式 cwd 以工作区为基准。Docker 临时目录由容器在启动脚本里创建，
 * 因而需要在该脚本切换到临时目录之后再次定位；不能仅传 docker exec -w。
 */
export async function commandDirectory(root: string, requested: string, temporary: boolean) {
  const info = sandboxInfo();
  if (!requested.trim() || /[\0\r\n]/.test(requested)) throw new Error("cwd 必须是有效目录");
  const roots = [root, ...info.dirs.map(d => d.path)];
  if (info.mode === "docker") {
    if (temporary) roots.push(dockerScratch);
    const dir = path.posix.resolve(root, requested);
    if (!roots.some(r => dir === r || dir.startsWith(r + "/")) || isSensitivePath(dir))
      throw new Error("cwd 超出授权目录或属于受保护路径");
    // 拒绝经过符号链接的容器路径，避免显示的审批目录与实际工作目录不一致。
    const arg = quote(dir);
    return { dir, setup: `if ! builtin cd -P -- ${arg} || [[ "$PWD" != ${arg} ]]; then echo AAI_CWD_INVALID >&2; exit 125; fi\n` };
  }
  const dir = path.resolve(root, requested);
  if (!within(dir, roots) || isSensitivePath(dir)) throw new Error("cwd 超出授权目录或属于受保护路径");
  const real = await fs.realpath(dir);
  if (!within(real, [await fs.realpath(root), ...roots.slice(1)]) || isSensitivePath(real)) throw new Error("cwd 实际路径超出授权范围");
  if (!(await fs.stat(real)).isDirectory()) throw new Error("cwd 不是目录");
  return { dir: real, setup: "" };
}
