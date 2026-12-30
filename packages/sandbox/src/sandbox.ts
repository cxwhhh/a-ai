import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync, realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DATA_DIR } from "../../storage/src/db";
import { dockerCacheEnv, dockerRunStorage, dockerScratch, dockerTemporaryMount } from "./docker-storage";
import { currentRunScope, publishRunFiles, validOutputName } from "../../storage-manager/src/index";
import { resolveDockerProxyEnv, resolveHostProxyEnv } from "./public-fetch";
import { networkPolicy, readSandboxNetworkEnabled } from "./sandbox-network";

/**
 * 沙箱：让 run_command / run_python 只能碰到“工作区 + 部署者授权的目录”。
 *
 * 三层防线（越往下越硬）：
 *   1. 路径检查（checkCommand）：命令里写到的绝对路径不在授权范围 → 不执行，直接告诉模型能访问哪些目录。
 *      只是字符串检查，能被绕过，但能让模型马上知道“该去哪找”，查得更准。
 *   2. 用户确认：会改东西的命令先问用户（run.ts 的 confirm，第 7.22 步）。
 *   3. 操作系统级隔离：就算命令绕过了第 1 层，也读不到、写不了授权范围之外的文件。
 *        docker   ：按工作区分配容器，只挂载该工作区和授权目录（只读的就只读挂载），默认断网
 *        seatbelt ：macOS 自带的 sandbox-exec，用规则限制读写路径和网络，不需要装 Docker
 *        bwrap    ：Linux Bubblewrap（namespaces + 可选 seccomp-bpf / cgroups v2），无需守护进程或镜像
 *        local    ：没有隔离，只有第 1、2 层（开发时用，设置页会提示“未隔离”）
 *
 * 隔离方式与目录在服务端环境变量里（.env.local 或 docker-compose.yml）；docker / seatbelt / bwrap 联网可由管理账号在设置页保存，聊天里的模型改不了：
 *   A_SANDBOX         auto（默认）| docker | seatbelt | bwrap | local
 *   A_SANDBOX_DIRS    授权目录，分号分隔，每个后面可加 :ro（只读，默认）或 :rw。例：/Users/me/Documents:ro;/Users/me/data:rw
 *   A_SANDBOX_NETWORK 1 = 首次默认允许联网；设置页保存后以数据库为准，默认断网
 *   A_SANDBOX_IMAGE   docker 模式用的镜像，默认 a-ai-sandbox:latest（Dockerfile.sandbox）
 *   A_SANDBOX_DATA_VOLUME  A.ai 自己跑在 Docker 里时填数据卷名（a-ai-data），沙箱容器用它挂载工作区
 *   A_BWRAP           可选：指定 bwrap 可执行文件路径（默认探测 /usr/bin/bwrap、/bin/bwrap、PATH）
 *   A_SANDBOX_SECCOMP_BPF  可选：bwrap 模式下加载的 seccomp BPF 程序文件路径
 *   A_SANDBOX_CGROUP  设为 1 时 bwrap 模式尝试通过 systemd-run --user --scope 启用 cgroups v2 资源限制
 */

export type SandboxMode = "docker" | "seatbelt" | "bwrap" | "local";
export interface AllowedDir {
  path: string;
  mode: "ro" | "rw";
}
export interface SandboxInfo {
  mode: SandboxMode;
  isolated: boolean;
  network: boolean;
  dirs: AllowedDir[];
  /** 配置有问题时的说明（例如授权目录不存在、Docker 不可用而退回本机） */
  warnings: string[];
}

/** 授权目录里也永远不让碰的东西：密钥、凭据、环境变量文件 */
const SENSITIVE_DIRS = [".ssh", ".gnupg", ".aws", ".kube", ".docker", ".azure", ".config/gcloud", "Library/Keychains"];
const SENSITIVE_RE = /(^|\/)(\.ssh|\.gnupg|\.aws|\.kube|\.docker|\.azure|\.config\/gcloud|Library\/Keychains|\.aai-apps|\.git|\.npmrc|\.pypirc|\.git-credentials)(\/|$)|(^|\/)\.env(\.[\w.-]+)?$|(^|\/)\.netrc$|(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$|\.(pem|key|p12|pfx)$/i;

/** 这些目录下是“用户的个人文件”：没授权就不能访问。系统目录（/usr、/bin、/opt…）可以读，命令才能正常运行 */
const PRIVATE_ROOTS = ["/Users", "/home", "/root", "/Volumes", "/mnt", "/media", "/srv", "/private/var/root"];

/** 密钥、凭据、.env 这类文件：授权目录里也不让碰（文件工具和 run_command 共用这条规则） */
export const isSensitivePath = (p: string) => SENSITIVE_RE.test(p.replace(/\\/g, "/"));

/* ---------------- 配置 ---------------- */

let cached: SandboxInfo | null = null;
let bwrapCache: string | undefined;

export function bwrapBin(): string {
  if (bwrapCache !== undefined) return bwrapCache;
  const candidates = [process.env.A_BWRAP, "/usr/bin/bwrap", "/bin/bwrap"];
  for (const c of candidates) {
    if (c && existsSync(/*turbopackIgnore: true*/ c)) {
      bwrapCache = c;
      return c;
    }
  }
  try {
    const found = execFileSync("which", ["bwrap"], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (found && existsSync(/*turbopackIgnore: true*/ found)) {
      bwrapCache = found;
      return found;
    }
  } catch { /* 未安装 bwrap */ }
  bwrapCache = "";
  return "";
}

export function sandboxInfo(): SandboxInfo {
  // 目录与隔离模式仍缓存；联网策略对所有隔离后端（docker / seatbelt / bwrap）每次动态读取，设置页保存后不必重启服务。
  if (cached) return cached.mode !== "local" ? { ...cached, network: readSandboxNetworkEnabled() } : cached;
  const warnings: string[] = [];
  const dirs: AllowedDir[] = [];
  for (const raw of (process.env.A_SANDBOX_DIRS ?? "").split(/[;\n]/)) {
    const item = raw.trim();
    if (!item) continue;
    const m = /^(.*?)(?::(ro|rw))?$/.exec(item)!;
    let p = m[1].trim().replace(/^~(?=\/|$)/, os.homedir());
    if (!path.isAbsolute(p)) {
      warnings.push(`授权目录必须是绝对路径，已忽略：${item}`);
      continue;
    }
    p = path.resolve(p);
    // 本机能看到的目录取真实路径（macOS 的 /tmp 其实是 /private/tmp）；A.ai 跑在容器里时看不到宿主机目录，就原样使用
    if (existsSync(/*turbopackIgnore: true*/ p)) p = realpathSync(/*turbopackIgnore: true*/ p);
    if (p === "/" || p === os.homedir()) {
      warnings.push(`不能把整个磁盘或整个家目录设为授权目录，请具体到子目录：${p}`);
      continue;
    }
    const managed = [DATA_DIR, ...(existsSync(DATA_DIR) ? [realpathSync(DATA_DIR)] : [])];
    if (managed.some((root) => within(root, [p]) || within(p, [root]))) {
      warnings.push(`授权目录与 A.ai 数据目录重叠，已忽略：${p}`);
      continue;
    }
    dirs.push({ path: p, mode: m[2] === "rw" ? "rw" : "ro" });
  }

  const want = (process.env.A_SANDBOX || "auto").toLowerCase();
  let mode: SandboxMode;
  if (want === "docker" || want === "seatbelt" || want === "bwrap" || want === "local") mode = want;
  else if (process.platform === "darwin" && existsSync(/*turbopackIgnore: true*/ "/usr/bin/sandbox-exec")) mode = "seatbelt";
  else if (process.env.A_SANDBOX_IMAGE) mode = "docker";
  else if (process.platform === "linux" && bwrapBin()) mode = "bwrap";
  else mode = "local";
  if (mode === "seatbelt" && process.platform !== "darwin") {
    warnings.push("seatbelt 只能在 macOS 上用，已退回本机模式（未隔离）");
    mode = "local";
  }
  if (mode === "bwrap" && (process.platform !== "linux" || !bwrapBin())) {
    warnings.push(process.platform !== "linux" ? "bwrap 只能在 Linux 上用，已退回本机模式（未隔离）" : "未找到 bwrap（Bubblewrap），请安装 bubblewrap 或指定 A_BWRAP，已退回本机模式（未隔离）");
    mode = "local";
  }
  if (mode === "local") warnings.push("当前是本机模式：命令没有被隔离，只有路径检查和确认在起作用。Linux 部署可安装 bubblewrap（bwrap）或使用 docker，macOS 使用 seatbelt");

  cached = { mode, isolated: mode !== "local", network: process.env.A_SANDBOX_NETWORK === "1", dirs, warnings };
  return cached.mode !== "local" ? { ...cached, network: readSandboxNetworkEnabled() } : cached;
}

/* ---------------- 第 1 层：路径检查 ---------------- */

/**
 * 找出命令里写到的路径，检查是否在允许范围内。返回 null = 通过，否则返回拒绝原因（会原样告诉模型）。
 * root = 工作区在沙箱里看到的路径（docker 里是 /workspace），cwd = 命令开始时所在目录
 */
export function checkCommand(command: string, root: string, cwd: string): string | null {
  const info = sandboxInfo();
  const allowed = [root, ...info.dirs.map((d) => d.path)];
  // 引号里或空白分隔的“像路径”的片段：以 / 或 ~ 开头，或者包含 ..
  const tokens = command.match(/(?<=^|[\s'"=:(<>|;&,])(~?\/[^\s'"`;|&<>()]*|[a-z]:[\\/][^\s'"`;|&<>()]*|[^\s'"`;|&<>()]*\.\.[^\s'"`;|&<>()]*|[^\s'"`;|&<>()]*\.aai-apps[^\s'"`;|&<>()]*)/gi) ?? [];
  for (const t of tokens) {
    if (/^\/\//.test(t) || /:\/\//.test(t)) continue; // URL
    const abs = t.startsWith("~") ? path.join(os.homedir(), t.slice(1)) : path.resolve(cwd, t);
    if (isSensitivePath(t) || isSensitivePath(abs)) return `不允许访问密钥、凭据类文件或应用存储：${t}`;
    if (within(abs, allowed)) continue;
    if (PRIVATE_ROOTS.some((r) => within(abs, [r])) || within(abs, [DATA_DIR])) {
      return `${t} 不在授权范围内。可以访问的目录：${allowed.map((p) => (p === root ? `${p}（工作区）` : p)).join("、")}`;
    }
  }
  // 相对路径写的 .env / 凭据 / 私钥（上面只检查了带 / 的路径）
  if (/(^|[\s'"/=])(\.env(\.(?!example\b)[\w-]+)?|\.npmrc|\.pypirc|\.git-credentials|\.netrc|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|\.git\/config)(?=$|[\s'";|&)])|(^|[\s'"/])[\w.-]+\.(pem|key|p12|pfx)(?=$|[\s'";|&)])/i.test(command))
    return "不允许读取密钥、凭据或 .env 这类环境变量文件";
  return null;
}

/**
 * p 是不是在某个 roots 目录里（或就是它）。分隔符用 path.sep：Windows 上路径是 C:\\Users\\me\\…，
 * 只认 "/" 的话工作区子目录里的文件全都会被当成“超出范围”。Windows 的路径不分大小写，比较前统一转小写。
 */
export const within = (p: string, roots: string[]) => {
  const norm = (x: string) => (process.platform === "win32" ? x.toLowerCase() : x);
  const q = norm(p);
  return roots.some((r0) => {
    const r = norm(r0);
    return q === r || q.startsWith(r.endsWith("/") || r.endsWith(path.sep) ? r : r + path.sep);
  });
};

/* ---------------- 执行 ---------------- */

/**
 * 命令的环境变量：只给必要的几个，不把 process.env 整个传进去（里面有 API Key 等密钥）。
 * HOME 设成工作区：pip install --user 装的包、git 配置都留在用户自己的工作区里。
 * TERM/NO_COLOR/CI/PAGER：让各种工具别输出颜色、别开分页器、别弹交互提示。
 */
export function sandboxEnv(root: string, readonly = false): Record<string, string | undefined> {
  const info = sandboxInfo();
  const docker = info.mode === "docker";
  const systemPath = docker ? "/usr/local/bin:/usr/bin:/bin" : process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
  // 自动放行的命令只从可信 PATH 查找程序。工作区安装的同名程序仍可经普通确认执行。
  const allowedPath = readonly && !docker ? systemPath.split(path.delimiter)
    .filter((dir) => path.isAbsolute(dir) && !within(dir, [root, DATA_DIR, ...info.dirs.map((entry) => entry.path)]))
    .join(path.delimiter) : systemPath;
  const localBin = docker ? `${root}/.local/bin` : path.join(root, ".local", "bin");
  // 开启联网时自动透传代理：Docker 使用 host.docker.internal 映射后的容器可达代理，非 Docker 直接透传宿主机代理；无代理时为空对象（直连公网）
  const proxyEnv = info.network
    ? (docker ? resolveDockerProxyEnv().env : resolveHostProxyEnv())
    : {};
  return {
    ...(docker ? {} : windowsEnv()),
    ...proxyEnv,
    // PATH 的分隔符：Linux/macOS 是 :，Windows 是 ;（docker 里永远是 Linux）
    PATH: readonly ? allowedPath || (process.platform === "win32" ? (process.env.SystemRoot ?? "C:\\Windows") + "\\System32" : "/usr/bin:/bin")
      : [localBin, systemPath].join(docker ? ":" : path.delimiter),
    HOME: root,
    LANG: docker ? "C.UTF-8" : process.env.LANG || "C.UTF-8",
    TZ: process.env.TZ,
    TERM: "dumb",
    NO_COLOR: "1",
    CI: "1",
    PAGER: "cat",
    GIT_PAGER: "cat",
    GIT_TERMINAL_PROMPT: "0",
    PIP_DISABLE_PIP_VERSION_CHECK: "1",
    PYTHONIOENCODING: "utf-8",
    PYTHONUNBUFFERED: "1", // Python 脚本的 print 立刻输出，前端才能实时看到
    // 禁止生成 __pycache__；本地执行时把缓存导向系统临时目录，避免 macOS Apple Python 在工作区写出 Library/Caches/com.apple.python。
    PYTHONDONTWRITEBYTECODE: "1",
    ...(docker ? {} : {
      PYTHONPYCACHEPREFIX: path.join(os.tmpdir(), "aai-pycache"),
      XDG_CACHE_HOME: path.join(os.tmpdir(), "aai-cache"),
    }),
  };
}

/**
 * Windows 上程序离不开的几个系统变量：没有 SystemRoot，Python 连随机数都初始化不了；没有 TEMP，很多工具建不了临时文件。
 * 它们只是系统路径，不含密钥，所以原样带上。其他系统返回空对象
 */
function windowsEnv(): Record<string, string | undefined> {
  if (process.platform !== "win32") return {};
  const keys = ["SystemRoot", "SystemDrive", "windir", "ComSpec", "PATHEXT", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "ProgramData", "ProgramFiles", "ProgramFiles(x86)", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE"];
  return Object.fromEntries(keys.map((k) => [k, process.env[k]]));
}

/**
 * Windows 没有自带 bash：run_command 用 Git for Windows 里的 bash.exe（装 Git 时默认就有）。
 * 顺序：A_BASH 环境变量 → 常见安装位置 → 从 where git 找到的 Git 目录推出来。
 * 注意不用 C:\\Windows\\System32\\bash.exe：那是 WSL 的入口，命令会跑进 Linux 子系统，路径全对不上。
 * 找不到返回空字符串（unavailableTools 会把 run_command 关掉并说明原因）
 */
let bashCache: string | undefined;
export function bashBin(): string {
  if (process.platform !== "win32") return "bash";
  if (bashCache !== undefined) return bashCache;
  const env = process.env;
  const candidates = [
    env.A_BASH,
    env.ProgramFiles && path.join(env.ProgramFiles, "Git", "bin", "bash.exe"),
    env["ProgramFiles(x86)"] && path.join(env["ProgramFiles(x86)"]!, "Git", "bin", "bash.exe"),
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Programs", "Git", "bin", "bash.exe"),
  ];
  try {
    // where git → C:\\…\\Git\\cmd\\git.exe，bash 在上一级的 bin\\bash.exe
    const git = execFileSync("where", ["git"], { encoding: "utf8", timeout: 5000, windowsHide: true }).split(/\r?\n/)[0]?.trim();
    if (git) candidates.push(path.join(path.dirname(path.dirname(git)), "bin", "bash.exe"));
  } catch {
    /* 没装 git */
  }
  bashCache = candidates.find((c): c is string => !!c && existsSync(/*turbopackIgnore: true*/ c)) ?? "";
  return bashCache;
}

export interface ExecOptions {
  sessionId: string;
  /** 工作区在本机的真实路径 */
  workspace: string;
  /** 沙箱里看到的工作目录（root 或其子目录，或某个授权目录） */
  cwd: string;
  script: string;
  /** Docker 里让相对路径写入本次调用的临时目录。显式绝对路径仍由沙箱挂载规则约束。 */
  temporary?: boolean;
  outputs?: string[];
  /**
   * 不经过 shell、直接运行的程序和参数（run_python 用：[python, 脚本路径]）。
   * 只在 Windows 本机模式下使用，这样电脑上没装 Git Bash 也能跑 Python；其他情况仍然执行 script
   */
  argv?: string[];
  env: Record<string, string | undefined>;
  /** 固定应用运行器使用标准输入，应用数据不会进入命令行。 */
  input?: string;
  /** 受管的临时进程使用单独名额，输入流只交给服务端管理器。 */
  background?: boolean;
  onStdin?(input: NonNullable<ChildProcess["stdin"]>): void;
  /** 子任务的 Python 仅使用标准输入传递资料。容器没有任何工作区挂载。 */
  isolatedPython?: boolean;
  /** 命令只接触单次执行的项目副本。没有附加目录或网络授权。 */
  isolatedWorkspace?: boolean;
  signal?: AbortSignal;
}

export interface Exec {
  proc: ChildProcess;
  /** 超时或停止时通知进程组退出。Docker 的文件回收在执行结束后统一完成。 */
  kill(): void | Promise<void>;
  dispose?(): Promise<void>;
  publish?(): Promise<string[]>;
}

/** 工作区在沙箱里的路径：docker 里固定是 /workspace，其余就是本机路径 */
export const sandboxRoot = (workspace: string) => (sandboxInfo().mode === "docker" ? "/workspace" : workspace);

export async function sandboxExec(o: ExecOptions): Promise<Exec> {
  const info = sandboxInfo();
  if (o.isolatedPython) {
    if (info.mode !== "docker") throw new Error("子任务的 Python 需要 Docker 隔离环境");
    return isolatedPythonExec(o);
  }
  if (o.isolatedWorkspace) {
    if (info.mode === "docker") return isolatedWorkspaceExec(o);
    if (info.mode !== "seatbelt" && info.mode !== "bwrap") throw new Error("子任务的命令需要 Docker、macOS Seatbelt 或 Linux Bubblewrap 隔离环境");
  }
  if (info.mode === "docker") return dockerExec(o, info);

  if (process.platform === "win32") return windowsExec(o);

  if (info.mode === "bwrap") return bwrapExec(o, info);

  const args = ["-c", o.script];
  const [bin, argv] = info.mode === "seatbelt" ? ["/usr/bin/sandbox-exec", ["-p", seatbeltProfile(o.workspace, info, o.isolatedWorkspace), "/bin/bash", ...args]] : ["bash", args];
  const proc = spawn(bin, argv, {
    cwd: o.cwd,
    detached: true, // 自成一个进程组：kill(-pid) 能把命令里起的子进程一起结束
    stdio: ["ignore", "pipe", "pipe"],
    env: o.env as NodeJS.ProcessEnv,
  });
  const kill = () => {
    try {
      process.kill(-proc.pid!, "SIGKILL");
    } catch {
      /* 已经结束 */
    }
  };
  return { proc, kill, ...(o.isolatedWorkspace && { dispose: async () => kill() }) };
}

/** 临时项目副本单独挂载，命令退出后先回收容器，调用方随后校验和提交选中的文件。 */
async function isolatedWorkspaceExec(o: ExecOptions): Promise<Exec> {
  const volume = process.env.A_SANDBOX_DATA_VOLUME;
  const relative = path.relative(path.resolve(process.env.A_SANDBOX_VOLUME_ROOT || DATA_DIR), o.workspace);
  if (volume && (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))) {
    throw new Error("子任务的项目副本必须位于 Docker 数据卷内");
  }
  const mount = volume ? `type=volume,src=${volume},dst=/workspace,volume-subpath=${relative.split(path.sep).join("/")}` : `type=bind,src=${o.workspace},dst=/workspace`;
  return isolatedDockerExec(o, ["--init", "--mount", mount, "--workdir", o.cwd, "--env", "HOME=/tmp", "--entrypoint", "bash"], ["-c", o.script]);
}

// 标准输入是固定格式的数据。工作区路径、网络和其他分支均不进入执行容器。
const isolatedPythonBootstrap = [
  "import base64, json, pathlib, sys",
  "request = json.load(sys.stdin)",
  "for name, contents in request['files']:",
  "    file = pathlib.Path(name)",
  "    file.parent.mkdir(parents=True, exist_ok=True)",
  "    file.write_bytes(base64.b64decode(contents))",
  "sys.path.insert(0, str(pathlib.Path.cwd()))",
  "exec(compile(request['code'], '<subagent>', 'exec'), {'__name__': '__main__'})",
].join("\n");

async function isolatedPythonExec(o: ExecOptions): Promise<Exec> {
  return isolatedDockerExec(o, ["--workdir", "/tmp", "--env", "HOME=/tmp", "--entrypoint", "python3"],
    ["-I", "-B", "-c", isolatedPythonBootstrap]);
}

async function isolatedDockerExec(o: ExecOptions, options: string[], args: string[]): Promise<Exec> {
  const name = `${sandboxPrefix}task-${randomUUID()}`;
  isolatedContainers.add(name);
  const cleanup = async () => {
    try { await docker(["rm", "-f", name], 10_000); }
    catch (error) { if (!/No such container/i.test((error as Error).message)) throw error; }
    finally { isolatedContainers.delete(name); }
  };
  const input = o.input !== undefined;
  try {
    await docker(["create", ...(input ? ["-i"] : []), "--name", name, "--label", `${sandboxLabel}.task`, "--network", "none", "--ipc", "none",
      "--memory", process.env.A_SANDBOX_MEMORY || "1g", "--cpus", process.env.A_SANDBOX_CPUS || "1", "--pids-limit", "64",
      "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "1000:1000", "--read-only", "--tmpfs", `${dockerTemporaryMount},mode=1777`,
      ...options, IMAGE(), ...args]);
    o.signal?.throwIfAborted();
    const proc = spawn("docker", ["start", input ? "-ai" : "-a", name], { stdio: [input ? "pipe" : "ignore", "pipe", "pipe"] });
    let removal: Promise<void> | undefined;
    let removalError: unknown;
    const stop = () => removal ??= cleanup().catch((error) => { removalError = error; });
    return { proc, kill: stop, dispose: async () => {
      await stop();
      if (removalError && o.isolatedWorkspace) throw new Error("无法确认隔离项目进程已结束，文件未提交");
    } };
  } catch (error) {
    await cleanup().catch(() => {});
    throw error;
  }
}

/**
 * Windows 本机模式（没有隔离，只有路径检查和确认）：
 *   - 有 argv 就直接运行（run_python），否则用 Git Bash 执行脚本
 *   - Windows 没有“进程组”和 kill(-pid)，用 taskkill /T 把命令和它启动的子进程整棵树结束
 *   - windowsHide：不要每跑一条命令就弹出一个黑色控制台窗口
 */
function windowsExec(o: ExecOptions): Exec {
  let bin: string;
  let argv: string[];
  if (o.argv?.length) [bin, ...argv] = o.argv;
  else {
    bin = bashBin();
    if (!bin) throw new Error(NO_BASH);
    argv = ["-c", o.script];
  }
  const proc = spawn(/*turbopackIgnore: true*/ bin, argv, { cwd: o.cwd, stdio: ["ignore", "pipe", "pipe"], env: o.env as NodeJS.ProcessEnv, windowsHide: true });
  const kill = () => {
    if (proc.pid && proc.exitCode === null) execFile("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { windowsHide: true }, () => {});
  };
  return { proc, kill };
}

const NO_BASH = "Windows 上 run_command 需要 bash：请安装 Git for Windows（https://git-scm.com/download/win，自带 bash），装好后重启 A.ai。装在其他位置的话，在 a-ai.env 里写 A_BASH=bash.exe 的完整路径";

/* ---------- seatbelt（macOS sandbox-exec） ---------- */

/**
 * 生成 sandbox-exec 的规则（SBPL）。规则从上往下写，后面的规则覆盖前面的：
 *   先全部允许 → 禁止联网 → 禁止所有写 → 允许写工作区、临时目录、读写授权目录
 *   → 禁止读个人目录（/Users 等）和 A.ai 数据目录 → 允许读工作区、授权目录、工具链
 *   → 最后禁止读写密钥类文件（放在最后，授权目录里的 .ssh 也读不到）
 */
// 一个 (regex …) 只放一个模式；同一条规则里的多个过滤条件是"任一命中"
const SEATBELT_SECRET_RE = [
  "/\\.(ssh|gnupg|aws|kube|docker|azure)(/|$)",
  "/\\.config/gcloud(/|$)",
  "/\\.aai-apps(/|$)",
  "/Library/Keychains(/|$)",
  "/\\.env($|\\.)",
  "/\\.(netrc|npmrc|pypirc|git-credentials)$",
  "/id_(rsa|dsa|ecdsa|ed25519)(\\.pub)?$",
  "\\.(pem|key|p12|pfx)$",
];

export function seatbeltProfile(workspace: string, info: SandboxInfo, isolatedWorkspace = false) {
  const q = (p: string) => `"${p.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  const real = (p: string) => (existsSync(/*turbopackIgnore: true*/ p) ? realpathSync(/*turbopackIgnore: true*/ p) : p);
  const ws = real(workspace);
  const tmp = [real(os.tmpdir()), "/private/tmp", "/private/var/folders"];
  const rw = info.dirs.filter((d) => d.mode === "rw").map((d) => d.path);
  const readable = info.dirs.map((d) => d.path);
  // python3、node 等可能装在家目录里（pyenv、conda、nvm、Homebrew 自定义位置），PATH 里这些目录要能读，否则命令都跑不起来
  const home = real(os.homedir());
  const toolchain = new Set<string>();
  for (const p of (process.env.PATH ?? "").split(":")) {
    if (!p || !within(real(p), [home])) continue;
    // 只放行这个 PATH 所在的顶层目录（~/.pyenv、~/miniconda3、~/.nvm…）；~/Library 太大，只放行两层（~/Library/Python）
    const parts = path.relative(home, real(p)).split(path.sep);
    const keep = parts[0] === "Library" ? parts.slice(0, 2) : parts.slice(0, 1);
    if (keep[0] && keep[0] !== "." && keep.length && !SENSITIVE_DIRS.includes(keep.join("/"))) toolchain.add(path.join(home, ...keep));
  }
  const sub = (ps: Iterable<string>) => [...ps].map((p) => `(subpath ${q(p)})`).join(" ");
  const privateRoots = PRIVATE_ROOTS.filter((r) => existsSync(/*turbopackIgnore: true*/ r)).map(real);

  if (isolatedWorkspace) return [
    "(version 1)", "(allow default)", "(deny network*)",
    "(deny file-read-data file-write*)",
    // 允许确切的系统库及启动时读取根目录。/System/Volumes/Data 下还有用户数据，不能整棵开放。
    `(allow file-read-data ${sub([ws, "/System/Library", "/System/Cryptexes", "/System/Volumes/Preboot/Cryptexes",
      "/usr", "/bin", "/sbin", "/Library/Developer", "/Library/Frameworks/Python.framework", "/opt/homebrew", ...toolchain])} (literal "/") (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/zero"))`,
    `(allow file-write* ${sub([ws])} (literal "/dev/null") (regex #"^/dev/fd/"))`,
    `(deny file-read* file-write* ${SEATBELT_SECRET_RE.map((r) => `(regex #"${r}")`).join(" ")})`,
  ].join("\n");

  return [
    "(version 1)",
    "(allow default)",
    info.network ? "" : "(deny network*)",
    "(deny file-write*)",
    `(allow file-write* ${sub([...tmp, ...rw])} (literal "/dev/null") (literal "/dev/zero") (regex #"^/dev/(tty|fd/)"))`,
    `(deny file-write* ${sub([real(DATA_DIR)])})`,
    `(allow file-write* ${sub([ws])})`,
    `(deny file-read* ${sub(privateRoots)})`,
    ...(readable.length || toolchain.size ? [`(allow file-read* ${sub([...readable, ...toolchain])})`] : []),
    `(deny file-read* ${sub([real(DATA_DIR)])})`,
    `(allow file-read* ${sub([ws])})`,
    "(allow file-read-metadata)", // 只是看文件属性（stat），不读内容；没有它连进入授权目录的上级路径都会失败
    `(deny file-read* file-write* ${SEATBELT_SECRET_RE.map((r) => `(regex #"${r}")`).join(" ")})`,
  ]
    .filter(Boolean)
    .join("\n");
}

/* ---------- bwrap（Linux Bubblewrap + 可选 seccomp-bpf / cgroups v2） ---------- */

const BWRAP_RO_SYSTEM_PATHS = [
  "/usr", "/bin", "/sbin", "/lib", "/lib64", "/lib32", "/opt",
  "/etc/alternatives", "/etc/ssl", "/etc/ca-certificates", "/etc/pki",
  "/etc/ld.so.cache", "/etc/ld.so.conf", "/etc/ld.so.conf.d",
  "/etc/passwd", "/etc/group", "/etc/nsswitch.conf", "/etc/hosts",
  "/etc/localtime", "/etc/timezone",
];

/**
 * 构造 Linux Bubblewrap 命令行参数：
 * - 文件系统：默认只读挂载系统运行时，仅读写挂载当前工作区；授权目录按 :ro/:rw 精确挂载并屏蔽敏感子目录；宿主机 $HOME 与 DATA_DIR 根本不进入挂载命名空间。
 * - 网络与进程：默认 --unshare-net 彻底断网（isolatedWorkspace 强制断网），配合 --unshare-pid / --new-session / --die-with-parent 避免残留逃逸子进程。
 * - 可选增强：提供 seccompFd 时注入 --seccomp <fd>；部署者启用 A_SANDBOX_CGROUP=1 时由 systemd-run --user --scope 接管 cgroups v2 资源限制。
 */
export function bwrapArgs(
  workspace: string,
  info: SandboxInfo,
  opts: {
    cwd: string;
    script: string;
    isolatedWorkspace?: boolean;
    existingPaths?: (p: string) => boolean;
    seccompFd?: number;
  },
): string[] {
  const exists = opts.existingPaths ?? ((p: string) => existsSync(/*turbopackIgnore: true*/ p));
  const real = (p: string) => (exists(p) && !opts.existingPaths ? realpathSync(/*turbopackIgnore: true*/ p) : path.resolve(p));
  const ws = real(workspace);
  const netOff = Boolean(opts.isolatedWorkspace) || !info.network;
  const argv = [
    "--unshare-user-try",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    ...(netOff ? ["--unshare-net"] : []),
    "--new-session",
    "--die-with-parent",
    "--dev", "/dev",
    "--proc", "/proc",
    "--tmpfs", "/tmp",
  ];

  const sysPaths = netOff ? BWRAP_RO_SYSTEM_PATHS : [...BWRAP_RO_SYSTEM_PATHS, "/etc/resolv.conf"];
  for (const sysPath of sysPaths) {
    if (exists(sysPath)) argv.push("--ro-bind", sysPath, sysPath);
  }

  if (!opts.isolatedWorkspace) {
    for (const dir of info.dirs) {
      if (!exists(dir.path)) continue;
      const target = real(dir.path);
      if (within(target, [DATA_DIR]) || within(DATA_DIR, [target])) continue;
      argv.push(dir.mode === "rw" ? "--bind" : "--ro-bind", target, target);
      for (const secret of SENSITIVE_DIRS) {
        const masked = path.join(target, secret);
        if (exists(masked)) argv.push("--tmpfs", masked);
      }
    }
  }

  argv.push("--bind", ws, ws);
  if (opts.seccompFd !== undefined) argv.push("--seccomp", String(opts.seccompFd));
  argv.push("--chdir", opts.cwd, "--", "/bin/bash", "-c", opts.script);
  return argv;
}

function bwrapExec(o: ExecOptions, info: SandboxInfo): Exec {
  const seccompPath = process.env.A_SANDBOX_SECCOMP_BPF?.trim();
  let seccompFd: number | undefined;
  if (seccompPath && existsSync(/*turbopackIgnore: true*/ seccompPath)) {
    seccompFd = openSync(/*turbopackIgnore: true*/ seccompPath, "r");
  }
  const coreArgs = bwrapArgs(o.workspace, info, {
    cwd: o.cwd,
    script: o.script,
    isolatedWorkspace: o.isolatedWorkspace,
    seccompFd: seccompFd !== undefined ? 3 : undefined,
  });
  const useCgroup = process.env.A_SANDBOX_CGROUP === "1";
  const bin = useCgroup ? "systemd-run" : bwrapBin();
  const argv = useCgroup
    ? ["--user", "--scope", "--quiet", "-p", `MemoryMax=${process.env.A_SANDBOX_MEMORY || "1G"}`, "-p", "TasksMax=256", bwrapBin(), ...coreArgs]
    : coreArgs;
  const stdio: ("ignore" | "pipe" | number)[] = seccompFd !== undefined ? ["ignore", "pipe", "pipe", seccompFd] : ["ignore", "pipe", "pipe"];
  let proc: ChildProcess;
  try {
    proc = spawn(bin, argv, {
      cwd: o.cwd,
      detached: true,
      stdio,
      env: o.env as NodeJS.ProcessEnv,
    });
  } catch (err) {
    if (seccompFd !== undefined) closeSync(seccompFd);
    throw err;
  }
  if (seccompFd !== undefined) {
    proc.once("close", () => { try { closeSync(seccompFd!); } catch { /* 已关闭 */ } });
  }
  const kill = () => {
    try { process.kill(-proc.pid!, "SIGKILL"); } catch { /* 已经结束 */ }
  };
  return { proc, kill, ...(o.isolatedWorkspace && { dispose: async () => kill() }) };
}

/* ---------- docker：同一对话工作区可复用容器 ---------- */

const IMAGE = () => process.env.A_SANDBOX_IMAGE || "a-ai-sandbox:latest";
const IDLE_MS = 15 * 60_000;
// 同一主机上的试用实例使用独立标签，启动时只回收自己遗留的容器。
const namespace = process.env.A_SANDBOX_NAMESPACE || "1";
const sandboxLabel = `a-ai.sandbox=${namespace}`;
const sandboxPrefix = namespace === "1" ? "a-ai-sbx-" : `a-ai-sbx-${namespace}-`;
const containers = new Map<string, { lastUsed: number; active: number; ready: Promise<void>; workspace: string; scoped: boolean; retired?: boolean; removing?: Promise<void> }>();
const isolatedContainers = new Set<string>();
let sweeper: ReturnType<typeof setInterval> | undefined;
let activeDockerRuns = 0;
let backgroundRuns = 0;

const docker = (args: string[], timeout = 60_000) =>
  new Promise<string>((resolve, reject) =>
    execFile("docker", args, { timeout, maxBuffer: 4 << 20 }, (e, out, err) => (e ? reject(new Error((err || e.message).trim())) : resolve(out.trim()))),
  );

/**
 * 把 docker 的英文报错翻译成“哪里出了问题、怎么修”。这些都是部署环境的问题，不是命令本身的错，
 * 原样丢给模型它也修不了，所以说清楚给人看（结果会显示在过程里，设置页「沙箱」也会提示）
 */
export function explainDocker(msg: string): string {
  if (/permission denied.*docker\.sock/i.test(msg))
    return "A.ai 没有权限访问 Docker（/var/run/docker.sock）。服务器上运行 `getent group docker | cut -d: -f3` 查出 GID，写进项目根目录 .env 的 DOCKER_GID=，再 docker compose up -d";
  if (/Cannot connect to the Docker daemon|failed to connect to the docker API|docker\.sock.*(no such file|connect)/i.test(msg))
    return "连不上 Docker：Docker 没在运行，或者没把 /var/run/docker.sock 挂进 A.ai 容器。本机开发请先启动 Docker Desktop，或把 A_SANDBOX 改成 seatbelt / local";
  if (/spawn docker ENOENT|docker: not found|executable file not found/i.test(msg))
    return "找不到 docker 命令。A.ai 镜像需要用新的 Dockerfile 重新构建（里面会拷入 docker 命令行）：docker compose up -d --build";
  if (/No such image|Unable to find image|pull access denied/i.test(msg))
    return `沙箱镜像 ${IMAGE()} 不存在，先构建：docker compose build sandbox-image（或 docker build -f Dockerfile.sandbox -t ${IMAGE()} .）`;
  if (/volume-subpath|unknown.*subpath/i.test(msg)) return "Docker 版本太旧，不支持 volume-subpath（需要 25 以上）。请升级 Docker";
  return msg;
}

/**
 * docker 模式下实际检查一次 Docker 能不能用、镜像在不在。返回问题说明，没问题返回 null。
 * 设置页和每次对话开始时都会调（对话开始时用来决定要不要把 run_command / run_python 从工具列表里拿掉），
 * 所以结果缓存 30 秒：连续发消息不用每次都跑两条 docker 命令。
 */
let problemCache: { at: number; value: Promise<string | null> } | null = null;
export function dockerProblem(): Promise<string | null> {
  if (sandboxInfo().mode !== "docker") return Promise.resolve(null);
  if (problemCache && Date.now() - problemCache.at < 30_000) return problemCache.value;
  const value = (async () => {
    try {
      await docker(["version", "--format", "{{.Server.Version}}"], 10_000);
      await docker(["image", "inspect", "--format", "{{.Id}}", IMAGE()], 10_000);
      return null;
    } catch (e) {
      return explainDocker(e instanceof Error ? e.message : String(e));
    }
  })();
  problemCache = { at: Date.now(), value };
  return value;
}

/**
 * 命令或 Python 的输出里有“连不上网”的报错，而沙箱本来就是断网的：在结果里直接告诉模型原因和替代工具，
 * 不然它会以为是网站挂了、换个网址或加重试再来一遍。
 */
const NET_ERROR = /Network is unreachable|Temporary failure in name resolution|Name or service not known|nodename nor servname|Could not resolve host|getaddrinfo|EAI_AGAIN|ENOTFOUND|ENETUNREACH|NewConnectionError|Max retries exceeded|URLError|Failed to establish a new connection|Could not fetch URL|No matching distribution found/i;
export function networkHint(output: string, info = sandboxInfo()): string | undefined {
  // 本机模式不实施网络隔离；已开启联网时不再提示。
  if (info.mode === "local" || info.network || !NET_ERROR.test(output)) return undefined;
  const label = info.mode === "seatbelt" ? "macOS Seatbelt" : info.mode === "bwrap" ? "Linux Bubblewrap（bwrap）" : "Docker";
  return `${label} 沙箱当前禁止联网，可在设置 → 运行 → 沙箱环境中开启「沙箱联网」；当前请求中宿主联网工具（web_search / web_fetch / download_file / http_request）仍可正常访问公网。`;
}

/** 对话开始时用：Docker 沙箱坏了就把两个运行工具关掉（名字 → 原因），模型直接知道“这次不能跑代码”，不会一调就报错 */
export async function unavailableTools(forCatalog = false): Promise<Record<string, string>> {
  const inactive: Record<string, string> = {};
  // 目录请求发生在轮次之外，只检查部署条件。真实执行仍须处在 Docker 临时轮次。
  const off = Number(process.env.A_TERMINAL_MAX_BACKGROUND ?? 2) === 0;
  if (sandboxInfo().mode !== "docker" || (!forCatalog && !currentRunScope()) || off) {
    for (const name of ["list_terminals", "stop_terminal", "write_stdin"])
      inactive[name] = off ? "部署已关闭后台终端" : "后台终端只在 Docker 临时轮次启用";
  }
  // Windows 未装 Git Bash 时仍可直接启动 Python。
  if (process.platform === "win32" && sandboxInfo().mode !== "docker" && !bashBin()) return { ...inactive, run_command: NO_BASH, get_environment: NO_BASH };
  const problem = await dockerProblem();
  if (!problem) return inactive;
  const why = `Docker 沙箱不可用（${problem}）`;
  return { list_terminals: why, stop_terminal: why, write_stdin: why, run_command: why, run_python: why, get_environment: why };
}

async function dockerExec(o: ExecOptions, info: SandboxInfo): Promise<Exec> {
  // 旧命令继续收尾，新命令使用新策略的容器；不通过强删正在执行的容器来应用设置。
  const policy = networkPolicy();
  info = { ...info, network: policy.enabled };
  const scope = o.temporary ? currentRunScope() : undefined;
  if (scope && !scope.active) throw new Error("运行临时目录已释放");
  const outputs = [...new Set(o.outputs ?? [])];
  if (outputs.length && (!scope || outputs.length > 32 || outputs.some((name) => !validOutputName(name)))) throw new Error("产出须为临时执行目录中的文件名，最多 32 个");
  // 按实际挂载的工作区复用。不同对话即使属于同一账号或项目，也使用不同容器。
  const workspaceKey = createHash("sha256").update(path.resolve(o.workspace)).digest("hex").slice(0, 32);
  const name = `${sandboxPrefix}user-${workspaceKey}-net${Number(policy.enabled)}-v${policy.revision}${scope ? `-run-${scope.id}` : ""}`;
  let c = containers.get(name);
  if (c?.removing) {
    await c.removing.catch(() => {});
    c = containers.get(name);
  }
  if (!c) {
    const scopedLimit = Number(process.env.A_STORAGE_MAX_RUN_CONTAINERS || 4);
    if (scope && Number.isSafeInteger(scopedLimit) && scopedLimit > 0 && [...containers.values()].filter((entry) => entry.scoped).length >= scopedLimit)
      throw new Error("服务器临时运行环境已达上限，请稍候重试");
    const ready = createContainer(name, o.workspace, info, scope?.limitMiB).catch((e: Error) => {
      throw new Error("沙箱容器启动失败：" + explainDocker(e.message));
    });
    c = { lastUsed: Date.now(), active: 0, ready, workspace: path.resolve(o.workspace), scoped: Boolean(scope) };
    containers.set(name, c);
    c.ready.catch(() => containers.delete(name));
    const allocated = c;
    scope?.onClose(async () => {
      allocated.retired = true;
      await ready.catch(() => {});
      await removeContainer(name);
    });
  }
  c.active++;
  try {
    await c.ready;
    o.signal?.throwIfAborted();
    if (scope && !scope.active) throw new Error("运行临时目录已释放");
  } catch (error) { c.active--; throw error; }
  c.lastUsed = Date.now();
  startSweeper();

  const storage = dockerRunStorage(o.script, o.temporary, Boolean(scope));
  const envArgs = Object.entries({ ...o.env, ...dockerCacheEnv, ...(scope && { HOME: "/tmp/aai-home" }) }).flatMap(([k, v]) => (v === undefined ? [] : ["-e", `${k}=${v}`]));
  const input = o.input === undefined && !o.onStdin ? [] : ["-i"];
  const proc = spawn("docker", ["exec", ...input, "-w", o.cwd, ...envArgs, name, "setsid", "-w", "bash", "-c", storage.script], {
    stdio: [input.length ? "pipe" : "ignore", "pipe", "pipe"],
  });
  const running = c;
  proc.once("close", () => {
    running.active--;
    running.lastUsed = Date.now();
  });
  let stopping: Promise<void> | undefined;
  const kill = () => stopping ??= docker(["exec", name, "bash", "-c", storage.cancel], 10_000).then(() => {}, () => {});
  const dispose = async () => {
    await stopping;
    await docker(["exec", name, "bash", "-c", storage.cleanup], 10_000)
      .catch(() => { console.warn("[sandbox] 无法回收执行临时目录，将随容器回收"); });
  };
  const publish = scope && outputs.length ? async () => {
    if (!scope.active) throw new Error("运行已结束");
    const staged = await mkdtemp(path.join(scope.directory, "publish-"));
    try {
      for (const file of outputs) {
        const source = `${dockerScratch}/${file}`;
        // docker cp 保留符号链接，服务在公布前再次核验复制结果。先确认源是临时目录内的普通文件。
        await docker(["exec", name, "bash", "-c", 'test -f "$1" && test "$(realpath -e -- "$1")" = "$1"', "aai-publish", source], 10_000);
        await docker(["cp", `${name}:${source}`, path.join(staged, file)], 30_000);
      }
      return publishRunFiles(scope, o.workspace, staged, outputs);
    } finally { await rm(staged, { recursive: true, force: true }); }
  } : undefined;
  return { proc, kill, dispose, publish };
}

/**
 * 创建工作区容器：
 *   --network none        默认断网
 *   --memory/--cpus/--pids-limit  防止吃光机器、fork 炸弹
 *   --cap-drop ALL + no-new-privileges + 非 root 用户
 *   --read-only + tmpfs /tmp   容器自己的文件系统只读，只有工作区、读写授权目录、/tmp 能写
 *   工作区挂到 /workspace；授权目录挂到“和宿主机相同的路径”，模型看到的路径就是用户说的路径
 *   授权目录里的 .ssh 之类目录用空的 tmpfs 盖住
 */
async function createContainer(name: string, workspace: string, info: SandboxInfo, scopedLimit?: number) {
  await docker(["rm", "-f", name]).catch(() => {});
  const vol = process.env.A_SANDBOX_DATA_VOLUME;
  const wsMount = (vol
    ? `type=volume,src=${vol},dst=/workspace,volume-subpath=${path.relative(process.env.A_SANDBOX_VOLUME_ROOT || DATA_DIR, workspace)}`
    : `type=bind,src=${workspace},dst=/workspace`) + (scopedLimit ? ",readonly" : "");
  const dirMounts = info.dirs.flatMap((d) => ["--mount", `type=bind,src=${d.path},dst=${d.path}${scopedLimit || d.mode === "ro" ? ",readonly" : ""}`]);
  const hostGatewayArgs = info.network && resolveDockerProxyEnv().needsHostGateway
    ? ["--add-host", "host.docker.internal:host-gateway"]
    : [];
  const base = ["--network", info.network ? "bridge" : "none", ...hostGatewayArgs, "--mount", wsMount, ...dirMounts];

  // 先用一次性容器找出授权目录里的敏感目录（A.ai 自己跑在容器里时看不到宿主机目录，只能这样找）
  let masks: string[] = [];
  if (info.dirs.length) {
    const names = SENSITIVE_DIRS.filter((s) => !s.includes("/")).flatMap((s, i) => (i ? ["-o", "-name", s] : ["-name", s]));
    const found = await docker(["run", "--rm", ...base, "--entrypoint", "find", IMAGE(), ...info.dirs.map((d) => d.path), "-maxdepth", "4", "-type", "d", "(", ...names, ")", "-prune"], 30_000).catch(() => "");
    masks = found.split("\n").filter(Boolean).flatMap((p) => ["--mount", `type=tmpfs,dst=${p}`]);
  }

  await docker([
    "run", "-d", "--name", name, "--label", sandboxLabel,
    "--memory", process.env.A_SANDBOX_MEMORY || "1g", "--cpus", process.env.A_SANDBOX_CPUS || "1", "--pids-limit", "256",
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "1000:1000",
    "--read-only", "--tmpfs", scopedLimit ? `/tmp:rw,exec,mode=1777,size=${scopedLimit}m` : dockerTemporaryMount,
    ...(scopedLimit ? ["--ipc", "none"] : []),
    ...base, ...masks,
    "-w", "/workspace", "--entrypoint", "sleep", IMAGE(), "infinity",
  ]);
}

async function removeContainer(name: string) {
  const entry = containers.get(name);
  if (entry?.removing) return entry.removing;
  const removal = docker(["rm", "-f", name]).catch((error) => {
    if (!/No such container/i.test(error.message)) throw error;
  }).then(() => { containers.delete(name); });
  if (entry) entry.removing = removal;
  try { await removal; } finally { if (entry) entry.removing = undefined; }
}

export async function closeEvaluationSandboxes() {
  if (process.env.A_SANDBOX_CLEANUP_ON_CLOSE !== "1") return;
  await Promise.allSettled([...containers.keys()].map(removeContainer));
}

export function startSandboxStorage() {
  if (sandboxInfo().mode === "docker") startSweeper();
}

export async function dockerCacheUsage(roots: string[]) {
  const entries = [...containers].filter(([, entry]) => within(entry.workspace, roots));
  const sizes = await Promise.all(entries.map(async ([name, entry]) => {
    const out = await docker(["exec", name, "bash", "-c",
      'if [ -d /tmp/aai-cache ]; then du -sb /tmp/aai-cache; else printf "0 cache\\n"; fi; du -sb /tmp'], 3000).catch(() => "");
    const [cache, total] = out ? out.split("\n").map((line) => Number(line.trim().split(/\s+/)[0])) : [];
    return Number.isFinite(cache) && Number.isFinite(total) ? { cache, scratch: entry.scoped ? Math.max(0, total - cache) : 0 } : null;
  }));
  return { containers: entries.length, bytes: sizes.some((size) => size === null) ? null : sizes.reduce((sum, size) => sum + (size?.cache ?? 0), 0),
    scratchBytes: sizes.some((size) => size === null) ? null : sizes.reduce((sum, size) => sum + (size?.scratch ?? 0), 0) };
}

export async function clearDockerCache(roots: string[]) {
  const idle = [...containers].filter(([, entry]) => within(entry.workspace, roots) && !entry.scoped && !entry.active && !entry.removing);
  const results = await Promise.allSettled(idle.map(([name]) => removeContainer(name)));
  return { removed: results.filter((result) => result.status === "fulfilled").length,
    failed: results.filter((result) => result.status === "rejected").length };
}

/** 空闲时可回收容器，对话工作区及部署记录由持久卷提供。 */
function startSweeper() {
  if (sweeper) return;
  sweeper = setInterval(() => {
    for (const [name, entry] of containers) {
      if (entry.retired && !entry.removing) void removeContainer(name).catch(() => {});
    }
    const idle = [...containers].filter(([, c]) => !c.active && !c.scoped && !c.removing).sort((a, b) => b[1].lastUsed - a[1].lastUsed);
    idle.forEach(([name, c], index) => {
      // 先按空闲时间回收。并发工作区较多时，优先保留最近使用的 16 个空闲缓存容器。
      if (index >= 16 || Date.now() - c.lastUsed > IDLE_MS) void removeContainer(name).catch(() => {});
    });
  }, 60_000);
  sweeper.unref();
  // 服务重启前留下的沙箱容器（不在 containers 里）也清掉
  docker(["ps", "-a", "--filter", `label=${sandboxLabel}`, "--format", "{{.Names}}"])
    .then((out) => out.split("\n").filter((n) => n && !containers.has(n)).forEach((n) => docker(["rm", "-f", n]).catch(() => {})))
    .catch(() => {});
  docker(["ps", "-a", "--filter", `label=${sandboxLabel}.task`, "--format", "{{.Names}}"])
    .then((out) => out.split("\n").filter((name) => name && !isolatedContainers.has(name)).forEach((name) => docker(["rm", "-f", name]).catch(() => {})))
    .catch(() => {});
}

/* ---------------- 给模型的说明 ---------------- */

/** 接在系统提示词后面：告诉模型能访问哪些本机目录、怎么查得准 */
export function sandboxPrompt(): string {
  const info = sandboxInfo();
  const net = info.mode === "local" ? "- 当前是未隔离的本机环境，不能依赖沙箱阻止联网。" : info.network
    ? "- run_command / run_python 可以联网（已自动透传宿主机 HTTP(S) 代理）。宿主联网工具（web_search / web_fetch / download_file / http_request）也可用。"
    : "- run_command / run_python 当前在断网沙箱里运行（pip install、curl、requests 等无法直连外网），但**宿主联网工具仍完全可用**：查网页请直接使用 web_search / web_fetch，下载文件用 download_file，调接口用 http_request，不要因沙箱断网而放弃联网查询。";
  const parts = ["## 运行环境", net, "- 沙箱：" + info.mode + "。"];
  if (info.mode === "docker" && currentRunScope()) {
    parts.push("- 默认在本轮临时目录 /tmp/aai-scratch 执行，/workspace 只读。相对 cwd 从 /workspace 解析。成品放临时根目录并通过前台 outputs 交付。",
      currentRunScope()?.projectWrite ? "- 已绑定项目，可显式 temporary:false 修改本对话持久工作区。" : "- 当前会话只允许临时执行。",
      "- 临时后台用 mode:background，可选 tty:true。用 read_terminal 等待、write_stdin 输入、stop_terminal 停止。进程仅活到本轮结束。");
  } else parts.push("- 当前仅支持前台命令。文件工具路径相对工作区，终端省略 cwd 时注意上次返回的目录。");
  if (info.dirs.length) {
    const list = info.dirs.map((d) => `- ${d.path}（${d.mode === "ro" ? "只读" : "可读写"}）`).join("\n");
    parts.push(
      "",
      "## 本机文件访问",
      "用户授权你访问下面这些本机目录（路径就是用户电脑上的真实路径）。文件工具（list_files、glob、grep、read_file、read_document…）和 run_command 都能用：",
      list,
      "- 除此之外只能访问工作区，其他目录、密钥和 .env 文件都会被拒绝，不要尝试绕过。",
      "- 查找文件先缩小范围再看内容：glob 按文件名找（例：pattern=*合同*.pdf，path=授权目录），grep 按内容找；PDF/Word/Excel/PPT 用 read_document 读。",
      "- 回答要给出完整路径和你实际看到的内容。没找到就说明查过哪些目录、用了什么条件，不要猜。",
      "- 只读目录不能修改；需要改的话先用 file_op 复制到工作区再处理。",
    );
  }
  return parts.join("\n");
}

/* ---------------- 运行一段脚本（run_command / run_python 共用） ---------------- */

export interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  outputs?: string[];
}

/**
 * 在沙箱里跑 bash 脚本，输出通过 onData 实时交给调用方。
 * 超时 / 用户点停止：结束整组进程。命令里用 & 留下的后台进程会一直占着输出管道（close 事件不来），
 * 所以 bash 退出后最多再等 300ms，然后把整组结束。
 */
export async function runInSandbox(
  o: ExecOptions & { timeoutMs: number; onData(stream: "out" | "err", text: string): void },
): Promise<RunResult> {
  o.signal?.throwIfAborted();
  if (o.outputs?.length && (!o.temporary || sandboxInfo().mode !== "docker")) throw new Error("交付参数只能用于服务器 Docker 临时执行");
  if (sandboxInfo().mode !== "docker") return runProcess(o);
  if (o.background) {
    if (!o.temporary || !currentRunScope()?.active) throw new Error("后台执行需要有效的临时轮次");
    const slots = Number(process.env.A_TERMINAL_MAX_BACKGROUND ?? 2);
    if (backgroundRuns >= (Number.isSafeInteger(slots) && slots >= 0 ? slots : 2)) throw new Error("后台任务已达并发上限，请先检查或停止已有终端");
    backgroundRuns++;
    try { return await runProcess(o); } finally { backgroundRuns--; }
  }
  const limit = Number(process.env.A_SANDBOX_MAX_CONCURRENT ?? 0);
  if (Number.isSafeInteger(limit) && limit > 0 && activeDockerRuns >= limit) {
    throw new Error("服务器代码执行已达到并发上限，请稍后再试");
  }
  // 容器创建也占用执行名额。启动失败、取消或超时后都要释放名额。
  activeDockerRuns++;
  try {
    return await runProcess(o);
  } finally {
    activeDockerRuns--;
  }
}

async function runProcess(o: Parameters<typeof runInSandbox>[0]): Promise<RunResult> {
  const { proc, kill, dispose, publish } = await sandboxExec(o);
  let timedOut = false;
  const timer = setTimeout(() => ((timedOut = true), kill()), o.timeoutMs);
  o.signal?.addEventListener("abort", kill, { once: true });
  if (o.signal?.aborted) kill();
  // docker 模式下命令被杀时，容器里的 setsid 会多打一行“child … did not exit normally”，去掉它，按“被 SIGKILL 结束”报告
  let killedInContainer = false;
  const SETSID_NOISE = /setsid: child \d+ did not exit normally[^\n]*\n?/;
  proc.stdout!.setEncoding("utf8").on("data", (d: string) => o.onData("out", d)); // setEncoding：中文被切在两段数据之间也不会乱码
  proc.stderr!.setEncoding("utf8").on("data", (d: string) => {
    if (SETSID_NOISE.test(d)) {
      killedInContainer = true;
      d = d.replace(SETSID_NOISE, "");
    }
    if (d) o.onData("err", d);
  });
  let result: RunResult;
  try {
    result = await new Promise<RunResult>((resolve, reject) => {
      let closed = false;
      proc.on("error", (e) => reject(new Error(`无法启动：${e.message}`)));
      proc.on("close", (code, signal) => {
        closed = true;
        resolve(killedInContainer ? { code: null, signal: "SIGKILL", timedOut } : { code, signal, timedOut });
      });
      proc.on("exit", (code, signal) =>
        setTimeout(() => {
          if (closed) return;
          kill();
          resolve({ code, signal, timedOut });
        }, 300).unref(),
      );
      if (proc.stdin && o.onStdin) {
        proc.stdin.on("error", () => { /* 写入者通过 write 回调取得错误 */ });
        o.onStdin(proc.stdin);
      } else if (proc.stdin && o.input !== undefined) {
        proc.stdin.on("error", () => { /* 容器进程先退出时，以退出结果为准。 */ });
        proc.stdin.end(o.input);
      }
    });
  } finally {
    clearTimeout(timer);
    o.signal?.removeEventListener("abort", kill);
    await dispose?.(); // Docker 在返回前回收后台进程和本次临时目录
  }
  if (publish && result.code === 0 && !result.timedOut && !o.signal?.aborted) result.outputs = await publish();
  return result;
}
