import type { ToolCall } from "../../llm/src/types";
import type { StoredMessage } from "../../protocol/src/lib/shared";
import { FEEDBACK_TAG } from "../../verifier/src/verify";

/**
 * 防止“同一个错误反复撞”：模型看到报错后，常常原样再调一次，或者换个无关紧要的写法再撞同一堵墙
 * （路径不对、断网、没权限、文件不存在…），过程里就是一长串红色的失败，步数也被耗光。
 *
 * 两条规则，按一次 agent 运行（一轮对话）计数：
 *   1. 完全相同的调用（同一工具 + 同样的参数）已经失败 2 次 → 第 3 次直接拦下，不再执行
 *   2. 同一工具的“同一类错误”（报错第一行去掉数字、路径、引号里的内容后相同）
 *        第 2 次：在结果后面提醒“别再用同样的方式重试”
 *        第 3 次起：要求停止这种做法；缺条件（权限、网络、文件）时用 ask_user 告诉用户
 * 工具异常和终端非零退出都计数。结构化结果不能追加散文，否则验证器和前端会失去退出码。
 * 它和 Verifier 一样只看调用和结果，不碰数据库，方便单独测试。
 */
const DELEGATION_TOOLS = new Set(["delegate_tasks", "research"]);
const MAX_DELEGATION_CONSECUTIVE_FAILURES = 4;

export class CallGuard {
  private failedCalls = new Map<string, {
    n: number;
    error: string
  }>();
  private denied = new Set<string>();
  private kinds = new Map<string, number>();
  /** 委派工具常因微调参数绕过精确签名去重；按工具名累计连续失败/拒绝次数，触顶后熔断回退主循环。 */
  private delegationFailures = new Map<string, { n: number; error: string }>();

  /** 连续失败后从后续模型请求撤下该工具，管理已启动任务的入口不受影响。 */
  disabled(name: string) {
    return (this.delegationFailures.get(name)?.n ?? 0) >= MAX_DELEGATION_CONSECUTIVE_FAILURES;
  }

  /** 执行前返回拦截原因，null 表示放行。 */
  before(call: ToolCall): string | null {
    if (this.denied.has(signature(call))) return FEEDBACK_TAG + "用户已拒绝该操作，不能重试。";
    const f = this.failedCalls.get(signature(call));
    if (f && f.n >= 2) {
      return (
        `${FEEDBACK_TAG}这个调用（${call.name}，参数完全相同）已经失败 ${f.n} 次，这次没有执行。上次的错误：${firstLine(f.error)}\n` +
        "请换一种方法：改参数、换工具，或者先查清原因（例如用 list_files / glob 确认路径）。如果是缺少权限、网络或文件，用 ask_user 告诉用户需要什么。"
      );
    }
    if (DELEGATION_TOOLS.has(call.name)) {
      const d = this.delegationFailures.get(call.name);
      if (d && d.n >= MAX_DELEGATION_CONSECUTIVE_FAILURES) {
        return (
          `${FEEDBACK_TAG}${call.name} 已连续 ${d.n} 次因分工或权限校验失败（最近错误：${firstLine(d.error)}），本次不再重试。` +
          `请停止反复调用 ${call.name}，改由主循环工具直接分步完成任务，或在确实缺少条件时用 ask_user 向用户确认。`
        );
      }
    }
    return null;
  }

  /** 执行后：记下失败，必要时在结果后面追加提醒。返回（可能改过的）结果 */
  after(call: ToolCall, result: StoredMessage): StoredMessage {
    if (result.status === "denied") {
      this.denied.add(signature(call));
      if (DELEGATION_TOOLS.has(call.name)) {
        const prev = this.delegationFailures.get(call.name);
        this.delegationFailures.set(call.name, { n: (prev?.n ?? 0) + 1, error: result.content ?? "" });
      }
      // 保留无 content 的单测桩与结构化 JSON 回执不被追加散文破坏；对普通权限/校验拒绝文本累计同类错误并提示换思路。
      if (typeof result.content === "string" && result.content.trim() && !result.content.trimStart().startsWith("{")) {
        const kind = `${call.name}|${errorKind(result.content)}`;
        const n = (this.kinds.get(kind) ?? 0) + 1;
        this.kinds.set(kind, n);
        if (n === 2) {
          result.content += `\n\n${FEEDBACK_TAG}${call.name} 已经第 2 次出现同一类错误。不要用同样的方式再试：先弄清原因，或者换一种方法。`;
        } else if (n >= 3) {
          result.content +=
            `\n\n${FEEDBACK_TAG}${call.name} 已经第 ${n} 次出现同一类错误，请停止这种做法。` +
            "换别的工具或思路完成任务；如果确实缺少条件（权限、网络、文件、配置），用 ask_user 告诉用户缺什么，或者在回答里如实说明。";
        }
      }
      return result;
    }
    if (!result.isError && DELEGATION_TOOLS.has(call.name)) {
      this.delegationFailures.delete(call.name);
    }
    if (result.status === "ok" && (["edit_file", "write_file", "file_op", "download_file", "archive"].includes(call.name)
      || (call.name === "run_command" && /\b(?:install|add|ci|mkdir|patch|restore)\b/.test(call.arguments)))) {
      for (const key of this.failedCalls.keys()) if (key.startsWith("run_command|")) this.failedCalls.delete(key);
    }
    if (call.name === "run_command" && !result.isError) {
      const key = signature(call);
      if (result.status === "ok") this.failedCalls.delete(key);
      if (result.status === "error" || result.status === "timeout") {
        const n = (this.failedCalls.get(key)?.n ?? 0) + 1;
        this.failedCalls.set(key, { n, error: result.content.slice(0, 200) });
      }
      return result;
    }
    if (call.name === "read_terminal") return result;
    const sig = signature(call);
    // 同一调用在条件修复后已经成功过，清零该签名的连续失败计数，避免后续偶发报错被旧失败误拦截。
    if (!result.isError) {
      this.failedCalls.delete(sig);
      return result;
    }
    const prev = this.failedCalls.get(sig);
    this.failedCalls.set(sig, {
      n: (prev?.n ?? 0) + 1,
      error: result.content
    });
    if (DELEGATION_TOOLS.has(call.name)) {
      const dp = this.delegationFailures.get(call.name);
      this.delegationFailures.set(call.name, { n: (dp?.n ?? 0) + 1, error: result.content ?? "" });
    }

    const kind = `${call.name}|${errorKind(result.content)}`;
    const n = (this.kinds.get(kind) ?? 0) + 1;
    this.kinds.set(kind, n);
    if (n === 2)
      result.content += `\n\n${FEEDBACK_TAG}${call.name} 已经第 2 次出现同一类错误。不要用同样的方式再试：先弄清原因，或者换一种方法。`;
    else if (n >= 3)
      result.content +=
        `\n\n${FEEDBACK_TAG}${call.name} 已经第 ${n} 次出现同一类错误，请停止这种做法。` +
        "换别的工具或思路完成任务；如果确实缺少条件（权限、网络、文件、配置），用 ask_user 告诉用户缺什么，或者在回答里如实说明。";
    return result;
  }
}

/** 工具名 + 规范化后的参数：键的顺序、空白不同也算同一个调用 */
function signature(call: ToolCall) {
  let args: unknown = call.arguments;
  try {
    const parsed = JSON.parse(call.arguments || "{}");
    // 用途不改变实际操作，改写它不能重放已经拒绝的请求。
    delete parsed.purpose;
    if (call.name === "write_stdin") delete parsed.wait_ms;
    if (call.name === "run_command") {
      delete parsed.description;
      delete parsed.yield_time_ms;
    }
    args = sortKeys(parsed);
  } catch {
    /* 解析不了就按原文比 */
  }
  return `${call.name}|${JSON.stringify(args)}`;
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  // 与 Progress(steer.ts) 保持同一口径：排除每个工具注入的 purpose 字段，防止仅换一句理由就绕过重复失败拦截。
  if (v && typeof v === "object")
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .filter(([k]) => k !== "purpose")
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, x]) => [k, sortKeys(x)]),
    );
  return v;
}

/** 报错的“类型”：第一行去掉引号里的内容、路径、数字。 “文件不存在：a.txt” 和 “文件不存在：b.txt” 算同一类 */
export function errorKind(content: string) {
  const line = firstLine(content).replace(/^工具执行失败：/, "");
  // “文件不存在：a.txt”这种“原因：对象”的格式，只取冒号前面的原因
  const head = line.split(/[：:]\s*/)[0];
  return (head.length >= 2 && head.length < line.length ? head : line)
    .replace(/[「“"'`][^」”"'`]*[」”"'`]/g, "…")
    .replace(/(?:~|\.{0,2})?\/[^\s，。、；：:]+/g, "…")
    .replace(/\d+/g, "#")
    .slice(0, 80);
}

const firstLine = (s: string) => s.split("\n").find((l) => l.trim())?.trim() ?? "";
