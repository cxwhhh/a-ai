import path from "node:path";
import { hashFileBytes } from "../../workspace/src/file-fingerprint";
import type { ToolCall } from "../../llm/src/types";
import type { Feedback, StoredMessage } from "../../protocol/src/lib/shared";

/** 自动反馈消息的开头。模型和 mock 都靠它认出“这是 agent 发的，不是用户打的字” */
export const FEEDBACK_TAG = "【A.ai 自动检查】";

const TAIL = 1500;

interface Run {
  ok: boolean;
  /** 报错信息（stderr 末尾 / 超时 / 启动失败） */
  error: string;
  /** 已经因为这次失败发过反馈了：模型看完反馈后选择不再运行，就尊重它的判断 */
  flagged: boolean;
}

export interface UnverifiedEntry {
  displayPath: string;
  canonicalPath: string;
  contentHash: string | null;
  inlineCode?: string;
  writtenByCallId: string;
}

export interface VerificationEvidence {
  targetPath: string;
  verifiedHash: string | null;
  verifierCallId: string;
  commandOrTool: string;
  cwd: string;
  scope: "exact-path" | "inline-code" | "test-suite";
  verifiedAt: number;
}

export interface VerificationDeps {
  normalizePath?: (p: string, cwd?: string) => string;
  /** 真实工作区的文件不可读时返回 null，此时不得宣称核验成功。 */
  hashFile?: (canonicalPath: string) => string | null;
}

export interface VerificationSnapshot {
  readonly verified: readonly Readonly<VerificationEvidence>[];
  readonly unverified: readonly string[];
  readonly pending: readonly string[];
}

type Versions = Map<string, UnverifiedEntry>;
type Execution = { command: string; cwd: string; versions: Versions; callId: string };

/** 只识别单条解释器调用。输出文本、脚本参数、复合命令和 Python 字符串不是执行证据。 */
function pythonTargets(command: string) {
  if (/[;&|\n\r`$<>]/.test(command)) return;
  const words = command.trim().match(/"[^"]*"|'[^']*'|[^\s'"]+/g);
  if (!words || words.join(" ") !== command.trim().replace(/\s+/g, " ")) return;
  const args = words.map(w => /^['"]/.test(w) ? w.slice(1, -1) : w);
  if (args.some(arg => !arg || arg.trim() !== arg)) return;
  const program = args.shift();
  if (/^python(?:3(?:\.\d+)?)?$/.test(program ?? "")) {
    while (/^-(?:[BEOIsSuqv]+|Xdev)$/.test(args[0])) args.shift();
    if (args[0] === "-m" && args[1] === "pytest") args.splice(0, 2);
    else {
      if (args[0] === "--") args.shift();
      if (!args[0] || args[0].startsWith("-") || !/\.py$/i.test(args[0])) return;
      return { suite: false, paths: [args[0]] };
    }
  } else if (program !== "pytest") return;
  // 不从筛选、收集或带值的未知选项猜测覆盖范围。
  if (args.some(arg => arg.startsWith("-") && !/^-(?:[qvsx]+|-disable-warnings)$/.test(arg))) return;
  const paths = args.filter(arg => !arg.startsWith("-"));
  return { suite: true, paths: paths.length ? paths : ["."] };
}

/**
 * 反馈闭环的“裁判”：写 → 运行 → 看报错 → 修改，直到运行通过才交付。
 *
 * ReAct 循环本身已经会把工具结果发回模型，但模型可能看到报错后仍然直接说“完成了”，
 * 或者写了代码根本没运行。Verifier 在模型“想交付”（不再调用工具）的那一刻做检查：
 *
 *   最近一次 run_python 失败，或终端里
 *   跑 Python / 测试的命令失败        → 把报错发回去，要求修复后重新运行（retry）
 *   写了或改了 .py 文件 / Python 代码产出，
 *   之后没有成功运行过                → 要求运行验证一次（unverified，只提醒一次）
 *   都没问题                          → 放行，交付给用户
 *
 * 最多 maxRounds 轮，用完就放行：模型最后的回答里要如实说明没通过的部分（提示词里有要求）。
 * 它只看工具调用和结果，不调用模型，也不碰数据库，所以很容易单独测试。
 */
export class Verifier {
  private lastRun: Run | null = null;
  private checks = new Map<string, Run>();
  private pending = new Map<string, Execution>();
  private starting = new Map<string, Versions>();
  private entries: Versions = new Map();
  private unverified: Versions = new Map();
  private evidences = new Map<string, VerificationEvidence>();
  private passed = new Map<string, { callId: string; cwd: string; at: number }>();
  private nudged = false;
  rounds = 0;

  constructor(readonly maxRounds: number, private readonly deps: VerificationDeps = {}) {}

  private path(raw: string, cwd = ".") {
    if (this.deps.normalizePath) return this.deps.normalizePath(raw, cwd);
    const p = raw.replace(/\\/g, "/");
    return path.posix.normalize(path.posix.isAbsolute(p) ? p : path.posix.join(cwd, p)).replace(/\/$/, "") || ".";
  }

  /** 外部编辑也会让旧证据失效。重新读取的版本不能沿用之前的内联正文。 */
  private refresh() {
    if (!this.deps.hashFile) return;
    for (const [key, entry] of this.entries) {
      if (key.startsWith("\0artifact:")) continue;
      const contentHash = this.deps.hashFile(key);
      if (contentHash === entry.contentHash) continue;
      this.mark({ ...entry, contentHash, inlineCode: undefined });
    }
  }

  private mark(entry: UnverifiedEntry) {
    const key = entry.canonicalPath;
    this.entries.set(key, entry);
    this.unverified.set(key, entry);
    this.evidences.delete(key);
    this.nudged = false;
  }

  /** 在派发前保存版本引用。后台进程晚到的成功回执只能证明当时的版本。 */
  begin(call: ToolCall) {
    if (call.name !== "run_command" && call.name !== "run_python") return;
    this.refresh();
    this.starting.set(call.id, new Map(this.entries));
  }

  private verify(entry: UnverifiedEntry, callId: string, commandOrTool: string, cwd: string,
    scope: VerificationEvidence["scope"], at = Date.now()) {
    const key = entry.canonicalPath;
    if (this.entries.get(key) !== entry || (this.deps.hashFile && entry.contentHash === null)) return;
    this.unverified.delete(key);
    this.evidences.set(key, { targetPath: key, verifiedHash: entry.contentHash,
      verifierCallId: callId, commandOrTool, cwd, scope, verifiedAt: at });
  }

  private track(displayPath: string, call: ToolCall, content?: string, snapshotOnly = false) {
    // 无落盘回执的产出没有文件身份。标题即使看似路径，也不能用来读取或证明同名文件。
    const key = snapshotOnly
      ? `\0artifact:${displayPath}` : this.path(displayPath);
    const contentHash = snapshotOnly ? null : this.deps.hashFile?.(key) ?? null;
    const previous = this.entries.get(key);
    if (contentHash !== null && previous?.contentHash === contentHash && this.evidences.has(key)) return;
    // 只有与实际写入字节相符的完整正文才能用内联运行证明。编辑片段不代表文件全文。
    const inlineCode = content && (!this.deps.hashFile || hashFileBytes(Buffer.from(content)) === contentHash) ? content : undefined;
    const entry = { canonicalPath: key, displayPath, contentHash, inlineCode, writtenByCallId: call.id };
    this.mark(entry);
    const passed = inlineCode && this.passed.get(hashFileBytes(Buffer.from(inlineCode)));
    if (passed) this.verify(entry, passed.callId, "run_python", passed.cwd, "inline-code", passed.at);
  }

  private verifyCommand({ command, cwd, versions, callId }: Execution) {
    const parsed = pythonTargets(command);
    if (!parsed) return;
    const targets = parsed.paths.map(p => this.path(p, cwd));
    this.refresh();
    for (const [key, entry] of versions) {
      if (!/\.py$/i.test(key)) continue;
      const matches = targets.some(p => key === p || (parsed.suite &&
        (p === "." ? !key.startsWith("../") && !path.posix.isAbsolute(key) : key.startsWith(p + "/")) &&
        /^(?:test_.*|.*_test)\.py$/.test(path.posix.basename(key))));
      if (matches) this.verify(entry, callId, command, cwd, parsed.suite ? "test-suite" : "exact-path");
    }
  }

  /** 返回独立副本。pending 保存终端 ID，未核验列表使用原始显示路径。 */
  snapshot(): VerificationSnapshot {
    this.refresh();
    return {
      verified: [...this.evidences.values()].map(v => ({ ...v })),
      unverified: [...this.unverified.values()].map(v => v.displayPath),
      pending: [...this.pending.keys()],
    } as const;
  }

  /** 可选 file 是执行器实际登记的产出路径，不能由标题猜测生成。 */
  observe(call: ToolCall, result: StoredMessage, file?: string) {
    const args = parseArgs(call.arguments);
    const versions = this.starting.get(call.id);
    this.starting.delete(call.id);
    const successful = !result.isError && (!result.status || result.status === "ok");
    if (call.name === "run_python") {
      const code = String(args.code ?? "");
      const r = result.isError ? null : parseArgs(result.content);
      const ok = successful && !!r && r.exitCode === 0 && !r.timedOut && !r.denied;
      this.lastRun = {
        ok, flagged: false,
        error: result.isError ? result.content : r?.timedOut ? "运行超时，请检查死循环和输入等待"
          : `退出码 ${r?.exitCode}\n${String(r?.stderr ?? "").slice(-TAIL)}`,
      };
      if (ok && code.trim()) {
        const cwd = String(r.ranIn ?? args.cwd ?? ".");
        this.passed.set(hashFileBytes(Buffer.from(code)), { callId: call.id, cwd, at: Date.now() });
        const start = versions ?? new Map(this.entries);
        this.refresh();
        for (const entry of start.values()) {
          if (entry.inlineCode === code) this.verify(entry, call.id, "run_python", cwd, "inline-code");
        }
      }
    } else if (["run_command", "read_terminal", "write_stdin", "stop_terminal"].includes(call.name)) {
      const r = result.isError ? null : parseArgs(result.content);
      const id = String(r?.terminal_id ?? "");
      // 分页失败、输入被拒或停止请求失败都不能证明底层进程已经退出。
      // 只消费本次请求对应的终态，保留 pending 供后续 read_terminal 继续核验。
      if (call.name !== "run_command") {
        if (!r || !id || id !== args.terminal_id || !this.pending.has(id)) return;
        if (call.name === "stop_terminal" && (!r.stopped || r.final_status !== r.status)) return;
        if (!["completed", "failed", "timeout", "cancelled"].includes(String(r.status))) return;
        if (r.status === "completed" && typeof r.exitCode !== "number") return;
      }
      if (r?.denied || result.status === "denied") return;
      const execution = call.name === "run_command" ? {
        command: String(args.command ?? ""), cwd: String(r?.ranIn ?? args.cwd ?? "."),
        callId: call.id, versions: versions ?? new Map(this.entries),
      } : this.pending.get(id);
      if (!execution || (!RUNS_CODE.test(execution.command) && !pythonTargets(execution.command))) return;
      const cmd = execution.command;
      if (r?.status === "running" && id) { this.pending.set(id, execution); return; }
      if (id) this.pending.delete(id);
      if (r?.status === "cancelled") return;
      const ok = successful && !!r && r.exitCode === 0 && !r.timedOut && (!id || r.status === "completed");
      execution.cwd = String(r?.ranIn ?? execution.cwd);
      const key = JSON.stringify([execution.cwd, cmd]);
      if (ok) {
        this.checks.delete(key);
        this.verifyCommand(execution);
      } else {
        const detail = result.isError ? result.content : r?.timedOut ? "命令超时" :
          `退出码 ${r?.exitCode} · ${r?.error_kind ?? "执行失败"}\n${String(r?.error ?? r?.error_excerpt ?? r?.output ?? "").slice(-TAIL)}`;
        this.checks.set(key, { ok: false, flagged: false, error: `${cmd.slice(0, 180)}\n${detail}` });
      }
    } else if (successful && (call.name === "write_file" || call.name === "edit_file") && /\.py$/i.test(String(args.path ?? ""))) {
      this.track(String(args.path), call, call.name === "write_file" ? String(args.content ?? "") : undefined);
    } else if (successful && call.name === "create_artifact" && args.kind === "code" && /^py(thon)?$/i.test(String(args.language ?? ""))) {
      this.track(file ?? String(args.title ?? "代码"), call, String(args.content ?? ""), !file);
    }
  }

  /**
   * 模型想交付时调用。返回 null = 放行；否则返回要发回给模型的反馈。
   */
  check(): {
    content: string;
    feedback: Feedback
  } | null {
    this.refresh();
    if (this.rounds >= this.maxRounds) return null;
    const run = [...this.checks.values()].find(item => !item.flagged) ?? this.lastRun;
    if (this.pending.size) {
      this.rounds++;
      return {
        feedback: { kind: "retry", round: this.rounds, max: this.maxRounds, summary: "后台验证尚未取得退出状态" },
        content: FEEDBACK_TAG + "请用 read_terminal 等待后台验证完成，不能把启动当作通过。终端：" + [...this.pending.keys()].join("、"),
      };
    }
    const lastChance = this.rounds + 1 >= this.maxRounds;
    const footer = lastChance
      ? "\n这是最后一次自动修复机会：如果还是无法通过，请在回答里如实说明哪里没通过、原因和建议，不要说“已完成”。"
      : "";

    if (run && !run.ok && !run.flagged) {
      run.flagged = true;
      this.rounds++;
      return {
        feedback: {
          kind: "retry",
          round: this.rounds,
          max: this.maxRounds,
          summary: `运行失败，已把报错发回模型修复（第 ${this.rounds}/${this.maxRounds} 轮）`
        },
        content:
          `${FEEDBACK_TAG}有一项运行验证尚未通过。\n` +
          "```\n" + run.error.trim() + "\n```\n" +
          "请先定位原因，允许修改时修复后复跑同一项检查。缺少权限、用户只要求诊断或无法复测时直接报告阻塞，不得绕过限制。" +
          "如果这个报错正是用户想要的（例如演示报错），直接说明即可。" +
          footer,
      };
    }

    if (this.unverified.size && !this.nudged) {
      this.nudged = true;
      this.rounds++;
      const names = [...this.unverified.values()].map(e => e.displayPath).join("、");
      return {
        feedback: {
          kind: "unverified",
          round: this.rounds,
          max: this.maxRounds,
          summary: `写了代码但没运行，已要求模型验证：${names}`
        },
        content:
          `${FEEDBACK_TAG}你写了 Python 代码（${names}），但还没有运行验证过。` +
          "请用 run_python 或 run_command 实际运行一次（需要文件就读工作区里的文件；需要用户输入或联网的部分，用示例数据代替），确认没有报错再回答。" +
          "如果确实无法在这里运行（例如需要图形界面、硬件或密钥），直接说明原因即可。" +
          footer,
      };
    }
    return null;
  }
}

/** 步数用完时发给模型的话：不能再调用工具，根据已有结果直接总结 */
export function limitFeedback(maxSteps: number): {
  content: string;
  feedback: Feedback
} {
  return {
    feedback: {
      kind: "limit",
      summary: `已达到 ${maxSteps} 步上限，要求模型直接总结`
    },
    content:
      `${FEEDBACK_TAG}本轮已达到步数上限（${maxSteps} 步），不能再调用工具。` +
      "请根据目前已有的结果直接给出最终回答；没完成或没验证通过的部分要如实说明，并给出下一步建议。",
  };
}

function parseArgs(s: string): Record<string, unknown> {
  try {
    const v = JSON.parse(s || "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

/** 仅识别实际执行位置，避免 echo "npm test"、环境查询或安装依赖触发修复。 */
const RUNS_CODE = /(?:^|[;&|\n])\s*(?:python3?(?!\s+(?:-V|--version|-m\s+(?:pip|venv))\b)|pytest|node(?!\s+(?:-v|--version)\b)|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|build|typecheck|lint)|(?:npx\s+)?(?:tsc|vite\s+build|vitest)|cargo\s+(?:test|build|check)|go\s+(?:test|build)|(?:mvn|gradle|\S*gradlew)\s+(?:test|build|verify|package)|make|cmake\s+--build|ctest|(?:ba)?sh\s+(?:-n\s+)?\S+\.sh)(?=\s|$|[;&|])/;
