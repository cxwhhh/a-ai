import { randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import type { Writable } from "node:stream";
import { currentRunScope, type RunScope } from "../../storage-manager/src/index";
import { checkCommand, runInSandbox, type ExecOptions, type RunResult } from "../../sandbox/src/sandbox";
import { networkPolicy, onNetworkChange } from "../../sandbox/src/sandbox-network";
import { audit } from "../../telemetry/src/audit";
import type { ToolContext, ToolResult } from "../../tool-runtime/src/types";
import { TerminalOutput, diagnose, recoveryHint, type Page } from "./output";
import { classify } from "./policy";
import { quote } from "./directory";

type Log = Pick<Parameters<typeof audit>[0], "userId" | "sessionId" | "tool" | "command" | "cwd" | "sandbox">;
type Terminal = {
  id: string; log: Log; tty: boolean; started: number; revision: number;
  // Docker CLI 的 stdin 可能先于容器内 PTY 建立。收到子进程回执后才允许写入。
  output: TerminalOutput; controller: AbortController; input?: Writable; ptyReady: boolean;
  done: Promise<void>; result?: RunResult; error?: string; duration?: number;
  stored?: ReturnType<TerminalOutput["save"]>;
};

// 使用实际的 RunScope 对象作为归属，不能凭会话号重连其他轮次的进程。
// 网页请求没有模型轮次的异步上下文。此索引仅用于用户查看、停止，按账号与对话再次匹配，不允许写入。
const active = new Map<string, Terminal>();
const rounds = new WeakMap<RunScope, Map<string, Terminal>>();
function owner(ctx: ToolContext) {
  const scope = currentRunScope();
  if (!scope?.active || !ctx.userId || scope.owner !== ctx.userId || ctx.isolatedCommand)
    throw new Error("只能操作本人当前 Docker 临时轮次中的终端");
  return scope;
}

function lookup(ctx: ToolContext, id: string) {
  const term = rounds.get(owner(ctx))?.get(id);
  if (!term || term.log.sessionId !== ctx.sessionId) throw new Error("当前会话没有该终端或已释放");
  return term;
}

function inputReady(t: Terminal) {
  return t.ptyReady && !!t.input?.writable && !t.result && !t.controller.signal.aborted;
}

function snapshot(t: Terminal) {
  const r = t.result;
  const status = !r ? "running" : t.controller.signal.aborted ? "cancelled" : r.timedOut ? "timeout" : r.code === 0 ? "completed" : "failed";
  const evidence = status === "failed" ? t.output.evidence() : undefined;
  const kind = t.error ? "sandbox_error" : r && status !== "cancelled"
    ? diagnose(t.log.command, r.code, r.timedOut, (evidence ?? "") + t.output.text(), networkPolicy().enabled) : undefined;
  return { terminal_id: t.id, status, error_excerpt: evidence, tty: t.tty, ranIn: t.log.cwd, exitCode: r?.code ?? null,
    input_ready: inputReady(t), timedOut: !!r?.timedOut, signal: r?.signal, duration_ms: t.duration ?? Date.now() - t.started,
    ...t.stored, error: t.error, error_kind: kind, note: recoveryHint(kind) };
}

/** 等待预算只决定何时给 Agent 返回快照，不能改变进程超时或重新启动命令。 */
async function report(t: Terminal, wait: number, options?: Page): Promise<ToolResult> {
  // 带搜索词的长轮询只等待匹配、退出或本次预算用完。限制扫描频率并保留跨输出片段的匹配。
  if (options?.search && wait > 0 && !t.result) {
    const until = Date.now() + Math.min(wait, 10_000);
    let cursor = options.cursor ?? 0;
    while (!t.result && Date.now() < until) {
      const current = t.output.page({ ...options, cursor });
      if (current.found || current.log_dropped_chars) break;
      cursor = Math.max(cursor, current.next_cursor - options.search.length + 1);
      await new Promise(resolve => setTimeout(resolve, Math.min(100, until - Date.now())));
    }
  } else if (!t.result && wait > 0) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([t.done, new Promise(resolve => { timer = setTimeout(resolve, Math.min(wait, 10_000)); })]);
    } finally { clearTimeout(timer); }
  }
  const state = snapshot(t);
  const page = options ? t.output.page(options) : { output: t.output.text(), truncated: t.output.dropped > 0, next_cursor: t.output.dropped ? 0 : t.output.total };
  return { content: JSON.stringify({ ...state, ...page, output: stripVTControlCharacters(page.output) }) };
}

/** 背景服务与前台命令复用隔离容器。终端只能活到本轮结束，退出后保留有限数量的结果快照。 */
export async function startTerminal(ctx: ToolContext, opts: ExecOptions & { timeoutMs: number }, log: Log, tty: boolean, wait = 1000) {
  const scope = owner(ctx);
  const pool = rounds.get(scope) ?? new Map<string, Terminal>();
  if (!rounds.has(scope)) {
    rounds.set(scope, pool);
    scope.onClose(async () => {
      for (const t of pool.values()) if (!t.result) t.controller.abort();
      await Promise.allSettled([...pool.values()].map(t => t.done));
      pool.clear();
    });
  }
  // 项目内允许多个并发工作线程同时使用后台终端；非项目普通对话维持原保守上限。
  const maxActive = ctx.projectId ? 6 : 2;
  const maxPool = ctx.projectId ? 16 : 8;
  if ([...pool.values()].filter(t => !t.result).length >= maxActive) throw new Error(`本轮已有 ${maxActive} 个后台终端，先停止一个再运行`);
  if (pool.size >= maxPool) {
    const old = [...pool.values()].find(t => t.result);
    if (old) pool.delete(old.id);
  }
  const policy = networkPolicy();
  const t: Terminal = { id: randomUUID(), log, tty, ptyReady: false, revision: policy.revision, started: Date.now(),
    controller: new AbortController(), output: new TerminalOutput(), done: Promise.resolve() };
  pool.set(t.id, t);
  active.set(t.id, t);
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, t.controller.signal]) : t.controller.signal;
  // 旧容器的网络不能热切换。后台程序立即停止，下一次调用由沙箱分配新策略容器。
  const unsubscribe = onNetworkChange(() => t.controller.abort());
  // Docker CLI 的调用端没有 TTY。让容器内 util-linux script 分配 PTY，并透传实际程序的退出码。
  const marker = "AAI_PTY_READY_" + t.id;
  const inner = `[[ -t 0 ]] || { echo AAI_PTY_UNAVAILABLE >&2; exit 125; }\nprintf %s ${marker}\n${opts.script}`;
  const script = tty ? `exec /usr/bin/script -qefc ${quote("/bin/bash -c " + quote(inner))} /dev/null` : opts.script;
  let prefix = "";
  t.done = runInSandbox({ ...opts, script, background: true, signal,
    ...(tty && { onStdin(input: Writable) { t.input = input; } }),
    onData(stream, text) {
      if (!tty || t.ptyReady || stream !== "out") return t.output.push(text);
      // 管道一次读取不保证是一条完整回执。只保留可能属于标记的后缀，避免污染日志与分页游标。
      const chunk = prefix + text;
      const index = chunk.indexOf(marker);
      if (index >= 0) {
        prefix = "";
        t.ptyReady = true;
        return t.output.push(chunk.slice(0, index) + chunk.slice(index + marker.length));
      }
      let keep = Math.min(chunk.length, marker.length - 1);
      while (keep && !chunk.endsWith(marker.slice(0, keep))) keep--;
      prefix = chunk.slice(chunk.length - keep);
      t.output.push(chunk.slice(0, chunk.length - keep));
    },
  }).then(r => { t.result = r; }, error => {
    t.error = error instanceof Error ? error.message : String(error);
    t.result = { code: null, signal: null, timedOut: false };
  }).then(() => {
    if (prefix) t.output.push(prefix);
    t.duration = Date.now() - t.started;
    unsubscribe();
    active.delete(t.id);
    if (signal.aborted) t.controller.abort();
    t.stored = t.output.save(ctx, { id: t.id, status: snapshot(t).status });
    t.input?.destroy();
    audit({ ...log, decision: "allowed", durationMs: t.duration, exitCode: t.result!.code, timedOut: t.result!.timedOut,
      outputChars: t.output.total, reason: `终端 ${t.id} · ${signal.aborted ? "已取消" : t.error ?? "已退出"}` });
  });
  return report(t, wait);
}

export function list(ctx: ToolContext) {
  return [...(rounds.get(owner(ctx))?.values() ?? [])].filter(t => t.log.sessionId === ctx.sessionId).map(snapshot);
}

function validateWait(wait: number) {
  if (!Number.isInteger(wait) || wait < 0 || wait > 10_000) throw new Error("wait_ms 须为 0～10000 的整数");
}

export function read(ctx: ToolContext, id: string, options: Page, wait = 0) {
  validateWait(wait);
  return report(lookup(ctx, id), wait, options);
}

export async function write(ctx: ToolContext, id: string, chars: string, wait = 500) {
  validateWait(wait);
  const t = lookup(ctx, id);
  if (!t.tty || t.result || t.controller.signal.aborted) throw new Error("终端已失效或未启用 tty");
  if (!inputReady(t) || !t.input) throw new Error("输入通道还未就绪，请用 read_terminal 检查 input_ready");
  if (!chars || chars.length > 4096 || /[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f]/.test(chars))
    throw new Error("请输入 1～4096 个普通字符，可含换行。停止程序请用 stop_terminal");
  // 交互输入同样可能执行命令。审批展示原文，审计另记长度和目标，不再复制输入正文。
  const entry = { ...t.log, tool: "write_stdin", command: `终端 ${id} · ${chars.length} 字符` };
  const denied = classify(chars.trim()).deny ?? checkCommand(chars, "/workspace", "/tmp/aai-scratch");
  if (denied) {
    audit({ ...entry, decision: "blocked", reason: denied });
    throw new Error("不允许输入：" + denied);
  }
  const allowed = await ctx.confirm?.({ command: JSON.stringify(chars), reason: `向终端 ${id} 输入，可能执行新命令或修改文件`, readonly: false });
  if (!allowed) {
    audit({ ...entry, decision: "denied", reason: "输入未获批准" });
    return { content: JSON.stringify({ denied: true, terminal_id: id }) };
  }
  ctx.signal?.throwIfAborted();
  if (!owner(ctx).active || !inputReady(t) || t.revision !== networkPolicy().revision)
    throw new Error("终端已失效或联网策略已变化，请停止旧终端");
  const cursor = t.output.total;
  const input = t.input;
  await new Promise<void>((resolve, reject) => input.write(chars, error => error ? reject(error) : resolve()));
  audit({ ...entry, decision: "allowed" });
  return report(t, wait, { cursor });
}

export async function stop(ctx: ToolContext, id: string) {
  const term = lookup(ctx, id);
  await stopProcess(term, "工具");
  // 停止请求可能晚于自然退出。保留真实终态和退出码，供验证器区分失败与取消。
  const state = snapshot(term);
  return { content: JSON.stringify({ ...state, stopped: true, final_status: state.status }) };
}

async function stopProcess(term: Terminal, source: string) {
  if (!term.result && !term.controller.signal.aborted) {
    audit({ ...term.log, tool: "stop_terminal", command: `${source}请求停止终端 ${term.id}`, decision: "allowed" });
    term.controller.abort();
  }
  await term.done;
}

/** 工具栏不需要命令正文和输入内容，列表只返回属于本会话的活动进程摘要。 */
export function activeTerminals(userId: string, sessionId: string) {
  return [...active.values()].filter(t => t.log.userId === userId && t.log.sessionId === sessionId)
    .map(t => ({ id: t.id, cwd: t.log.cwd, tty: t.tty, started: t.started, stopping: t.controller.signal.aborted }));
}

/** HTTP 只能操作属于自己对话的指定终端。已退出的记录由授权日志查询负责。 */
export function userTerminal(userId: string, sessionId: string, id: string) {
  const t = active.get(id);
  if (!t || t.log.userId !== userId || t.log.sessionId !== sessionId) return;
  return {
    page: (options: Page) => ({ ...t.output.page(options), final_status: "running" }),
    stop: () => stopProcess(t, "用户"),
  };
}
