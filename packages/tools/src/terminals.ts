import type { Tool } from "../../tool-runtime/src/types";
import { list, read, stop, write } from "../../terminal-runtime/src/manager";
import { readLog, recentLogs, type Page } from "../../terminal-runtime/src/output";

const terminal_id = { type: "string" as const, description: "本轮 run_command 返回的 terminal_id" };
const wait_ms = { type: "number" as const, description: "最多等待 10000 毫秒。读取活动终端时可配合 search 等到输出匹配，匹配不代表程序成功" };

/** 活动进程按轮次查找，已结束的长日志按账号和对话查找，两者不共享授权。 */
export const readTerminal: Tool<Page & { terminal_id?: string; log_id?: string; wait_ms?: number }> = {
  meta: { effect: "readonly", strictArgs: true, rejectUnknownArgs: true },
  spec: {
    name: "read_terminal",
    description: "读取本轮终端状态和输出，或通过 log_id 分页回读当前对话的长日志。二选一。运行中请保留 next_cursor，不能据此宣称成功。",
    parameters: { type: "object", properties: {
      terminal_id, log_id: { type: "string" }, wait_ms,
      cursor: { type: "number", description: "字符偏移，默认 0，后续使用上次 next_cursor" },
      limit: { type: "number", description: "本页字符数 1～8000，默认 3000" },
      search: { type: "string", description: "定位到游标后的第一个匹配字面值" },
    } },
  },
  async run({ terminal_id, log_id, wait_ms, ...page }, ctx) {
    if (!!terminal_id === !!log_id) throw new Error("请只指定 terminal_id 或 log_id 之一");
    if (log_id) return { content: JSON.stringify(readLog(ctx, log_id, page)) };
    return read(ctx, terminal_id!, page, wait_ms);
  },
};

/** 历史工具只查索引，避免会话压缩后丢失日志 ID 而重新运行命令。 */
export const listTerminalLogs: Tool = {
  parallelSafe: true,
  meta: { effect: "readonly", deferredBrief: "找回当前会话的历史日志 ID 和终态", rejectUnknownArgs: true },
  spec: { name: "list_terminal_logs", description: "找回本对话最近 20 条仍可读的终端日志 ID 和终态，随后用 read_terminal 读取。不能恢复进程。",
    parameters: { type: "object", properties: {} } },
  async run(_, ctx) { return { content: JSON.stringify({ logs: recentLogs(ctx) }) }; },
};

export const listTerminals: Tool = {
  meta: { effect: "readonly", deferredBrief: "列出本轮后台终端", strictArgs: true, rejectUnknownArgs: true },
  spec: { name: "list_terminals", description: "列出当前对话本轮的后台终端状态和 ID，避免重复启动。",
    parameters: { type: "object", properties: {} } },
  async run(_, ctx) { return { content: JSON.stringify({ terminals: list(ctx) }) }; },
};

export const writeStdin: Tool<{ terminal_id: string; chars: string; wait_ms?: number }> = {
  meta: { effect: "control", deferredBrief: "向交互终端输入文本", rejectUnknownArgs: true },
  spec: { name: "write_stdin", description: "仅在本轮 tty 的 input_ready 为 true 且程序等待输入时使用。提交一行需带换行。不得输入密码、密钥或被拒绝的命令。输入会进入对话记录。",
    parameters: { type: "object", properties: { terminal_id, chars: { type: "string" }, wait_ms }, required: ["terminal_id", "chars"] } },
  async run({ terminal_id, chars, wait_ms }, ctx) { return write(ctx, terminal_id, chars, wait_ms); },
};

export const stopTerminal: Tool<{ terminal_id: string }> = {
  meta: { effect: "control", deferredBrief: "停止本轮后台终端", rejectUnknownArgs: true },
  spec: { name: "stop_terminal", description: "终止本轮指定的后台进程组并等待清理，不回滚已经写入的文件。",
    parameters: { type: "object", properties: { terminal_id }, required: ["terminal_id"] } },
  async run({ terminal_id }, ctx) { return stop(ctx, terminal_id); },
};
