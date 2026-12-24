import { promises as fs } from "node:fs";
import path from "node:path";
import { dockerScratch } from "../../sandbox/src/docker-storage";
import { isSensitivePath, sandboxInfo, within } from "../../sandbox/src/sandbox";

/** Bash 单引号只包裹路径，不允许路径里的引号、空格或命令替换变成命令。 */
export const quote = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'";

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
