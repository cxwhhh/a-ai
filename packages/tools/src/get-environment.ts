import { promises as fs } from "node:fs";
import type { Tool } from "../../tool-runtime/src/types";
import { sandboxInfo, sandboxEnv, sandboxRoot, runInSandbox } from "../../sandbox/src/sandbox";
import { useTemporaryStorage, currentRunScope } from "../../storage-manager/src/index";

export const commands = "bash python3 pip node npm pnpm git rg fd jq curl wget unzip zip pdftotext tree gcc make java go cargo sqlite3".split(" ");

/** 只查询可执行文件的位置，不执行用户指定的程序，也不回传整份环境变量。 */
export const getEnvironment: Tool<{ tools?: string[] }> = {
  spec: {
    name: "get_environment",
    description: "在当前沙箱检查操作系统、架构、默认执行目录、工作区写权限、联网策略和 PATH 可找到的程序。需要版本时再用 run_command。",
    parameters: { type: "object", properties: {
      tools: { type: "array", items: { type: "string" }, description: "最多 32 个程序名，默认检查常用开发工具" },
    } },
  },
  async run({ tools = commands }, ctx) {
    if (!Array.isArray(tools) || tools.length > 32 || tools.some(t => !/^[a-zA-Z0-9][a-zA-Z0-9_.+-]{0,63}$/.test(t)))
      throw new Error("tools 仅允许最多 32 个程序名，不接受参数和路径");
    const info = sandboxInfo();
    const root = sandboxRoot(ctx.workspace);
    await fs.mkdir(ctx.workspace, { recursive: true });
    let output = "";
    const result = await runInSandbox({
      workspace: ctx.workspace, sessionId: ctx.sessionId, cwd: root, temporary: useTemporaryStorage(),
      signal: ctx.signal, timeoutMs: 10000, env: sandboxEnv(root, true),
      script: `uname -s; uname -m; pwd -P; if [[ -w ${info.mode === "docker" ? "/workspace" : '"$HOME"'} ]]; then echo yes; else echo no; fi
for name in ${tools.join(" ")}; do type -P "$name" >/dev/null && echo "$name"; done
exit 0`,
      onData(stream, data) { if (stream === "out" && output.length < 8192) output += data; },
    });
    if (result.code !== 0) throw new Error("沙箱环境检查失败，请检查 Docker 与 Bash 是否可用");
    const [os, arch, cwd, writable, ...found] = output.split(/\r?\n/);
    return { content: JSON.stringify({ os, arch, shell: "bash", sandbox: info.mode, network: info.mode === "local" ? "unrestricted" : info.network,
      workspace: root, cwd, workspaceWritable: writable === "yes", projectWrite: currentRunScope()?.projectWrite,
      temporaryMiB: currentRunScope()?.limitMiB, tools: Object.fromEntries(tools.map(t => [t, found.includes(t)])) }) };
  },
};
