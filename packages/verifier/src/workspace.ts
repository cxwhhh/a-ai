import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { resolvePath } from "../../workspace/src/access";
import type { VerificationDeps } from "./verify";

/** 复用工具的授权边界。临时目录中的同名脚本不能替工作区文件作证。 */
export function workspaceVerification(workspace: string): VerificationDeps {
  return {
    normalizePath(raw, cwd = ".") {
      const input = path.isAbsolute(raw) || /^~[\\/]/.test(raw) ? raw : path.join(cwd, raw);
      // 临时根的展示名不是工作区子目录。路径被拒绝时，也不能退回到同名的相对路径。
      if (cwd === "临时目录" && !path.isAbsolute(raw)) return "\0temporary:" + raw;
      try { return resolvePath(workspace, input, "read").shown; }
      catch { return "\0unresolved:" + input; }
    },
    hashFile(key) {
      // 同步观察不能无限读入大文件。只读取普通文件，读取中改变、超限或权限变化时保留待验。
      if (key.includes("\0")) return null;
      let fd: number | undefined;
      try {
        const { full } = resolvePath(workspace, key, "read");
        fd = openSync(full, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
        const before = fstatSync(fd);
        if (!before.isFile() || before.size > 20 * 1024 * 1024) return null;
        const hash = createHash("sha256");
        const chunk = Buffer.allocUnsafe(64 * 1024);
        for (let left = before.size; left > 0;) {
          const n = readSync(fd, chunk, 0, Math.min(chunk.length, left), null);
          if (!n) return null;
          hash.update(chunk.subarray(0, n));
          left -= n;
        }
        const after = fstatSync(fd);
        return before.size === after.size && before.ctimeMs === after.ctimeMs ? hash.digest("hex") : null;
      } catch { return null; }
      finally { if (fd !== undefined) closeSync(fd); }
    },
  };
}
