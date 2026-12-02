# Subagent 函数与文件索引

> 源码基线：`feat/subagent-recovery` · `f1b2dd3851311171dab35f1ef6bb667ade3ba3c4` · 2026-12-02（JST）。静态源码阅读，未执行项目测试。

以下涵盖 21 个 TypeScript 实现文件的主要入口与核心辅助函数；不是逐个局部变量或所有私有函数的完整 AST 清单。

## 01. `src/subagent.ts`

[src/subagent.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/src/subagent.ts) · **统一入口**

- 主要符号：`DELEGATE_SPEC / RESEARCH_SPEC / RECOVER_DELEGATION_SPEC`、`SubagentOrchestrator`、`runSubagentTool`、`DelegationContext / ResearchContext（类型）`
- 职责：将公共协议、编排器和上下文类型重新导出，无独立执行逻辑。

## 02. `subagent-orchestration/src/tool-adapter.ts`

[subagent-orchestration/src/tool-adapter.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-orchestration/src/tool-adapter.ts) · **工具协议适配**

- 主要符号：`runSubagentTool`、`delegationReceipt`、`delegationJson`
- 职责：解析 JSON、选择注入服务或 standalone；三种工具分支；收集结果并序列化回执。

## 03. `subagent-orchestration/src/orchestrator.ts`

[subagent-orchestration/src/orchestrator.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-orchestration/src/orchestrator.ts) · **任务编排**

- 主要符号：`start`、`startPlan`、`recoverTasks`、`continueTask`、`registerAssignments`、`prepare`、`queueAfter`、`launch`、`activeWriteOwner`、`trackParentWrite`、`sendMessage`、`cancel`、`isBusy`、`pendingApproval`、`cancelSession`、`close`
- 职责：原子登记、能力范围、指纹、DAG、运行项、取消和关闭。

## 04. `subagent-orchestration/src/delegation-policy.ts`

[subagent-orchestration/src/delegation-policy.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-orchestration/src/delegation-policy.ts) · **准入与父轮**

- 主要符号：`admitDelegation`、`parseDelegationPlan`、`validTaskKey`、`DelegatedLookups.claim`、`ParentDelegation.assertOpen/track/close/validate/assign`
- 职责：仅顶层委派；角色范围；DAG 拓扑排序；事实与查询所有权；父轮 deadline。

## 05. `subagent-orchestration/src/delegation-inbox.ts`

[subagent-orchestration/src/delegation-inbox.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-orchestration/src/delegation-inbox.ts) · **结算收件箱**

- 主要符号：`collectSettlements`、`publish（局部）`
- 职责：订阅 finished Promise；pending Set/queue/received Map；实时完成序与最终原始序。

## 06. `subagent-orchestration/src/dependency-context.ts`

[subagent-orchestration/src/dependency-context.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-orchestration/src/dependency-context.ts) · **依赖交接**

- 主要符号：`dependencyIssue`、`withDependencyContext`
- 职责：严格验收上游；D 编号证据和写入路径提示；不扩张权限。

## 07. `subagent-orchestration/src/write-lock.ts`

[subagent-orchestration/src/write-lock.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-orchestration/src/write-lock.ts) · **双向写锁**

- 主要符号：`pathKey`、`ownerKey`、`activeWriteOwner`、`trackParentWrite`、`hasParentWriteConflict`、`checkBatchWrites`
- 职责：路径归一化、同会话 exact/tree 占位、DAG 传递闭包、引用计数释放。

## 08. `subagent-contract/src/task-contract.ts`

[subagent-contract/src/task-contract.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-contract/src/task-contract.ts) · **契约**

- 主要符号：`parseTaskContract`、`normalizeFactKey`、`SubagentRequestError`、`RESEARCH_SPEC/DELEGATE_SPEC/RECOVER_DELEGATION_SPEC`
- 职责：输入严格校验；Schema 与实际约束；未知字段拒绝。

## 09. `subagent-contract/src/role-budget.ts`

[subagent-contract/src/role-budget.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-contract/src/role-budget.ts) · **角色与预算**

- 主要符号：`ROLES`、`budgetLimits`、`TokenBudget.reserve/settle/exhausted/inputRoom`
- 职责：角色工具范围；步数、调用数、累计 token、时限；预扣与结算。

## 10. `subagent-contract/src/progress-blockers.ts`

[subagent-contract/src/progress-blockers.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-contract/src/progress-blockers.ts) · **进度看门狗**

- 主要符号：`emptyProgress`、`waitForCleanup`、`TaskWatchdog.progress/pause/close/stopLoop/arm`、`stopReason`
- 职责：单调时钟；idle、取消宽限、重复输出中止；终态映射。

## 11. `subagent-contract/src/result-contract.ts`

[subagent-contract/src/result-contract.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-contract/src/result-contract.ts) · **验收**

- 主要符号：`unwrapJsonOutput`、`readSubagentReply`、`savedToolExcerpts`、`readReviewConcern`、`readReviewDecision`、`assessResult`、`evidenceContains`、`matchesMeasurement`、`resultToolStatus`、`formatTaskResult`
- 职责：解析结构化输出、查证据与事实键、校验引文、输出状态。

## 12. `subagent-guardrails/src/capability-scope.ts`

[subagent-guardrails/src/capability-scope.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-guardrails/src/capability-scope.ts) · **能力边界**

- 主要符号：`resolveRevisionFile`、`resolveWriteTarget`、`capabilityScope`、`readPath/writePath/checkUrl/find（返回对象）`
- 职责：父工具×角色×禁用×资源约束；微调/续聊；沙箱能力裁决。

## 13. `subagent-guardrails/src/context-boundary.ts`

[subagent-guardrails/src/context-boundary.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-guardrails/src/context-boundary.ts) · **上下文**

- 主要符号：`selectContext`、`boundedContext`、`readEvidence`、`planChildCompaction`、`validateChildCompaction`、`READ_EVIDENCE_SPEC`
- 职责：显式继承、请求副本压缩、证据回读、历史压缩验证。

## 14. `subagent-guardrails/src/loop-guard.ts`

[subagent-guardrails/src/loop-guard.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-guardrails/src/loop-guard.ts) · **循环检测**

- 主要符号：`StreamRepetition.append/repeatedTail`、`beforeRepeatedTail`、`ToolRepetition.previous/record/endStep`
- 职责：重复尾部检测、重复结果索引、连续两轮无新结果。

## 15. `subagent-child/src/child-prompt.ts`

[subagent-child/src/child-prompt.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-child/src/child-prompt.ts) · **提示词**

- 主要符号：`makePrompt`、`buildInitialMessages`
- 职责：构建角色/契约/范围/事实/证据与恢复历史，返回消息和 referenceIndex/prefixCount。

## 16. `subagent-child/src/child-runner.ts`

[subagent-child/src/child-runner.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-child/src/child-runner.ts) · **单任务引擎**

- 主要符号：`runSubagentTask`、`runSteps`、`runCall`、`checkpoint`、`advance`、`confirm（局部）`
- 职责：初始化、模型异步流、工具调用、预算、证据、审批、检查点、结算。

## 17. `subagent-child/src/child-maintenance.ts`

[subagent-child/src/child-maintenance.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-child/src/child-maintenance.ts) · **维护协程**

- 主要符号：`compactChildHistory`、`reviewCandidate`
- 职责：在同一子任务预算和追踪下进行压缩与候选复核。

## 18. `subagent-child/src/scoped-tool-executor.ts`

[subagent-child/src/scoped-tool-executor.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-child/src/scoped-tool-executor.ts) · **工具执行**

- 主要符号：`scopedToolSpecs`、`executeScopedTool`、`codeOutcome`、`referencedRevisionFile`、`lookupSignature`、`documentExcerpt`、`resultSource`
- 职责：二次参数/事实/路径校验；查询认领；审批；调用工具；回执提取。

## 19. `subagent-recovery/src/runtime-types.ts`

[subagent-recovery/src/runtime-types.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-recovery/src/runtime-types.ts) · **运行类型**

- 主要符号：`mayHaveWritten`、`recoverable`、`abortable`、`ResearchContext`、`RunningTask`、`ChildChat`、`PendingApprovalStore`、`DelegatedLookupClaimer`
- 职责：共享运行期接口、恢复判定、取消 Promise.race。

## 20. `subagent-recovery/src/ownership-claim.ts`

[subagent-recovery/src/ownership-claim.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-recovery/src/ownership-claim.ts) · **任务存储**

- 主要符号：`canAccessTasks`、`settleInterrupted`、`isFileRevision`、`latestTaskRetry`、`getTaskThreadState`、`listRecoverableDelegations`、`listRunningDelegations`、`listSubagentThreads`、`subagentName`、`getSubagentTask`、`getInterruptedWrite(s)`、`setSubagentChatActive`、`listSubagentTasks`、`registerTask`、`startQueuedTask`、`checkpointTask`、`settleTask`
- 职责：SQLite 所有权、幂等登记、executor 条件、线程/尝试链、投影、检查点及结算。

## 21. `subagent-recovery/src/write-verification.ts`

[subagent-recovery/src/write-verification.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-recovery/src/write-verification.ts) · **磁盘核验**

- 主要符号：`verifyTaskWrites`、`canSafelyRecoverWrites`
- 职责：只读文件哈希比较；禁止不安全恢复。
