import { existsSync, promises as fs, realpathSync } from "node:fs";
import path from "node:path";
import { audit } from "../../telemetry/src/audit";
import { checkCommand, networkHint, runInSandbox, sandboxEnv, sandboxInfo, sandboxRoot, within } from "../../sandbox/src/sandbox";
import type { Tool, ToolContext } from "../../tool-runtime/src/types";
import { commandDirectory } from "../../terminal-runtime/src/directory";
import { TerminalOutput, diagnose } from "../../terminal-runtime/src/output";
import { classify } from "../../terminal-runtime/src/policy";
import { startTerminal } from "../../terminal-runtime/src/manager";
import { currentRunScope, useTemporaryStorage } from "../../storage-manager/src/index";
import { commandOutputs, publishCommandOutputs, scopedCommandWorkspace } from "./isolated-command-workspace";

const DEFAULT_TIMEOUT = 60_000;
const MAX_TIMEOUT = 600_000;
/** 实时输出每隔多久推一次给前端（合并成一段，避免一行一个事件） */
const FLUSH_MS = 100;
const TEMP_CWD = "临时目录";

/**
 * 终端工具：在工作区里执行一条 bash 命令（和 Claude Code 的 Bash 工具同一类）。
 *
 * 一次调用的流程：
 *   1. 分级：危险命令直接拒绝；只读命令按设置直接跑；其余先请用户确认（ctx.confirm）
 *   2. 普通命令同步等待退出，受管后台进程由当前轮次持有，不能逃离容器生命周期。
 *   3. 展示头尾，长日志另存限额正文。仅未指定 cwd 的持久模式沿用历史目录。
 * 这里的分级和路径检查只是“体验层”，字符串匹配一定能被绕过；真正的边界是沙箱（seatbelt / docker）。
 */
/** description 是旧的参数名（以前的对话历史里还有），和 purpose 同义 */
export const runCommand: Tool<{
  command: string;
  purpose?: string;
  description?: string;
  timeout_ms?: number;
  cwd?: string;
  mode?: "foreground" | "background";
  tty?: boolean;
  yield_time_ms?: number;
  temporary?: boolean;
  outputs?: string[];
}> = {
  spec: {
    name: "run_command",
    description:
      "在沙箱执行 Bash（启用 pipefail）。主动复现问题、分析日志、批处理、运行构建和测试，简单文件操作优先专用工具。" +
      "结果含 exitCode、timedOut、output、ranIn、cwd，长输出凭 log_id 用 read_terminal 回读。默认 60 秒，最长 600 秒。" +
      "Docker 默认临时运行，每次从本轮临时根开始，/workspace 只读。绑定项目后可用 temporary:false 写持久工作区。" +
      "持久模式省略 cwd 才沿用上次 cd。普通调用不会保留环境变量。后台与交互能力以运行环境为准，不用 & 留后台进程。" +
      "拒绝后不得改写重试。不要输入密码或令牌。",
    parameters: {
      type: "object",
      properties: {
        cwd: { type: "string", description: "仅本次生效。相对路径从工作区根解析，Docker 临时可写目录为 /tmp/aai-scratch。目录须已存在。" },
        mode: { type: "string", enum: ["foreground", "background"], description: "默认前台。Docker 轮次的临时后台任务会在本轮结束时停止，返回 terminal_id 后用 read_terminal 检查。" },
        tty: { type: "boolean", description: "仅 Docker 临时后台模式，允许交互输入并合并两路输出。持久 Shell 可启动 bash -i。" },
        yield_time_ms: { type: "number", description: "后台首次等待 0～10000 毫秒，默认 1000，不改变进程超时。" },
        temporary: { type: "boolean", description: "服务器默认临时执行。项目需要写入工作区时才显式传 false。" },
        outputs: { type: "array", items: { type: "string" }, description: "temporary 模式要交付的成品文件名，使用临时工作目录下的文件名。" },
        command: {
          type: "string",
          description: "要执行的命令，可以用 &&、| 组合多步。例：unzip -o data.zip -d data && ls data",
        },
        purpose: {
          type: "string",
          description: "一句话说明这条命令要做什么、为什么，显示给用户看（确认卡片上也会显示）。例：运行单元测试，确认 add 函数正确",
        },
        timeout_ms: {
          type: "number",
          description: "预计会比较慢（安装依赖、跑测试）时才填，单位毫秒，最大 600000",
        },
      },
      required: ["command"],
    },
  },

  async run({ command, purpose, description, timeout_ms, temporary: requested, outputs, cwd: requestedDir, mode = "foreground", tty, yield_time_ms }, ctx) {
    const cmd = String(command ?? "").trim();
    if (!cmd) throw new Error("command 不能为空：写要执行的 bash 命令，例：python -m unittest discover -s tests");
    if (yield_time_ms != null && (!Number.isInteger(yield_time_ms) || yield_time_ms < 0 || yield_time_ms > 10000))
      throw new Error("yield_time_ms 须为 0～10000 的整数");
    if (mode !== "background" && (tty || yield_time_ms != null)) throw new Error("tty 和 yield_time_ms 仅用于后台任务");
    if (ctx.isolatedCommand) {
      if (requestedDir != null || mode !== "foreground") throw new Error("子任务仅允许在隔离副本根目录前台执行");
      if (requested === false) throw new Error("子任务的命令使用隔离项目副本");
      return runScopedCommand(cmd, String(purpose ?? description ?? ""), timeout_ms, outputs ?? [], ctx);
    }
    const info = sandboxInfo();
    const temporary = useTemporaryStorage(requested);
    if (temporary && info.mode !== "docker") throw new Error("临时执行模式需要 Docker 沙箱");
    await fs.mkdir(ctx.workspace, { recursive: true });
    const root = sandboxRoot(ctx.workspace);
    const background = mode === "background";
    if (background && (!temporary || !currentRunScope() || outputs?.length || !ctx.confirm))
      throw new Error("后台终端需要 Docker 临时轮次及审批，交付请在完成后用前台命令 outputs");
    const explicit = requestedDir == null ? undefined : await commandDirectory(root, requestedDir, temporary);
    const cwd = explicit?.dir ?? (temporary ? root : await currentDir(ctx, root));
    const ranIn = temporary && !explicit ? (currentRunScope() ? "/tmp/aai-scratch" : TEMP_CWD) : showDir(root, cwd);
    const log = {
      userId: ctx.userId ?? "",
      sessionId: ctx.sessionId,
      tool: "run_command",
      command: cmd,
      cwd: ranIn,
      sandbox: info.mode
    };

    // ---- 1. 规则检查：危险命令、授权范围外的路径、密钥文件 → 直接拦下（记审计，告诉模型原因） ----
    const level = classify(cmd);
    const blocked = level.deny ?? checkCommand(cmd, root, cwd);
    if (blocked) {
      audit({
        ...log,
        decision: "blocked",
        reason: blocked
      });
      throw new Error(`不允许执行：${blocked}。当前目录：${ranIn}。这是安全限制，不要换个写法绕过：换别的办法，或用 ask_user 告诉用户需要什么`);
    }

    // ---- 2. 用户确认（只读命令按设置可以直接放行） ----
    if (ctx.confirm) {
      const reason = String(purpose ?? description ?? "").trim() || (level.readonly ? "查看信息" : "这条命令可能修改文件、安装软件或联网");
      if (!(await ctx.confirm({
        command: cmd,
        reason: [reason, `目录：${ranIn}`, background && (tty ? "本轮交互终端，允许持续执行程序" : "本轮后台执行")].filter(Boolean).join(" · "),
        readonly: level.readonly && !background
      }))) {
        audit({
          ...log,
          decision: "denied",
          reason: "用户拒绝"
        });
        return { content: JSON.stringify({
          denied: true,
          cwd: ranIn,
          message: "用户拒绝了这条命令。不要重复执行它：换一种做法，或者问用户想怎么做。"
        }) };
      }
    }

    // ---- 3. 在沙箱里执行，输出一边收集一边推给前端 ----
    const timeout = Math.min(Math.max(Number(timeout_ms) || DEFAULT_TIMEOUT, 1000), MAX_TIMEOUT);
    // 命令结束（包括中途 exit）时，trap 在 stdout 最后打印一行“目录标记”，用来实现“cd 会保留”。
    // （以前用第 4 个管道 fd 3 传目录，但 docker exec 只转发 stdout/stderr，所以改成标记行，收到后从输出里去掉）
    // Windows 的 Git Bash 里 pwd 是 /c/Users/… 这种写法，用 cygpath -w 换回 C:\Users\…，才能和工作区路径对上
    const pwd = process.platform === "win32" && info.mode !== "docker" ? `$(cygpath -w "$(pwd -P)")` : "$(pwd -P)";
    const remember = !temporary && !explicit;
    const trap = remember ? `trap 'printf "\\n${MARK}%s\\n" "${pwd}"' EXIT\n` : "";
    const script = `${explicit?.setup ?? ""}set -o pipefail\n${trap}${cmd}`;
    const options = {
      sessionId: ctx.sessionId, workspace: ctx.workspace, cwd: info.mode === "docker" && explicit ? root : cwd,
      script, temporary, outputs, env: sandboxEnv(root, level.readonly && !background), timeoutMs: timeout, signal: ctx.signal,
    };
    if (background) return startTerminal(ctx, options, log, !!tty, yield_time_ms);
    const out = new TerminalOutput();
    const live = {
      out: "",
      err: ""
    };
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      flushTimer = undefined;
      for (const s of ["out", "err"] as const) {
        if (live[s]) ctx.onOutput?.(stripAnsi(live[s]), s);
        live[s] = "";
      }
    };
    let finalDir = "";
    const t0 = Date.now();
    const r = await runInSandbox({
      ...options,
      onData(s, d) {
        if (remember && s === "out" && d.includes(MARK)) {
          const m = new RegExp(`\\n?${MARK}(.*)\\n?`).exec(d);
          if (m) {
            finalDir = m[1];
            d = d.replace(m[0], "");
          }
        }
        out.push(d);
        // 高频输出只推送当前窗口的末尾，日志正文走独立配额。
        live[s] = (live[s] + d).slice(-32_768);
        flushTimer ??= setTimeout(flush, FLUSH_MS);
      },
    }).catch(error => {
      audit({ ...log, decision: "allowed", reason: "启动或交付失败", durationMs: Date.now() - t0 });
      throw error;
    }).finally(() => {
      if (flushTimer) clearTimeout(flushTimer);
      flush();
    });

    // ---- 4. 记住目录，记审计，整理结果 ----
    const dir = !remember ? { shown: ranIn, reset: false } : saveDir(ctx, root, finalDir.trim());
    const output = clean(out.text());
    const evidence = r.code !== 0 ? out.evidence() : undefined;
    const notes = [dir.reset && "命令结束时的目录不在允许范围内，已回到工作区根目录", r.code !== 0 && networkHint(output), !temporary && cdHint(output, ranIn)].filter(Boolean);
    audit({
      ...log,
      decision: "allowed",
      exitCode: r.code,
      timedOut: r.timedOut,
      durationMs: Date.now() - t0,
      outputChars: out.total
    });
    return {
      content: JSON.stringify({
        exitCode: r.code,
        ...(r.signal && !r.timedOut ? { signal: r.signal } : {}),
        timedOut: r.timedOut,
        output,
        truncated: out.dropped > 0,
        ...out.save(ctx),
        duration_ms: Date.now() - t0,
        error_kind: diagnose(cmd, r.code, r.timedOut, evidence ? evidence + "\n" + output : output, info.network),
        error_excerpt: evidence,
        ranIn,
        cwd: dir.shown,
        sandbox: info.mode,
        ...(r.outputs?.length ? { outputs: r.outputs } : {}),
        ...(notes.length ? { note: notes.join("；") } : {}),
      }),
    };
  },
};

/** 保留原终端的审批与日志协议。命令结束后只提交明确列出的文件。 */
async function runScopedCommand(command: string, purpose: string, timeoutMs: number | undefined, outputs: string[], ctx: ToolContext) {
  const info = sandboxInfo();
  if (info.mode === "local") throw new Error("子任务的命令需要 Docker 或 macOS Seatbelt 隔离环境");
  if (!Array.isArray(outputs) || outputs.length > 12 || outputs.some((item) => typeof item !== "string" || !item.trim())) {
    throw new Error("outputs 必须是最多 12 个明确的工作区文件路径");
  }
  if (outputs.length && info.mode !== "docker") throw new Error("Seatbelt 命令用于运行和验证。工作区文件请通过 write_file 或 edit_file 修改");
  const root = sandboxRoot(ctx.workspace);
  const level = classify(command);
  const blocked = level.deny ?? checkCommand(command, root, root);
  const log = { userId: ctx.userId ?? "", sessionId: ctx.sessionId, tool: "run_command", command, cwd: "子任务项目副本", sandbox: info.mode };
  if (blocked) {
    audit({ ...log, decision: "blocked", reason: blocked });
    throw new Error(`不允许执行：${blocked}`);
  }
  const accepted = await commandOutputs(ctx, outputs);
  const reason = [purpose.trim() || "在子任务的项目副本运行命令", accepted.size && `完成后提交：${[...accepted.keys()].join("、")}`].filter(Boolean).join("\n");
  if (!ctx.confirm || !(await ctx.confirm({ command, reason, readonly: level.readonly && accepted.size === 0 }))) {
    audit({ ...log, decision: "denied", reason: "命令未获批准" });
    return { content: JSON.stringify({ denied: true, message: "子任务命令未获批准" }) };
  }
  return scopedCommandWorkspace(ctx, async (workspace) => {
    const cwd = sandboxRoot(workspace);
    const localHome = path.join(workspace, ".task-home");
    const output = new TerminalOutput();
    const started = Date.now();
    const modeEnv = sandboxEnv(cwd, true);
    const result = await runInSandbox({ sessionId: ctx.sessionId, workspace, cwd, isolatedWorkspace: true, script: "set -o pipefail\n" + command,
      env: { ...modeEnv, HOME: localHome, TMPDIR: localHome, TMP: localHome, TEMP: localHome }, signal: ctx.signal,
      timeoutMs: Math.min(Math.max(Number(timeoutMs) || DEFAULT_TIMEOUT, 1_000), MAX_TIMEOUT),
      onData: (stream, text) => { output.push(text); ctx.onOutput?.(stripAnsi(text), stream); },
    });
    audit({ ...log, decision: "allowed", exitCode: result.code, timedOut: result.timedOut,
      durationMs: Date.now() - started, outputChars: output.total });
    ctx.signal?.throwIfAborted();
    const written = result.code === 0 && !result.timedOut ? await publishCommandOutputs(workspace, accepted, ctx) : [];
    const text = clean(output.text());
    return { content: JSON.stringify({ exitCode: result.code, ...(result.signal && { signal: result.signal }), timedOut: result.timedOut, output: text, truncated: output.dropped > 0,
      ranIn: ".", cwd: ".", sandbox: info.mode, ...(written.length && { outputs: written }) }) };
  });
}

/** 目录标记：\x1e（记录分隔符）开头，正常输出里几乎不会出现 */
const MARK = "\x1eA_AI_CWD:";

/* ---------------- 当前目录 ---------------- */

/**
 * 每个会话当前所在的目录（沙箱里看到的路径）。存在内存里：服务重启后回到工作区根目录。
 * 允许停在工作区或授权目录里（cd 到授权目录查文件，下一条命令还在那里）。
 */
const dirs = new Map<string, string>();

const allowedRoots = (root: string) => [root, ...sandboxInfo().dirs.map((d) => d.path)];
const inside = within;

async function currentDir(ctx: ToolContext, root: string) {
  const d = dirs.get(ctx.sessionId);
  if (!d || !inside(d, allowedRoots(root))) return root;
  if (sandboxInfo().mode === "docker") return d; // 目录在容器里，这里看不到；不存在的话 docker exec 会报错，下次自动回根目录
  try {
    if ((await fs.stat(d)).isDirectory()) return d;
  } catch {
    /* 目录被删了：回到根目录 */
  }
  return root;
}

function saveDir(ctx: ToolContext, root: string, finalDir: string) {
  // pwd -P 给的是真实路径，工作区路径可能经过软链接（macOS 的 /var → /private/var），比较前把两边都换成真实路径
  const realRoot = sandboxInfo().mode === "docker" || !existsSync(root) ? root : realpathSync(root);
  // 没拿到目录标记（命令被超时 / 停止杀掉了）：留在原来的目录
  let dir = !finalDir ? (dirs.get(ctx.sessionId) ?? root) : finalDir.startsWith(realRoot) ? root + finalDir.slice(realRoot.length) : finalDir;
  let reset = false;
  if (!inside(dir, allowedRoots(root))) {
    reset = true;
    dir = root;
  }
  dirs.set(ctx.sessionId, dir);
  return {
    shown: showDir(root, dir),
    reset
  };
}

/** 显示给模型的目录：工作区里用相对路径（. = 根目录），授权目录用绝对路径 */
function showDir(root: string, dir: string) {
  const rel = path.relative(root, dir);
  return rel.startsWith("..") || path.isAbsolute(rel) ? dir : rel || ".";
}

/**
 * cd 失败最常见的原因：已经在那个目录里了，又 cd 一次相对路径（cd proj → proj/proj 不存在）。
 * 报错里直接告诉模型命令是在哪个目录执行的，不用再 pwd、list_files 来回确认。
 */
function cdHint(output: string, ranIn: string) {
  if (!/\bcd: .*(No such file or directory|没有那个文件或目录|Not a directory)/.test(output)) return "";
  return `cd 失败：这条命令是在 ${ranIn} 里执行的，cd 的相对路径是相对这个目录的。如果已经在目标目录里，就去掉 cd；否则用相对工作区根目录的完整路径`;
}

/* ---------------- 输出处理 ---------------- */

/** 去掉终端颜色 / 光标控制码 */
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(\x07|\x1b\\)/g, "");

/** 去颜色码；进度条用 \r 反复刷新同一行，只保留每行最后一次的内容 */
const clean = (s: string) =>
  stripAnsi(s)
    .split("\n")
    .map((l) => l.split("\r").filter(Boolean).at(-1) ?? "")
    .join("\n")
    .replace(/\n+$/, "");
