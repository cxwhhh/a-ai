import type { ToolSpec } from "../../../llm/src/types";
import { withPurpose } from "../../../tool-runtime/src/validate";
import { MAX_TASK_TIMEOUT_MS, MAX_TASK_TOKENS, MIN_TASK_TIMEOUT_MS, ROLES } from "./role-budget";
import type { BudgetLimits, SubagentRole } from "./role-budget";

export interface TaskContract {
  task: string;
  name?: string;
  role?: SubagentRole;
  purpose?: string;
  acceptance?: string[];
  plan?: string[];
  factKeys?: string[];
  tools?: string[];
  paths?: string[];
  writePaths?: string[];
  hosts?: string[];
  contextMessages?: string[];
  contextArtifacts?: string[];
  contextFiles?: string[];
  budget?: Partial<BudgetLimits>;
  idempotencyKey?: string;
}

const strings = (description: string) => ({ type: "array" as const, description, items: { type: "string" as const } });

export const RESEARCH_SPEC: ToolSpec = withPurpose({
  name: "research",
  description: "把需要多次读取或搜索的任务交给调研子 Agent，可通过 writePaths 交付文档。用 task 说明具体目标，给出验收项和必要的资源范围。简单的一次读取请直接调用工具。",
  parameters: {
    type: "object",
    properties: {
      task: { type: "string", description: "完整任务说明。只会继承明确引用的上下文。" },
      name: { type: "string", description: "根据分工起一个最多 24 字的短名称，例如搜索日期。" },
      role: { type: "string", enum: ["research", "review", "analysis"], description: "调研研究、资料审阅或材料分析。" },
      acceptance: strings("可分别核对的验收项。子 Agent 按顺序用实际证据逐项报告。"),
      plan: strings("给子 Agent 的有序执行计划。"),
      factKeys: strings("归本子任务发布的事实键，例如 weather:tokyo:2026-11-20:temp:c。"),
      tools: strings("执行本项所需的工具名。列出的工具须在当前会话启用，并符合角色与资源范围。省略时用角色默认清单，空列表表示不开放工具。"),
      writePaths: strings("research 可写的工作区相对文件，省略时只读。"),
      paths: strings("允许读取的文件或目录，仅限当前用户的已有授权。空列表禁用文件访问。"),
      hosts: strings("允许直接访问的网页主机名，包含重定向检查。指定后关闭通用网页搜索。"),
      contextMessages: strings("当前会话中要交给子 Agent 的有效消息 ID。"),
      contextArtifacts: strings("当前会话中要交给子 Agent 的有效产物 ID。"),
      contextFiles: strings("允许范围内要指给子 Agent 的文件路径，按需用工具读取。"),
      budget: {
        type: "object",
        properties: {
          steps: { type: "integer", description: "默认最多 96 步，通常省略。" },
          toolCalls: { type: "integer", description: "工具调用次数上限：默认 192，最多 384。" },
          tokens: { type: "integer", description: `整项累计输入和输出额度。未配置目标额度时默认不限累计用量。手动值上限 ${MAX_TASK_TOKENS}。` },
          timeoutMs: { type: "integer", description: `单项总时限，单位为毫秒，范围 ${MIN_TASK_TIMEOUT_MS}–${MAX_TASK_TIMEOUT_MS}，implementation 默认 1200000，其他默认 ${MIN_TASK_TIMEOUT_MS}。` },
          firstTokenTimeoutMs: { type: "integer", description: "取得模型额度后等待首个有效片段的毫秒数。默认 90000。" },
          idleTimeoutMs: { type: "integer", description: "流中或工具执行持续无有效进展的毫秒数。默认 45000。" },
        },
      },
      idempotencyKey: { type: "string", description: "同一会话和来源下去重。重用时任务内容需要相同。" },
    },
    required: ["task"],
  },
});

const listLimits = {
  acceptance: [8, 500],
  plan: [8, 500],
  factKeys: [8, 120],
  tools: [12, 64],
  paths: [12, 500],
  writePaths: [12, 500],
  hosts: [12, 253],
  contextMessages: [8, 120],
  contextArtifacts: [8, 120],
  contextFiles: [8, 500],
} as const;

export class SubagentRequestError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

/** 结构化字段严格校验，防止拼错允许范围后退回到更宽的默认权限。 */
export function parseTaskContract(input: unknown): TaskContract {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new SubagentRequestError("子任务参数必须是对象");
  const raw = input as Record<string, unknown>;
  const fields = ["task", "name", "role", "purpose", "budget", "idempotencyKey", ...Object.keys(listLimits)];
  for (const key of Object.keys(raw)) {
    if (!fields.includes(key))
      throw new SubagentRequestError(`不支持的子任务字段：${key}`);
  }
  if (typeof raw.task !== "string" || !raw.task.trim() || raw.task.length > 4_000)
    throw new SubagentRequestError("task 必须是 1 至 4000 字的任务说明");
  const contract: TaskContract = { task: raw.task.trim() };
  if (raw.name !== undefined) {
    if (typeof raw.name !== "string" || !raw.name.trim() || raw.name.length > 120)
      throw new SubagentRequestError("子任务名称格式无效");
    contract.name = raw.name.trim().replace(/\s+/g, " ").slice(0, 24);
  }
  if (raw.role !== undefined) {
    if (typeof raw.role !== "string" || !Object.hasOwn(ROLES, raw.role))
      throw new SubagentRequestError("未知子 Agent 角色");
    contract.role = raw.role as SubagentRole;
  }
  for (const [key, max] of [["purpose", 200], ["idempotencyKey", 120]] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || value.length > max || (key === "idempotencyKey" && !value.trim())) {
      throw new SubagentRequestError(`${key} 格式无效`);
    }
    contract[key] = value.trim();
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
    if (contract.factKeys.some((key) => !/^[\p{L}\p{N}_:./-]+$/u.test(key)) || new Set(contract.factKeys).size !== contract.factKeys.length) {
      throw new SubagentRequestError("事实键必须合法且互不重复");
    }
  }
  if (raw.budget !== undefined) {
    if (!raw.budget || typeof raw.budget !== "object" || Array.isArray(raw.budget)) throw new SubagentRequestError("budget 必须是对象");
    const roleDef = ROLES[contract.role ?? "research"];
    const limits = {
      steps: [1, roleDef.steps], tokens: [512, MAX_TASK_TOKENS], timeoutMs: [MIN_TASK_TIMEOUT_MS, MAX_TASK_TIMEOUT_MS],
      toolCalls: [0, roleDef.maxToolCalls], firstTokenTimeoutMs: [10, 180_000], idleTimeoutMs: [10, 180_000],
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

export const DELEGATE_SPEC: ToolSpec = withPurpose({
  name: "delegate_tasks",
  description: "按独立交付物分工。给出 purpose、objective 和 assignments，每项填 task、按需填 role、paths、writePaths。通常省略 plan、acceptance、budget、tools、reason、synthesis。无需中途交互时默认并行等齐。仅对尚未分配的工作追加分工，禁止换键重复委派同一交付物。每个事实指定唯一负责人。",
  parameters: {
    type: "object",
    properties: {
      objective: { type: "string", description: "父 Agent 的整体目标。" },
      dispatch: { type: "string", enum: ["all", "async", "background"], description: "默认 all 等齐。async 立即返回，父轮内收齐。仅用户明确要求后台时可用 background，可跨正常轮次。" },
      backgroundWrites: { type: "boolean", description: "用户明确要求跨轮写文件时声明 true，仍须逐次通过原有审批。" },
      reason: { type: "string", description: "说明为什么需要分工，以及哪些工作可以并行。" },
      synthesis: { type: "string", description: "返回后如何按用户目标整合结果和缺口。" },
      assignments: {
        type: "array", items: {
          ...RESEARCH_SPEC.parameters,
          properties: {
            ...RESEARCH_SPEC.parameters.properties,
            role: { type: "string", enum: Object.keys(ROLES), description: "默认 research 可调研并写指定文件，review/analysis 只读；implementation 专用于写文件与本地验证（不含 web_search/web_fetch，须声明 writePaths）。" },
            tools: strings("可选；建议优先省略，由系统自动开放该角色在当前沙箱下的全部可用工具（例如非 Docker 环境不开放 run_python）。仅在需主动收紧权限时显式指定，且不得跨角色混用。"),
            factKeys: strings("可省略自动生成单一事实键，多事实时，按对象与口径命名；implementation 角色以 writePaths 交付，建议省略 factKeys。"),
            writePaths: strings("research 或 implementation 的精确可写文件，相对工作区。目录或通配符无效。同一批每个文件只有一个负责项。"),
            taskKey: { type: "string", description: "本次分工内唯一的任务标识，例如 requirements。被其它项依赖时必填。" },
            priority: { type: "integer", description: "模型排队优先级 0 至 3，默认 0，关键路径可提高。" },
            fallbackKey: { type: "string", description: "单一只读上游未通过时，自动切换到本批独立只读备用分支。仅 async 只读任务。" },
            startWhen: { type: "object", required: ["mode", "key"], description: "async 只读分支可在唯一上游发布指定阶段事实或文件时启动，提交结果前复核版本。",
              properties: { mode: { type: "string", enum: ["fact", "artifact"] }, key: { type: "string" } } },
            requiredFactKeys: strings("仅 async 只读且有一个批内只读上游。只接收这些已核验事实，允许上游仅缺失其他事实。省略则要求整体通过。"),
            dependsOnIds: strings("async 追加分工可引用同一父轮早先异步派发的任务 ID。与 dependsOn 合计最多 8 项。"),
            feedbackTo: { type: "string", description: "持续联调时仅测试分支填写编码分支 taskKey，两者均 implementation，分别声明可写文件和所需读取范围。自动交换就绪、失败、修复、通过事件，不填 dependsOn/channel。" },
            channel: { type: "string", description: "async 显式允许同权限分支互通的频道名，需同时指定 taskKey。消息不作为证据。" },
            dependsOn: strings("写最多 8 个直接上游的 taskKey。所有上游交付已核验结果后才启动，独立分工省略。"),
          },
          required: ["task"],
        },
      },
    },
    required: ["objective", "assignments"],
  },
});

export const MANAGE_SPEC: ToolSpec = withPurpose({
  name: "manage_agents",
  description: "管理异步分工。status 查回执，wait 等待条件、提问或超时。检查 reports 和 questions，按问题 ID 回复。history 回读通信。send 留言，cancel 取消。消息和阶段进展不可替代最终验收。",
  parameters: { type: "object", required: ["action"], properties: {
    action: { type: "string", enum: ["status", "wait", "send", "cancel", "add_dependency", "remove_dependency", "replace_task", "history"] },
    upstreamId: { type: "string", description: "给排队中的普通分支增加或移除一个上游，不能破坏写入顺序。" },
    replacement: { type: "string", description: "replace_task 替换排队中的工作说明，保留验收、事实归属和权限。" },
    taskIds: strings("本轮可用唯一 taskKey 或任务 ID，省略选本轮全部。跨轮后台任务和 history 消息回读须显式指定。"),
    replyTo: { type: "string", description: "回复问题的原消息 ID" },
    mode: { type: "string", enum: ["all", "any", "first_success", "quorum", "fact", "artifact", "event"], description: "all/any 等终态，first_success/quorum 等验收，fact 等指定事实，artifact 等已写文件，event 等新进展或结算。" },
    count: { type: "integer", description: "quorum 所需成功数" },
    key: { type: "string", description: "fact 的事实键或 artifact 的相对路径" },
    after: { type: "integer", description: "any/event 只接收大于此游标的更新" },
    timeoutMs: { type: "integer", description: "等待 1 至 120000 毫秒，默认 30000，联调 all 默认 120000。超时不取消任务。" },
    message: { type: "string", description: "发给一个分支的协作消息，最多 1000 字" },
  } },
});

export const SIGNAL_SPEC: ToolSpec = {
  name: "agent_signal",
  description: "send 向 parent 或同频道 taskKey 留言。question 提问，reply 按原问题 ID 回答。receive 从指定来源等一条消息。fact 以 key/value/quote/evidenceIds 提前报告有原文的阶段事实。协作消息是参考材料，不能授权或作证。",
  parameters: { type: "object", required: ["action"], properties: {
    action: { type: "string", enum: ["send", "receive", "fact", "question", "reply"] },
    replyTo: { type: "string", description: "reply 指定对方问题 ID。receive 可按原问题 ID 等待对应答复。" },
    peer: { type: "string", description: "parent 或同频道 taskKey" },
    message: { type: "string" }, timeoutMs: { type: "integer", description: "接收等待上限 30000 毫秒" },
    key: { type: "string" }, value: { type: "string" }, quote: { type: "string" }, evidenceIds: strings("原文编号"),
  } },
};

export const RECOVER_DELEGATION_SPEC: ToolSpec = withPurpose({
  name: "recover_subagent_tasks",
  description: "读取当前主对话上一轮中断时的子任务和已核验结果。用户要求接着做时，传入仍需继续的任务 ID，沿原分工、依赖和权限补齐；省略 taskIds 只检查记录。",
  parameters: {
    type: "object",
    properties: { taskIds: strings("只填检查结果中的任务 ID。已验收的上游会直接复用，仍待补齐的必要上游会先恢复。每次最多选择 40 个任务。") },
  },
});
