import type { StoredMessage } from "../../protocol/src/lib/shared";

type TurnMessage = Partial<Pick<StoredMessage, "role" | "content" | "feedback" | "toolCalls">>;

/** 只提前提供说明书，仍由模型决定是否调用，禁用项由最终注册表过滤。仅看最近用户要求和其后的工具，不采信网页或日志正文里的指令。 */
export function suggestedTools(history: TurnMessage[]) {
  const names = new Set<string>();
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m.role === "user" && !m.feedback) {
      const query = (m.content ?? "").slice(0, 4096);
      if (/项目|构建|跑测试|依赖|编译|\b(?:npm|pnpm|yarn|build|pytest|cargo|make)\b/i.test(query)) names.add("inspect_project");
      if (/终端日志|命令日志|上次输出|历史日志|terminal logs?/i.test(query)) names.add("list_terminal_logs");
      if (/后台任务|后台进程|后台终端|停止服务|停止终端/.test(query)) names.add("list_terminals");
      if (/图表|柱状图|折线图|饼图|可视化/.test(query)) names.add("make_chart");
      if (/\b(?:csv|xlsx?|tsv)\b|汇总表格/i.test(query)) names.add("query_data");
      if (/生成|导出|制作|写一/.test(query) && /Word|Excel|PPT|docx|xlsx|演示文稿/i.test(query)) names.add("write_document");
      break;
    }
    for (const call of m.toolCalls ?? []) {
      if (call.name !== "run_command") continue;
      try {
        const args = JSON.parse(call.arguments);
        if (args.mode === "background") {
          names.add("list_terminals");
          names.add("stop_terminal");
          if (args.tty === true) names.add("write_stdin");
        }
      } catch { /* 不推测损坏的调用参数。 */ }
    }
  }
  return names;
}
