import { opendir } from "node:fs/promises";
import type { Tool } from "../../tool-runtime/src/types";

// 仅识别固定文件名。锁文件是线索，不保证环境已安装该工具，也不代表可以直接执行仓库脚本。
const markers = new Map(Object.entries({
  "package.json": "Node.js", "pnpm-lock.yaml": "pnpm", "pnpm-workspace.yaml": "pnpm",
  "package-lock.json": "npm", "yarn.lock": "yarn", "bun.lock": "bun", "bun.lockb": "bun",
  "pyproject.toml": "Python", "requirements.txt": "pip", "uv.lock": "uv", "poetry.lock": "poetry",
  "go.mod": "Go", "Cargo.toml": "Cargo", "pom.xml": "Maven", "build.gradle": "Gradle",
  "Makefile": "Make", "CMakeLists.txt": "CMake", "Dockerfile": "Docker", "compose.yaml": "Compose", "docker-compose.yml": "Compose",
}));

/** 只读工作区根的普通文件名，不读正文、不跟随链接、不加载项目配置或运行安装命令。 */
export const inspectProject: Tool = {
  parallelSafe: true,
  meta: { effect: "readonly", deferredBrief: "识别项目构建清单和锁文件", rejectUnknownArgs: true },
  spec: { name: "inspect_project", description: "识别当前工作区根的构建清单和锁文件。选择项目测试、构建或安装工具前使用，不执行脚本。",
    parameters: { type: "object", properties: {} } },
  async run(_, ctx) {
    const files: string[] = [];
    let count = 0;
    for await (const entry of await opendir(ctx.workspace)) {
      ctx.signal?.throwIfAborted();
      if (++count > 4096) break;
      if (entry.isFile() && markers.has(entry.name)) files.push(entry.name);
    }
    const candidates = [...new Set(files.sort().map(name => markers.get(name)))];
    const conflict = candidates.filter(name => ["npm", "pnpm", "bun", "yarn"].includes(name!)).length > 1;
    return { content: JSON.stringify({ files, candidates, truncated: count > 4096, conflict,
      note: conflict ? "检测到多个 Node 包管理器，请先查项目说明，不要自动安装。" : "仅根据根目录文件名推断，程序是否可用请用 get_environment 核实。" }) };
  },
};
