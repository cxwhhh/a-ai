import type { ToolSpec } from "../../llm/src/types";
import type { Artifact, StoredMessage } from "../../protocol/src/lib/shared";

export type ToolEffect = "readonly" | "workspace_write" | "external_write" | "exec" | "control";

/** 工具声明候选路径，调度器统一解析真实路径。目录占位需要显式覆盖后代。 */
export interface WriteTarget {
  raw: unknown;
  includeDescendants?: boolean;
}

/** 服务端治理信息，不作为参数发送给模型。未声明的选项由 resolveToolMeta 补齐。 */
export interface ToolMeta {
  effect: ToolEffect;
  deferredBrief?: string;
  strictArgs?: boolean;
  rejectUnknownArgs?: boolean;
  compatUnknownKeys?: readonly string[];
  approvalPolicy?: "command" | "explicit";
  auditExecution?: boolean;
  /** 工作区上下文只用于解析默认目标，不能由模型指定。 */
  writeTargets?: (args: Record<string, unknown>, context: Pick<ToolContext, "workspace" | "sessionId">) => WriteTarget[];
}

/** 原有工具未声明元数据时仍沿用并发标记推断参数策略，不向旧插件强加新的参数白名单。 */
export function resolveToolMeta(tool: Pick<Tool<any>, "meta" | "parallelSafe">) {
  const m = tool.meta;
  const effect = m?.effect ?? (tool.parallelSafe ? "readonly" : "control");
  const writes = effect === "workspace_write" || effect === "external_write";
  if (m && (!["readonly", "workspace_write", "external_write", "exec", "control"].includes(m.effect)
    || (effect !== "readonly" && tool.parallelSafe) || (m.writeTargets && effect === "readonly")
    || (m.writeTargets !== undefined && typeof m.writeTargets !== "function")
    || (m.deferredBrief !== undefined && (typeof m.deferredBrief !== "string" || !m.deferredBrief.trim()))
    || (m.approvalPolicy !== undefined && !["command", "explicit"].includes(m.approvalPolicy))
    || [m.strictArgs, m.rejectUnknownArgs, m.auditExecution].some(v => v !== undefined && typeof v !== "boolean")
    || (m.compatUnknownKeys !== undefined && (!Array.isArray(m.compatUnknownKeys) || m.compatUnknownKeys.some(k => typeof k !== "string"))))) {
    throw new Error("工具元数据无效：检查 effect、parallelSafe、写目标和参数策略");
  }
  return {
    ...m, effect,
    strictArgs: m?.strictArgs ?? (effect !== "readonly"),
    rejectUnknownArgs: m?.rejectUnknownArgs ?? (writes || effect === "exec"),
    auditExecution: m?.auditExecution ?? writes,
  };
}

export interface ToolRegistry {
  // 单个注册表可包含参数类型不同的工具，统一在执行入口校验参数。
  findTool(name: string): Tool<any> | undefined;
  toolsFor(history: Pick<StoredMessage, "toolCalls">[], disabled?: Record<string, string>, onSuggested?: (name: string) => void): ToolSpec[];
  toolSpecs(): ToolSpec[];
  deferredCatalog(disabled?: Record<string, string>): string;
}

/** 工具运行时能拿到的上下文 */
export interface ToolContext {
  /** 由实际调用模型提供，供读取工具缩小单页。未传时使用默认大页，模型参数不能覆盖。 */
  contextWindow?: number;
  /** 本轮不可用的工具由服务端提供，加载目录与实际派发应保持一致。 */
  disabledTools?: Readonly<Record<string, string>>;
  sessionId: string;
  /** 历史搜索从当前问题之前查找，避免把正在执行的搜索本身当成历史匹配。 */
  inputId?: string;
  /** 由服务端从当前会话取得的项目归属，工具参数无法改写。 */
  projectId?: string;
  /** 当前用户 id：审计日志按用户记录（run_command / run_python） */
  userId?: string;
  /** 当前用户的工作区目录（绝对路径）。文件工具和 run_python 只能在这里面读写 */
  workspace: string;
  /** 子任务附加的资源边界。文件仍沿用工作区解析，网页跳转逐次检查。 */
  readPath?(path?: string): import("../../workspace/src/access").Resolved;
  writePath?(path: string): import("../../workspace/src/access").Resolved;
  /** 子任务的 Python 在独立环境运行，仅传入明确列出的工作区文件。 */
  isolatedPython?: { inputs: readonly string[]; optionalOutputs: readonly string[] };
  /** 执行分支只将这些目录或文件复制进终端的独立项目副本。 */
  isolatedCommand?: { inputs: readonly string[]; ownedFiles: readonly string[] };
  fileCommitted?(path: string): void;
  checkWebUrl?(url: URL): void;
  /** 把内容推到右栏，并返回保存后的产出物 */
  emitArtifact(a: Omit<Artifact, "id" | "createdAt">): Artifact;
  /** 用户点“停止”时会被触发，耗时工具应当监听它 */
  signal?: AbortSignal;
  /** 工作区文件写入前提交检查点。beforeHash 为 null 时，表示当时文件不存在。 */
  checkpointFileWrite?(path: string, beforeHash: string | null, expectedHash: string): void;
  /** 把一段实时输出推给前端（只用于显示，不发给模型）。run_command 跑命令时一边跑一边推 */
  onOutput?(delta: string, stream: "out" | "err"): void;
  /**
   * 请用户确认一个有风险的操作，返回是否允许。
   * 要不要真的弹确认由 agent 循环按设置决定（见 run.ts 的 confirm）：readonly=true 的只读命令在默认模式下直接放行。
   * 没有这个函数（例如单独测试工具时）= 不需要确认
   */
  confirm?(req: ApprovalRequest): Promise<boolean>;
}

/** 工具请求用户确认时给出的信息 */
export interface ApprovalRequest {
  /** 要执行的命令原文 */
  command: string;
  /** 为什么要做 / 为什么需要确认，显示在确认卡片上 */
  reason: string;
  /** 只读命令（ls、cat、grep…）：默认的“只读自动允许”模式下不用问 */
  readonly: boolean;
}

/** 工具返回给模型的结果。content 会作为 role=tool 的消息发回模型 */
export interface ToolResult {
  content: string;
  artifactId?: string;
  /**
   * 可选：工具自己判断的状态。不填时执行层按内容推断（见 shared.ts inferStatus）：
   * 抛错 = error；返回 JSON 里 denied / timedOut / exitCode≠0 = 拒绝 / 超时 / 失败；其他 = 成功。
   * 所以普通工具照旧“成功就返回 content，失败就 throw”即可。
   */
  status?: import("../../protocol/src/lib/shared").ToolStatus;
  errorKind?: import("../../protocol/src/lib/shared").ErrorKind;
}

/**
 * 一个工具 = 一份给模型看的说明书(spec) + 一个真正执行的函数(run)
 * spec 决定模型“知不知道、会不会用”这个工具；run 决定“实际做了什么”。
 */
export interface Tool<A = Record<string, unknown>> {
  spec: ToolSpec;
  meta?: ToolMeta;
  /**
   * 只读、互不影响：同一轮里可以和其他 parallelSafe 工具并行执行。
   * 写文件、运行代码这类有副作用的工具不要设，它们会按顺序单独执行。
   */
  parallelSafe?: boolean;
  /**
   * 调用后本轮对话结束，等用户回答（ask_user）。
   * 结果照常写进历史，然后 agent 循环停下；用户的下一条消息就是回答。
   */
  endsTurn?: boolean;
  run(args: A, ctx: ToolContext): Promise<ToolResult>;
}
