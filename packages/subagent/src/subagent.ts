/**
 * Subagent V2 对外兼容门面入口：
 * - 彻底移除静态 4 角色分类器与强制 JSON 取证协议；
 * - 统一收敛为 delegate_tasks / manage_agents / recover_subagent_tasks 三个极简工具原语；
 * - 子 Agent 依据 access（readonly | workspace）自动继承父会话可用工具并支持动态写锁与真实产物交付。
 */
export { DELEGATE_SPEC, RECOVER_DELEGATION_SPEC, MANAGE_SPEC } from "../subagent-contract/src/task-contract";
export { SubagentOrchestrator } from "../subagent-orchestration/src/orchestrator";
export { delegationService, runSubagentTool, type DelegationContext } from "../subagent-orchestration/src/tool-adapter";
export type { ResearchContext } from "../subagent-recovery/src/runtime-types";
