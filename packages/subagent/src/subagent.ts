/**
 * Subagent 顶层对外兼容门面入口。
 *
 * `packages/subagent/` 按职责拆分为 5 个单向无环子功能模块（各自独立包含 `src/` 与 `test/`）：
 * - `subagent-contract/`：角色预算、任务契约、进度看门狗与结果验收；
 * - `subagent-guardrails/`：工具/路径权限边界、上下文窗口与循环护栏；
 * - `subagent-recovery/`：SQLite 归属、线程投影、暂停态、磁盘写入核验与运行期不变量；
 * - `subagent-child/`：单子任务提示词、受限工具执行、压缩/复核协程与主执行引擎；
 * - `subagent-orchestration/`：委派准入、DAG 依赖、双向写锁、编排器与父工具协议适配。
 */
export { DELEGATE_SPEC, RESEARCH_SPEC, RECOVER_DELEGATION_SPEC, MANAGE_SPEC } from "../subagent-contract/src/task-contract";
export { SubagentOrchestrator } from "../subagent-orchestration/src/orchestrator";
export { delegationService, runSubagentTool, type DelegationContext } from "../subagent-orchestration/src/tool-adapter";
export type { ResearchContext } from "../subagent-recovery/src/runtime-types";
