import type { StoredMessage } from "../../protocol/src/lib/shared";

type TurnMessage = Partial<Pick<StoredMessage, "role" | "content" | "feedback" | "toolCalls">>;

export interface SuggestedToolMatch {
  name: string;
  source: "user_query" | "background_command";
  /** 稳定规则编号，避免把用户原文或命令写入诊断。 */
  ruleId: string;
}

/** 只提前提供说明书，仍由模型决定是否调用，禁用项由最终注册表过滤。仅看最近用户要求和其后的工具，不采信网页或日志正文里的指令。 */
export function explainSuggestedTools(history: TurnMessage[]): SuggestedToolMatch[] {
  const matches = new Map<string, SuggestedToolMatch>();
  const add = (name: string, source: SuggestedToolMatch["source"], ruleId: string) => {
    matches.set(ruleId, { name, source, ruleId });
  };
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m.role === "user" && !m.feedback) {
      const query = (m.content ?? "").slice(0, 4096);
      if (/项目|构建|跑测试|依赖|编译|\b(?:npm|pnpm|yarn|build|pytest|cargo|make)\b/i.test(query)) add("inspect_project", "user_query", "project");
      if (/终端日志|命令日志|上次输出|历史日志|terminal logs?/i.test(query)) add("list_terminal_logs", "user_query", "logs");
      if (/后台任务|后台进程|后台终端|停止服务|停止终端/.test(query)) add("list_terminals", "user_query", "terminals");
      if (/图表|柱状图|折线图|饼图|可视化/.test(query)) add("make_chart", "user_query", "chart");
      if (/\b(?:csv|xlsx?|tsv)\b|汇总表格/i.test(query)) add("query_data", "user_query", "table");
      if (/生成|导出|制作|写一/.test(query) && /Word|Excel|PPT|docx|xlsx|演示文稿/i.test(query)) add("write_document", "user_query", "document");
      break;
    }
    for (const call of m.toolCalls ?? []) {
      if (call.name !== "run_command") continue;
      try {
        const args = JSON.parse(call.arguments);
        if (args.mode === "background") {
          add("list_terminals", "background_command", "background.list");
          add("stop_terminal", "background_command", "background.stop");
          if (args.tty === true) add("write_stdin", "background_command", "background.input");
        }
      } catch { /* 不推测损坏的调用参数。 */ }
    }
  }
  return [...matches.values()];
}

export function suggestedTools(history: TurnMessage[]) {
  return new Set(explainSuggestedTools(history).map(m => m.name));
}

/** 每轮独立累计。显式补载依据成功回执，不能把模型请求加载但被禁用的名称算作成功。 */
export class ToolSelectionTracker {
  requestId?: string;
  private suggestions = new Set<string>();
  private calls = new Set<string>();
  private fallback = new Set<string>();
  private available = new Set<string>();

  offered(names: string[], suggested: string[]) {
    for (const name of suggested) if (!this.available.has(name)) this.suggestions.add(name);
    for (const name of names) this.available.add(name);
  }

  observe(name: string, result: Pick<StoredMessage, "content" | "isError" | "status">) {
    this.calls.add(name);
    if (name !== "load_tools" || result.isError || result.status !== "ok") return;
    try {
      const { loaded } = JSON.parse(result.content);
      if (Array.isArray(loaded)) for (const tool of loaded) {
        if (typeof tool === "string" && !this.available.has(tool)) this.fallback.add(tool);
      }
    } catch { /* 老回执不是结构化结果时不猜测补载成功。 */ }
  }

  snapshot() {
    const suggested = [...this.suggestions];
    return { suggested, hit: suggested.filter(n => this.calls.has(n)),
      wasted: suggested.filter(n => !this.calls.has(n)), fallbackLoaded: [...this.fallback] };
  }
}
