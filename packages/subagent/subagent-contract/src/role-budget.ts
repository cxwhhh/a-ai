import type { Usage } from "../../../llm/src/types";

const FILE_TOOLS = ["read_file", "read_document", "grep", "glob", "list_files"];
export const WRITE_TOOLS = new Set(["write_file", "edit_file", "write_document"]);
export const EXECUTION_TOOLS = new Set([...WRITE_TOOLS, "run_python", "run_command"]);
export const DEFAULT_FIRST_TOKEN_TIMEOUT_MS = 90_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 45_000;
export const MIN_TASK_TIMEOUT_MS = 10 * 60_000;
export const MAX_TASK_TIMEOUT_MS = 30 * 60_000;
// 写入与联调要为多轮执行和复测留出时间，同时保留父轮 30 分钟总截止。
export const DEFAULT_IMPLEMENTATION_TIMEOUT_MS = 20 * 60_000;
export const DEFAULT_TASK_TOKENS = 48_000;
export const MAX_TASK_TOKENS = 256_000;
export const ROLES = {
  research: {
    prompt: "检索资料并汇总结论，逐项区分已找到的证据和仍不确定的问题。",
    tools: ["web_search", "web_fetch", ...FILE_TOOLS, "calculator", "current_time", ...WRITE_TOOLS],
    steps: 96,
    toolCalls: 192,
    maxToolCalls: 384,
  },
  review: {
    prompt: "审阅指定本地资料，对照验收项报告发现、依据和缺口。指出不确定性。",
    tools: [...FILE_TOOLS, "calculator"],
    steps: 96,
    toolCalls: 192,
    maxToolCalls: 384,
  },
  analysis: {
    prompt: "整理任务指定的材料，比较方案或指标，说明推导过程、假设及其局限。",
    tools: [...FILE_TOOLS, "calculator"],
    steps: 96,
    toolCalls: 192,
    maxToolCalls: 384,
  },
  implementation: {
    prompt: "负责完成整个分工。先读相关模块，再编写或修改代码、运行脚本和测试，根据失败结果继续修正。交回实际改动、测试命令及结果和剩余问题。",
    tools: [...FILE_TOOLS, "calculator", ...WRITE_TOOLS, "run_python", "run_command"],
    steps: 96,
    toolCalls: 192,
    maxToolCalls: 384,
  },
} as const;

export type SubagentRole = keyof typeof ROLES;
export interface BudgetLimits {
  steps: number;
  /** tokens 保留目标预留量。仅新建且未指定单项或目标额度时解除累计扣减。 */
  unlimitedTokens?: true;
  tokens: number;
  timeoutMs: number;
  firstTokenTimeoutMs: number;
  idleTimeoutMs: number;
  toolCalls: number;
}

export function budgetLimits(role: SubagentRole, input: Partial<BudgetLimits>, contextWindow: number): BudgetLimits {
  const definition = ROLES[role];
  // 执行角色可能经历多轮“读取 → 修改 → 跑测试 → 修复”，显式启用目标 Token 配额时按双倍窗口预留。无配额时此值只作预留估算。
  const defaultTokens = role === "implementation"
    ? Math.min(MAX_TASK_TOKENS, Math.max(DEFAULT_TASK_TOKENS, contextWindow * 2))
    : Math.min(MAX_TASK_TOKENS, Math.max(DEFAULT_TASK_TOKENS, contextWindow));
  return {
    ...(input.tokens === undefined && !process.env.A_SUBAGENT_GOAL_TOKENS ? { unlimitedTokens: true as const } : {}),
    steps: Math.min(input.steps ?? definition.steps, definition.steps),
    // 显式预算可以缩小额度，也允许在上限内按任务规模扩大，避免 128k 窗口省略能拿 128k、手写却被旧上限拒绝。
    tokens: input.tokens === undefined ? defaultTokens : Math.min(input.tokens, MAX_TASK_TOKENS),
    timeoutMs: Math.max(MIN_TASK_TIMEOUT_MS, Math.min(input.timeoutMs ?? (role === "implementation" ? DEFAULT_IMPLEMENTATION_TIMEOUT_MS : MIN_TASK_TIMEOUT_MS), MAX_TASK_TIMEOUT_MS)),
    toolCalls: Math.min(input.toolCalls ?? definition.toolCalls, definition.maxToolCalls),
    firstTokenTimeoutMs: input.firstTokenTimeoutMs ?? DEFAULT_FIRST_TOKEN_TIMEOUT_MS,
    idleTimeoutMs: input.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
  };
}

/** 每个子任务单独结算，其他分支发出请求时不会扣减本任务额度。 */
export class TokenBudget {
  constructor(private available: number, private readonly unlimited = false) {}

  /** 给最低可用输出预留空间，剩余部分可通过缩短历史工具片段满足。 */
  get inputRoom() { return this.unlimited ? Number.MAX_SAFE_INTEGER : Number.isFinite(this.available) ? this.available - 128 : 0; }

  reserve(input: number, maxOutput = 2_048, keep = 0) {
    if (!Number.isFinite(this.available) || !Number.isFinite(input) || input < 0 || !Number.isFinite(maxOutput) || !Number.isFinite(keep)) {
      return null;
    }
    if (this.unlimited && maxOutput >= 128) return { output: maxOutput, settle: (_usage: Usage) => {} };
    const output = Math.min(maxOutput, this.available - input - keep);
    if (!Number.isFinite(output) || output < 128) return null;
    const amount = input + output;
    this.available -= amount;
    return {
      output,
      // 第三方模型若返回 NaN 或负数用量，按本次预留额保守扣减，防止可用额度被污染成 NaN 导致预算永久失效。
      settle: (usage: Usage) => {
        const spentIn = Number.isFinite(usage.inputTokens) && usage.inputTokens >= 0 ? usage.inputTokens : input;
        const spentOut = Number.isFinite(usage.outputTokens) && usage.outputTokens >= 0 ? usage.outputTokens : output;
        this.available += amount - spentIn - spentOut;
      },
    };
  }

  exhausted() { return !Number.isFinite(this.available) || this.available <= 0; }
}
