import type { Usage } from "../../../llm/src/types";

export const WRITE_TOOLS = new Set(["write_file", "edit_file", "write_document", "file_op", "archive", "make_chart", "download_file"]);
export const ARTIFACT_TOOLS = new Set(["create_artifact", "deploy_app"]);
export const EXECUTION_TOOLS = new Set([...WRITE_TOOLS, ...ARTIFACT_TOOLS, "run_python", "run_command", "http_request"]);

export const DEFAULT_FIRST_TOKEN_TIMEOUT_MS = 90_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 45_000;
export const MIN_TASK_TIMEOUT_MS = 10 * 60_000;
export const MAX_TASK_TIMEOUT_MS = 30 * 60_000;
export const DEFAULT_WORKSPACE_TIMEOUT_MS = 20 * 60_000;
export const DEFAULT_TASK_TOKENS = 48_000;
export const MAX_TASK_TOKENS = 256_000;
export const DEFAULT_TASK_STEPS = 64;
export const MAX_TASK_STEPS = 96;
export const DEFAULT_TASK_TOOL_CALLS = 192;
export const MAX_TASK_TOOL_CALLS = 384;

/** V2 唯一安全访问级别：不再用业务角色分类器封杀工具，改由模型自主组合已继承工具。 */
export type SubagentAccess = "readonly" | "workspace";
/** 保留历史角色名用于兼容旧 SQLite 记录与接口反序列化，新任务统一使用 readonly / workspace。 */
export type LegacySubagentRole = "research" | "review" | "analysis" | "implementation";
export type SubagentRole = SubagentAccess | LegacySubagentRole;

/**
 * 将新旧 access/role 入参归一化为最小安全访问级别：
 * - 显式 "workspace" / "implementation" 或声明了写入范围时视为 workspace；
 * - "research" 未声明写入范围时保持 readonly，避免无意扩大写权限；
 * - 其余缺省或 "readonly" / "review" / "analysis" 均为 readonly。
 */
export function normalizeAccess(roleOrAccess?: string, hasWriteScope = false): SubagentAccess {
  if (roleOrAccess === "workspace" || roleOrAccess === "implementation") return "workspace";
  if (hasWriteScope) return "workspace";
  return "readonly";
}

export const isWorkspaceAccess = (roleOrAccess?: string): boolean =>
  roleOrAccess === "workspace" || roleOrAccess === "implementation";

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

export function budgetLimits(roleOrAccess: SubagentRole, input: Partial<BudgetLimits>, contextWindow: number): BudgetLimits {
  const workspace = isWorkspaceAccess(roleOrAccess);
  const defaultTokens = workspace
    ? Math.min(MAX_TASK_TOKENS, Math.max(DEFAULT_TASK_TOKENS, contextWindow * 2))
    : Math.min(MAX_TASK_TOKENS, Math.max(DEFAULT_TASK_TOKENS, contextWindow));
  return {
    ...(input.tokens === undefined && !process.env.A_SUBAGENT_GOAL_TOKENS ? { unlimitedTokens: true as const } : {}),
    steps: Math.max(1, Math.min(input.steps ?? DEFAULT_TASK_STEPS, MAX_TASK_STEPS)),
    tokens: input.tokens === undefined ? defaultTokens : Math.min(input.tokens, MAX_TASK_TOKENS),
    timeoutMs: Math.max(
      MIN_TASK_TIMEOUT_MS,
      Math.min(input.timeoutMs ?? (workspace ? DEFAULT_WORKSPACE_TIMEOUT_MS : MIN_TASK_TIMEOUT_MS), MAX_TASK_TIMEOUT_MS),
    ),
    toolCalls: Math.max(0, Math.min(input.toolCalls ?? DEFAULT_TASK_TOOL_CALLS, MAX_TASK_TOOL_CALLS)),
    firstTokenTimeoutMs: input.firstTokenTimeoutMs ?? DEFAULT_FIRST_TOKEN_TIMEOUT_MS,
    idleTimeoutMs: input.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
  };
}

/** 每个子任务单独结算，其他分支发出请求时不会扣减本任务额度。 */
export class TokenBudget {
  constructor(private available: number, private readonly unlimited = false) {}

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
      settle: (usage: Usage) => {
        const spentIn = Number.isFinite(usage.inputTokens) && usage.inputTokens >= 0 ? usage.inputTokens : input;
        const spentOut = Number.isFinite(usage.outputTokens) && usage.outputTokens >= 0 ? usage.outputTokens : output;
        this.available += amount - spentIn - spentOut;
      },
    };
  }

  exhausted() { return !Number.isFinite(this.available) || this.available <= 0; }
}
