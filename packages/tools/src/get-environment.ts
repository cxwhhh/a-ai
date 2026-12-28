import type { Tool } from "../../tool-runtime/src/types";
import { sandboxInfo, sandboxEnv, runInSandbox } from "../../sandbox/src/sandbox";
import { currentRunScope, useTemporaryStorage } from "../../storage-manager/src/index";
import { executionDirectory, quote } from "../../terminal-runtime/src/directory";
import { capability } from "../../terminal-runtime/src/capabilities";

export const commands = "bash python3 pip node npm pnpm git rg fd jq curl wget unzip zip pdftotext tree gcc make java go cargo sqlite3".split(" ");

/** 只查询可执行文件的位置，不执行用户指定的程序，也不回传整份环境变量。 */
export const getEnvironment: Tool<{ tools?: string[]; cwd?: string; temporary?: boolean }> = {
  meta: { effect: "readonly", strictArgs: true, rejectUnknownArgs: true },
  spec: {
    name: "get_environment",
    description: "查询当前执行目录、工作区、联网策略及程序入口。tools 仅表示 PATH 可发现。capabilities 区分只读和普通命令路径，unknown 表示尚未验证。必要时用 run_command 执行单条 程序名 --version 核实。",
    parameters: { type: "object", properties: {
      cwd: { type: "string", description: "模拟本次执行目录，规则与 run_command 相同，不改变会话目录。" },
      temporary: { type: "boolean", description: "与待验证命令保持一致。Docker 轮次默认临时目录，持久执行需要项目授权。" },
      tools: { type: "array", items: { type: "string" }, description: "最多 32 个程序名，默认检查常用开发工具" },
    } },
  },
  async run({ tools = commands, cwd: requestedDir, temporary: requested }, ctx) {
    if (!Array.isArray(tools) || tools.length > 32 || tools.some(t => !/^[a-zA-Z0-9][a-zA-Z0-9_.+-]{0,63}$/.test(t)))
      throw new Error("tools 仅允许最多 32 个程序名，不接受参数和路径");
    const info = sandboxInfo();
    const { root, setup, spawnCwd, temporary, ranIn, forgetInvalid } = await executionDirectory(ctx, requestedDir, useTemporaryStorage(requested));
    let output = "";
    let stderr = "";
    // 只用受信任的 PATH 运行系统命令。普通命令路径仅供 Bash 内建 type 检索，不运行候选程序。
    const commandPath = sandboxEnv(root).PATH!;
    const result = await runInSandbox({
      workspace: ctx.workspace, sessionId: ctx.sessionId, cwd: spawnCwd, temporary,
      signal: ctx.signal, timeoutMs: 10000, env: sandboxEnv(root, true),
      script: `${setup}uname -s; uname -m; pwd -P; if [[ -w ${info.mode === "docker" ? "/workspace" : '"$HOME"'} ]]; then echo yes; else echo no; fi
for name in ${tools.join(" ")}; do
  type -P "$name" >/dev/null && echo "ro:$name"
  PATH=${quote(commandPath)} type -P "$name" >/dev/null && echo "cmd:$name"
done
exit 0`,
      onData(stream, data) {
        if (stream === "out") output = (output + data).slice(0, 16384);
        else stderr = (stderr + data).slice(-2048);
      },
    });
    if (result.timedOut) throw new Error(`${info.mode} 环境探测超时`);
    if (result.code !== 0) {
      forgetInvalid(result.code, stderr);
      if (stderr.includes("AAI_CWD_INVALID")) throw new Error("Docker 执行目录不可用，请核实 cwd 与挂载路径");
      if (/sandbox-exec:.*sandbox_apply/i.test(stderr)) throw new Error(`Seatbelt 策略加载失败（退出码 ${result.code}），请核对宿主权限和嵌套沙箱限制`);
      throw new Error(`${info.mode} 环境探测失败（退出码 ${result.code}），请核对执行目录与 Bash 启动条件`);
    }
    const [os, arch, cwd, writable, ...found] = output.split(/\r?\n/);
    const capabilities = Object.fromEntries(tools.map(t => [t, capability(ctx, { ranIn, temporary }, t, found.includes("ro:" + t), found.includes("cmd:" + t))]));
    const sandboxNetwork = info.mode === "local" ? "unrestricted" : info.network;
    const networkNote = info.mode === "local"
      ? "当前为未隔离的本机模式，命令与宿主联网工具均可访问网络。"
      : info.network
        ? "沙箱内命令/Python 与宿主联网工具（web_search / web_fetch / download_file / http_request）均可访问公网。"
        : "沙箱内命令/Python 当前断网，但宿主联网工具（web_search / web_fetch / download_file / http_request）仍可正常访问公网，请不要因 network=false 放弃联网查询。";
    return { content: JSON.stringify({ os, arch, shell: "bash", sandbox: info.mode, network: sandboxNetwork,
      sandboxNetwork, webToolsAvailable: true, networkNote,
      workspace: root, cwd, ranIn, temporary, workspaceWritable: writable === "yes", projectWrite: currentRunScope()?.projectWrite,
      temporaryMiB: currentRunScope()?.limitMiB, capabilities,
      tools: Object.fromEntries(tools.map(t => [t, capabilities[t].readonlyPath || capabilities[t].commandPath])) }) };
  },
};
