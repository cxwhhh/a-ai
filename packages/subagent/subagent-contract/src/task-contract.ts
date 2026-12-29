import type { ToolSpec } from "../../../llm/src/types";
import type { ReasoningEffort } from "../../../protocol/src/agent-events";
import { REASONING_EFFORTS } from "../../../protocol/src/lib/reasoning-effort";
import { isCommandApprovalMode, type CommandApprovalMode } from "../../../protocol/src/lib/settings";
import { withPurpose } from "../../../tool-runtime/src/validate";
import {
  MAX_TASK_STEPS, MAX_TASK_TIMEOUT_MS, MAX_TASK_TOKENS, MAX_TASK_TOOL_CALLS, MIN_TASK_TIMEOUT_MS,
  normalizeAccess, type BudgetLimits, type SubagentAccess, type SubagentRole,
} from "./role-budget";

export type SubagentTaskTier = "default" | "fast" | "strong";

export interface SubagentModelOverride {
  model: string;
  effort?: ReasoningEffort;
}

export interface TaskContract {
  task: string;
  name?: string;
  /** V2 安全访问级别：readonly 仅开放只读工具，workspace 开放读写、执行与产出工具。 */
  access?: SubagentAccess;
  /** 兼容旧入参/历史记录角色名，新派发请使用 access。 */
  role?: SubagentRole;
  /** 模型算力档位（仅路由模型与强度，绝不限制工具权限）。 */
  modelTier?: SubagentTaskTier;
  /** 仅服务端控制台独立任务使用，不在 LLM ToolSpec 暴露。 */
  modelOverride?: SubagentModelOverride;
  /** 仅控制台/线程界面写入，不在 LLM ToolSpec 暴露，防止模型通过 delegate_tasks 自我提权。 */
  commandApproval?: CommandApprovalMode;
  purpose?: string;
  /** 父模型直接传入的精简背景文本（不强迫查消息/产物 ID）。 */
  context?: string;
  /** 可选：收紧允许写入的目录或文件列表；省略则在 workspace 模式下可写工作区内任意非敏感路径（动态写锁保护）。 */
  writeScope?: string[];
  /** writeScope 的历史兼容别名。 */
  writePaths?: string[];
  /** 可选：收紧允许读取的目录或文件列表；省略则可读取工作区内任意非敏感路径。 */
  readScope?: string[];
  /** readScope 的历史兼容别名。 */
  paths?: string[];
  /** 可选：显式收紧工具子集。通常省略，由系统按 access 自动继承父会话全部可用工具。 */
  tools?: string[];
  hosts?: string[];
  contextMessages?: string[];
  contextArtifacts?: string[];
  contextFiles?: string[];
  /** 兼容历史记录字段，V2 不再强制验收。 */
  acceptance?: string[];
  plan?: string[];
  factKeys?: string[];
  budget?: Partial<BudgetLimits>;
  idempotencyKey?: string;
}

const strings = (description: string) => ({ type: "array" as const, description, items: { type: "string" as const } });

const listLimits = {
  writeScope: [16, 500],
  writePaths: [16, 500],
  readScope: [16, 500],
  paths: [16, 500],
  tools: [24, 64],
  hosts: [12, 253],
  contextMessages: [8, 120],
  contextArtifacts: [8, 120],
  contextFiles: [16, 500],
  acceptance: [8, 500],
  plan: [8, 500],
  factKeys: [8, 120],
} as const;

const LEGACY_ROLES = new Set(["readonly", "workspace", "research", "review", "analysis", "implementation"]);
const TASK_TIERS = new Set<SubagentTaskTier>(["default", "fast", "strong"]);

export class SubagentRequestError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

/** 规范化子任务契约：保留最小安全校验，允许自由描述任务、目录级写范围与直传背景。 */
export function parseTaskContract(input: unknown, options?: { defaultAccess?: SubagentAccess; allowCommandApproval?: boolean }): TaskContract {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new SubagentRequestError("子任务参数必须是对象");
  }
  const raw = input as Record<string, unknown>;
  const fields = [
    "task", "name", "access", "role", "modelTier", "modelOverride",
    ...(options?.allowCommandApproval ? ["commandApproval"] : []),
    "purpose", "context", "budget", "idempotencyKey", ...Object.keys(listLimits),
  ];
  for (const key of Object.keys(raw)) {
    if (!fields.includes(key)) {
      throw new SubagentRequestError(`不支持的子任务字段：${key}`);
    }
  }
  if (typeof raw.task !== "string" || !raw.task.trim() || raw.task.length > 8_000) {
    throw new SubagentRequestError("task 必须是 1 至 8000 字的任务说明");
  }
  const contract: TaskContract = { task: raw.task.trim() };
  if (raw.name !== undefined) {
    if (typeof raw.name !== "string" || !raw.name.trim() || raw.name.length > 120) {
      throw new SubagentRequestError("子任务名称格式无效");
    }
    contract.name = raw.name.trim().replace(/\s+/g, " ").slice(0, 32);
  }
  if (raw.access !== undefined) {
    if (raw.access !== "readonly" && raw.access !== "workspace") {
      throw new SubagentRequestError("access 只能是 readonly 或 workspace");
    }
    contract.access = raw.access;
  }
  if (raw.role !== undefined) {
    if (typeof raw.role !== "string" || !LEGACY_ROLES.has(raw.role)) {
      throw new SubagentRequestError("未知子 Agent 访问级别或角色");
    }
    contract.role = raw.role as SubagentRole;
  }
  if (raw.modelTier !== undefined) {
    if (typeof raw.modelTier !== "string" || !TASK_TIERS.has(raw.modelTier as SubagentTaskTier)) {
      throw new SubagentRequestError("modelTier 只能是 default、fast 或 strong");
    }
    contract.modelTier = raw.modelTier as SubagentTaskTier;
  }
  if (raw.modelOverride !== undefined) {
    if (!raw.modelOverride || typeof raw.modelOverride !== "object" || Array.isArray(raw.modelOverride)) {
      throw new SubagentRequestError("modelOverride 必须是对象");
    }
    const ov = raw.modelOverride as Record<string, unknown>;
    if (typeof ov.model !== "string" || !ov.model.trim() || ov.model.trim().length > 180) {
      throw new SubagentRequestError("modelOverride.model 格式无效");
    }
    const effort = ov.effort === undefined ? undefined : REASONING_EFFORTS.find((e) => e === ov.effort);
    if (ov.effort !== undefined && !effort) {
      throw new SubagentRequestError("modelOverride.effort 取值无效");
    }
    contract.modelOverride = { model: ov.model.trim(), ...(effort ? { effort } : {}) };
  }
  if (options?.allowCommandApproval && raw.commandApproval !== undefined) {
    if (!isCommandApprovalMode(raw.commandApproval)) {
      throw new SubagentRequestError("commandApproval 只能是 ask、readonly 或 auto");
    }
    contract.commandApproval = raw.commandApproval;
  }
  for (const [key, max] of [["purpose", 200], ["idempotencyKey", 120], ["context", 16_000]] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || value.length > max || (key === "idempotencyKey" && !value.trim())) {
      throw new SubagentRequestError(`${key} 格式无效`);
    }
    if (value.trim() || key !== "context") contract[key] = value.trim();
  }
  for (const key of Object.keys(listLimits) as (keyof typeof listLimits)[]) {
    const value = raw[key];
    if (value === undefined) continue;
    const [count, length] = listLimits[key];
    if (!Array.isArray(value) || value.length > count || value.some((item) => typeof item !== "string" || !item.trim() || item.length > length)) {
      throw new SubagentRequestError(`${key} 必须是长度合规的字符串列表`);
    }
    contract[key] = Array.from(new Set(value.map((item: string) => item.trim())));
  }
  if (contract.factKeys) {
    contract.factKeys = contract.factKeys.map(normalizeFactKey);
  }
  const hasWrites = Boolean(contract.writeScope?.length || contract.writePaths?.length);
  const access = contract.access ?? (contract.role ? normalizeAccess(contract.role, hasWrites) : (hasWrites ? "workspace" : (options?.defaultAccess ?? "readonly")));
  if (contract.access === "readonly" && hasWrites) {
    throw new SubagentRequestError("access=\"readonly\" 的子任务不能指定 writeScope/writePaths，请改用 access=\"workspace\"", 403);
  }
  contract.access = access;
  if (!contract.role) contract.role = access;
  if (raw.budget !== undefined) {
    if (!raw.budget || typeof raw.budget !== "object" || Array.isArray(raw.budget)) {
      throw new SubagentRequestError("budget 必须是对象");
    }
    const limits = {
      steps: [1, MAX_TASK_STEPS], tokens: [512, MAX_TASK_TOKENS], timeoutMs: [MIN_TASK_TIMEOUT_MS, MAX_TASK_TIMEOUT_MS],
      toolCalls: [0, MAX_TASK_TOOL_CALLS], firstTokenTimeoutMs: [10, 180_000], idleTimeoutMs: [10, 180_000],
    } as const;
    const budget: Partial<BudgetLimits> = {};
    for (const [key, value] of Object.entries(raw.budget)) {
      if (!Object.hasOwn(limits, key)) throw new SubagentRequestError(`未知预算字段：${key}`);
      const field = key as keyof typeof limits;
      const [minimum, maximum] = limits[field];
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
        throw new SubagentRequestError(`预算 ${key} 必须是 ${minimum} 至 ${maximum} 的整数`);
      }
      budget[field] = value;
    }
    contract.budget = budget;
  }
  return contract;
}

export function normalizeFactKey(key: string) {
  return key.normalize("NFKC").trim().toLowerCase();
}

/** 获取子任务声明的写入范围（兼容新字段 writeScope 与旧字段 writePaths）。 */
export function taskWriteScope(contract: Pick<TaskContract, "writeScope" | "writePaths">): string[] | undefined {
  if (contract.writeScope !== undefined) return contract.writeScope;
  if (contract.writePaths !== undefined) return contract.writePaths;
  return undefined;
}

/** 获取子任务声明的读取范围（兼容新字段 readScope 与旧字段 paths）。 */
export function taskReadScope(contract: Pick<TaskContract, "readScope" | "paths">): string[] | undefined {
  if (contract.readScope !== undefined) return contract.readScope;
  if (contract.paths !== undefined) return contract.paths;
  return undefined;
}

export const DELEGATE_SPEC: ToolSpec = withPurpose({
  name: "delegate_tasks",
  description:
    "把可独立推进或需要并行的任务派发给子 Agent。无需预先做角色分类，只需按安全需要设置 access（readonly 只读 / workspace 可读写、执行与交付产物）。" +
    "子 Agent 会自动继承当前会话可用的同类工具，并自主决定怎么组合工具完成真实交付物（网页/代码/应用/文档）。默认并行等齐返回；父轮需同时工作或中途干预时设 dispatch=\"async\"。",
  parameters: {
    type: "object",
    properties: {
      objective: { type: "string", description: "本次委派的整体目标。" },
      dispatch: {
        type: "string",
        enum: ["all", "async"],
        description: "默认 all 并行等齐返回。async 立即返回 taskId，后续用 manage_agents 查询、等待、发消息或取消。",
      },
      tasks: {
        type: "array",
        description: "独立或有 DAG 依赖的子任务列表（兼容字段名 assignments）。",
        items: {
          type: "object",
          properties: {
            id: { type: "string", description: "可选：本批内唯一短标识（如 research、impl、review），供 dependsOn 引用。" },
            name: { type: "string", description: "简短标题（最多 32 字）。" },
            task: { type: "string", description: "完整任务目标与期望交付物（如网页路径、代码功能或分析要点）。" },
            access: {
              type: "string",
              enum: ["readonly", "workspace"],
              description: "默认 readonly（继承全部只读与联网搜索工具）；需要写文件、生成网页/产物、跑命令/Python 时设为 workspace。",
            },
            modelTier: {
              type: "string",
              enum: ["default", "fast", "strong"],
              description: "可选算力档位，仅影响使用的模型与思考强度，不限制工具权限。",
            },
            dependsOn: strings("可选：依赖的同批任务 id 或本轮已派发的异步 taskId，上游完成后自动交接结果。"),
            context: { type: "string", description: "可选：直接传给子任务的精简背景说明。" },
            contextFiles: strings("可选：建议子任务优先读取的工作区文件路径。"),
            readScope: strings("可选：收紧允许读取的文件或目录列表；省略则可读取工作区内全部非敏感文件。"),
            writeScope: strings("可选（仅 workspace）：收紧允许写入的目录或文件；省略则允许写入工作区内任意非敏感路径（运行期动态写锁保护）。"),
            hosts: strings("可选：收紧允许访问的网页主机名。"),
            tools: strings("可选：仅在需要主动收紧工具子集时填写；通常省略，由系统自动按 access 继承。"),
            budget: {
              type: "object",
              properties: {
                steps: { type: "integer", description: `最大步数（默认 64，上限 ${MAX_TASK_STEPS}）。` },
                toolCalls: { type: "integer", description: `工具调用上限（默认 192，上限 ${MAX_TASK_TOOL_CALLS}）。` },
                timeoutMs: { type: "integer", description: `总时限毫秒（${MIN_TASK_TIMEOUT_MS}–${MAX_TASK_TIMEOUT_MS}）。` },
              },
            },
          },
          required: ["task"],
        },
      },
    },
    required: ["objective", "tasks"],
  },
});

export const MANAGE_SPEC: ToolSpec = withPurpose({
  name: "manage_agents",
  description: "管理本轮已通过 delegate_tasks(dispatch=\"async\") 派发的异步子任务：查询状态、等待完成、发送实时引导或取消任务。",
  parameters: {
    type: "object",
    required: ["action"],
    properties: {
      action: { type: "string", enum: ["status", "wait", "cancel", "send"] },
      taskIds: strings("本轮异步任务的 id 或 taskId；省略则作用于本轮全部异步任务（send/cancel 须指定目标）。"),
      mode: { type: "string", enum: ["all", "any"], description: "wait 模式：all 等待全部完成（默认），any 等待任意一个完成。" },
      timeoutMs: { type: "integer", description: "等待上限毫秒（1–120000，默认 30000）。超时不会取消任务。" },
      message: { type: "string", description: "send 操作发给运行中子任务的补充引导（1–4000 字）。" },
    },
  },
});

export const RECOVER_DELEGATION_SPEC: ToolSpec = withPurpose({
  name: "recover_subagent_tasks",
  description: "查看上一轮中断的子任务与已保存进展。用户要求继续时，传入仍需恢复且 canRecover 为 true 的任务 ID，沿原依赖续跑。",
  parameters: {
    type: "object",
    properties: {
      taskIds: strings("需要恢复的任务 ID（最多 40 个）；省略时只查看记录与磁盘写核验状态。"),
    },
  },
});
