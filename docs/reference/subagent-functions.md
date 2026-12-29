# Subagent 函数与文件索引

> 2026-12-24（日本） · `feat/subagent-recovery` · `adfd6e1` 加本轮工作区修改。异步协作见[图 09](../diagrams/subagent/09-async-delegation.svg)。历史行号与外链保留原提交基线。

下方保留 21 个历史文件的基线索引。新增 capacity.ts、task-board.ts 和 mail.ts，当时共 24 个实现文件。最新签名和宿主调用见文末。

## 01. `src/subagent.ts`

[src/subagent.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/src/subagent.ts) · **统一入口**

- 主要符号：`DELEGATE_SPEC / RESEARCH_SPEC / RECOVER_DELEGATION_SPEC / MANAGE_SPEC`、`delegationService`、`SubagentOrchestrator`、`runSubagentTool`、`DelegationContext / ResearchContext（类型）`
- 职责：将公共协议、编排器和上下文类型重新导出，无独立执行逻辑。

## 02. `subagent-orchestration/src/tool-adapter.ts`

[subagent-orchestration/src/tool-adapter.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-orchestration/src/tool-adapter.ts) · **工具协议适配**

- 主要符号：`runSubagentTool`、`delegationReceipt`、`delegationJson`
- 职责：解析 JSON、选择注入服务或 standalone；三种工具分支（含预检阶段排除同父轮已尝试失败的 `ctx.origin.inputId` 项）；收集结果并序列化回执。

## 03. `subagent-orchestration/src/orchestrator.ts`

[subagent-orchestration/src/orchestrator.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-orchestration/src/orchestrator.ts) · **任务编排**

- 主要符号：`start`、`startPlan`、`recoverTasks`、`continueTask`、`registerAssignments`、`prepare`、`queueAfter`、`launch`、`activeWriteOwner`、`trackParentWrite`、`sendMessage`、`cancel`、`isBusy`、`pendingApproval`、`cancelSession`、`close`
- 职责：原子登记（含同父轮已尝试失败任务拒绝 409、微调前原读范围 `readScope` 保留与还原、长引用指纹及正常中断未答消息回捞）、能力范围、指纹、DAG、运行项、取消和关闭。

## 04. `subagent-orchestration/src/delegation-policy.ts`

[subagent-orchestration/src/delegation-policy.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-orchestration/src/delegation-policy.ts) · **准入与父轮**

- 主要符号：`admitDelegation`、`parseDelegationPlan`、`validTaskKey`、`DelegatedLookups.claim`、`ParentDelegation.assertOpen/track/close/validate/assign`
- 职责：`admitDelegation` 校验顶层委派与角色工具白名单；越界时返回任务名、当前角色、越界工具、允许集合与修正指引（保留“请求的工具超出子 Agent 角色范围”子串）。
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
- 职责：父工具×角色×禁用×资源约束；微调/续聊（`readPath` 对尚未创建的 `readOnlyFiles` 放行至工具报错相对路径、不泄露宿主机绝对路径）；沙箱能力裁决。`roots` 为空（`paths: []` 或新建文件未传 `paths`）时隐藏 `list_files`/`glob` 避免盲调必拒。research 仅对 writePaths 开放写入，review/analysis 声明写入和只读续聊越权均返回 403。

## 13. `subagent-guardrails/src/context-boundary.ts`

[subagent-guardrails/src/context-boundary.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-guardrails/src/context-boundary.ts) · **上下文**

- 主要符号：`selectContext`、`boundedContext`、`readEvidence`、`planChildCompaction`、`validateChildCompaction`、`READ_EVIDENCE_SPEC`
- 职责：显式继承、请求副本压缩、证据回读、历史压缩验证。

## 14. `subagent-guardrails/src/loop-guard.ts`

[subagent-guardrails/src/loop-guard.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-guardrails/src/loop-guard.ts) · **循环检测**

- 主要符号：`StreamRepetition.append/repeatedTail`、`beforeRepeatedTail`、`ToolRepetition.previous/record/endStep`
- 职责：重复尾部检测、重复结果索引、连续六轮无新结果。

## 15. `subagent-child/src/child-prompt.ts`

[subagent-child/src/child-prompt.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-child/src/child-prompt.ts) · **提示词**

- 主要符号：`makePrompt`、`buildInitialMessages`
- 职责：构建角色/契约/范围/事实/证据与恢复历史，返回消息和 referenceIndex/prefixCount。`makePrompt` 明确提示：同一份已读取的受控工具证据包含本任务负责的多条事实时，可直接复用证据编号并分别给出准确原文，无需为切换 `factKey` 重复读取同一文件。

## 16. `subagent-child/src/child-runner.ts`

[subagent-child/src/child-runner.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-child/src/child-runner.ts) · **单任务引擎**

- 主要符号：`runSubagentTask`、`runSteps`、`runCall`、`checkpoint`、`advance`、`confirm（局部）`
- 职责：初始化、模型异步流、工具调用、预算、证据、审批、检查点、验证欠账跨代保留（`verificationPending`）与增量补证结算。

## 17. `subagent-child/src/child-maintenance.ts`

[subagent-child/src/child-maintenance.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-child/src/child-maintenance.ts) · **维护协程**

- 主要符号：`compactChildHistory`、`reviewCandidate`
- 职责：在同一子任务预算和追踪下进行压缩与候选复核。

## 18. `subagent-child/src/scoped-tool-executor.ts`

[subagent-child/src/scoped-tool-executor.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-child/src/scoped-tool-executor.ts) · **工具执行**

- 主要符号：`scopedToolSpecs`、`executeScopedTool`、`codeOutcome`、`referencedRevisionFile`、`lookupSignature`、`documentExcerpt`、`resultSource`
- 职责：二次参数/事实/路径校验；查询认领；审批；调用工具；回执提取。

## 19. `subagent-recovery/src/runtime-types.ts`

2026-12-25 主线整合（`27eebdb`、`5af2600`）。`recoverable(task, paused, verifications?, branched = false)` 是同步判断，供工具预览和编排器登记前共用。分叉且缺少原分工时返回 false。另由调用方核对活动线程和上游。子任务压缩入口 `compactChildHistory(..., keep = 0)` 从执行器接收最终交付预留 Token，压缩输入和输出都受该额度约束。

[subagent-recovery/src/runtime-types.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-recovery/src/runtime-types.ts) · **运行类型**

- 主要符号：`mayHaveWritten`、`recoverable`、`abortable`、`ResearchContext`、`RunningTask`、`ChildChat`、`PendingApprovalStore`、`DelegatedLookupClaimer`
- 职责：共享运行期接口、恢复判定、取消 Promise.race。

## 20. `subagent-recovery/src/ownership-claim.ts`

[subagent-recovery/src/ownership-claim.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-recovery/src/ownership-claim.ts) · **任务存储**

- 主要符号：`canAccessTasks`、`settleInterrupted`、`isFileRevision`、`latestTaskRetry`、`getTaskThreadState`、`listRecoverableDelegations`、`listRunningDelegations`、`listSubagentThreads`、`subagentName`、`getSubagentTask`、`getInterruptedWrite(s)`、`setSubagentChatActive`、`listSubagentTasks`、`registerTask`、`startQueuedTask`、`checkpointTask`、`settleTask`
- 职责：SQLite 所有权、幂等登记（含同键 `objective`/`taskKey` 校对）、executor 条件、线程/尝试链、投影、`getInterruptedWrite(s)` 对齐 `RETRYABLE_TASK_STATUSES`、检查点及结算。

## 21. `subagent-recovery/src/write-verification.ts`

[subagent-recovery/src/write-verification.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-recovery/src/write-verification.ts) · **磁盘核验**

- 主要符号：`verifyTaskWrites`、`canSafelyRecoverWrites`
- 职责：只读文件哈希比较；禁止不安全恢复。

## 22. 恢复与补证调用索引

| 源文件及函数 | 调用与结果 | 副作用和失败路径 |
|---|---|---|
| [orchestrator.ts](../../packages/subagent/subagent-orchestration/src/orchestrator.ts) · prepare / launch | 同步准备契约和长引用指纹，按原 ID 重投未答消息，返回记录及完成 Promise | 登记冲突回滚，完成后释放运行项和计时器 |
| [ownership-claim.ts](../../packages/subagent/subagent-recovery/src/ownership-claim.ts) · registerTask / read | 比较去重键指向的记录、契约指纹、目标与编号，读取快照 | 同步 SQLite 操作，冲突抛出 409 |
| [child-runner.ts](../../packages/subagent/subagent-child/src/child-runner.ts) · needsVerification / snapshotReferences | 两个同步闭包分别返回待验证标记、预览和引文列表 | 由 checkpoint 写入快照，原文 Map 只留在任务中 |
| [context-boundary.ts](../../packages/subagent/subagent-guardrails/src/context-boundary.ts) · selectContext / readEvidence | 显式引用生成预览、证据和原文 Map，按编号和偏移或关键字同步分页 | 缺失引用、越权、越界返回错误。受工具步数和令牌预算约束 |
| [result-contract.ts](../../packages/subagent/subagent-contract/src/result-contract.ts) · assessResult | 执行器用首份验收结果作为 carried，返回重新核对的事实、验收项和缺口；同任务内 `factKey` 属于 `contract.factKeys` 的受控工具证据可复用支撑多条本任务事实 | 不访问数据库，不从旧值覆盖显式无效引文，继续拒绝域外/无标签工具证据与越界事实 |

对应回归见 [recovery-boundaries.test.mjs](../../packages/subagent/test/recovery-boundaries.test.mjs) 和 [brute-force-round5.test.mjs](../../packages/subagent/test/brute-force-round5.test.mjs)。

## 2026-12-24 异步分工函数增量

源路径相对 packages/subagent。关联测试为 test/async-delegation.test.mjs，兼容测试为 test/subagents.test.mjs。

| 文件与入口 | 调用链、入参和结果 | 副作用及错误 |
|---|---|---|
| src/subagent.ts 与 subagent-contract/src/task-contract.ts | 门面新增 MANAGE_SPEC、delegationService。SIGNAL_SPEC 仅供子执行器。DELEGATE_SPEC 增加分工字段 | 工具说明由父轮及分支按权限注入 |
| subagent-orchestration/src/delegation-policy.ts | parseDelegationPlan(raw) 同步返回 dispatch、external、channels、scheduling 与原计划。ParentDelegation.ownBackground(group, finished) 跟踪子组，close(detach?: boolean) 异步释放 | 非法类型、频道、依赖和未声明的后台写在启动前拒绝。正常移交才允许后台组继续 |
| 同目录 orchestrator.ts | constructor(limits?: Partial<CapacityLimits>)。startPlan 返回 plan/assignments，attachBackground(ctx,parent,id) 和 addDependency(ctx,parent,id,source) 同步返回 void。queueAfter 等待追加边，launch 绑定容量和协作回调 | 复用原事务、权限和写锁，跨会话或已领取后不能改边 |
| 同目录 capacity.ts | ChildCapacity.bind(ctx,signal,watchdog,priority=0,onWait?): ResearchContext。acquire(keys,signal,watchdog,priority=0,onWait?,maxConcurrency?) 返回释放函数的 Promise，pump() 同步分配 | 取消从 Set 移除或归还 Map 计数。普通、压缩、复核模型流共用包装器 |
| 同目录 task-board.ts | TaskBoard.bind、validate、attach、upstream、checkEdge 同步校验和索引。endpoint(record) 产生协作接口。post/send 入队，until(ready,ms,signal) 异步等待，notify 派发，inspect(ids,args,signal) 返回查询快照，drain() 返回未读终态摘要 | 单父轮游标，先查后订阅，条件无解立即返回。消息等待回溯查环，异常释放监听 |
| 同目录 tool-adapter.ts | delegationService(injected?) 返回同一注入或备用服务。runSubagentTool 异步分派 manage(args,ctx,service) 生成单条回执 | 越权拒绝，等待超时不取消，取消请求与最终结算分开 |
| subagent-recovery/src/ownership-claim.ts 与 runtime-types.ts | registerTask 对比调度元数据。updateQueuedPlan(owner,record,ids,task?) 条件写库。RunningTask.replan 同步更新等待集合 | 更新失败抛 409，拒绝旧契约重放 |
| subagent-child/src/child-runner.ts | runSubagentTask 的 runCall 处理 agent_signal 和脚本配额。assessResult 核对阶段事实，fileCommitted 发布版本 | 受原预算、信号和超时约束，消息不能生成工具证据 |
| ../agent-loop/src/run.ts | executeTurn 注册 manage_agents，collectOutstanding() 为异步生成器，runAgent 在 finally 判断是否移交 | 主脚本占用工作区，补收期间转发审批，未读终态经 check 反馈进入下一次决策 |

### 运行中调整与跨轮调用（adfd6e1 加 2026-12-24 本地变更）

| 源码 | 函数、输入、返回和调用者 | 约束、错误和释放 |
|---|---|---|
| subagent-orchestration/src/orchestrator.ts | manage → replan(ctx,parent,id,action,value) 同步改图。queueAfter → stage → validateStage，launch 调用 runSubagentTask | 新 revision 中止旧等待。提前计算与重算复用同一超时和写锁 |
| 同目录 task-board.ts | checkRemoval(target,source) 返回剩余 ID，alternative(record) 查备选句柄，stage(id,spec,signal) 异步等版本。takeDecisions() 返回 string[]，drain(final=true,signal?) 异步返回摘要 | 不可破坏串行写入，信件按实际交付登记，等待清理定时器和信号 |
| 同目录 capacity.ts | resizeModelCapacity → resize(changes) 同步调额。bind 包装流，feedback(key,error?) 收缩或恢复，ceiling(key) 返回上限 | 非正整数抛 RangeError，缩容不取消在途流，释放时清理闲置租户 |
| subagent-recovery/src/mail.ts | TaskBoard 调用 postLetter(owner,sender,recipient,kind,text,replyTo?) 返回 ID，receiveLetter(owner,id,recipient) 登记收取。manage 调 mailHistory(owner,id) 返回有序行 | 同步 SQLite。身份不符或重复答复拒绝，历史查询不登记已读 |
| subagent-recovery/src/ownership-claim.ts | completedWriteHash(owner,id,path) 返回最终版本或 undefined。backgroundGroups() 返回可恢复组迭代器，reclaimBackground(owner,prior,fingerprint) 返回原 ID 新句柄所用记录，releaseBackground(id) 标记停机 | 条件更新，重新领取失败回滚。主动取消、耗尽预算或不安全写入不重放 |
| ../runtime/src/background.ts、bootstrap.ts | backgroundContext(owner) 异步装配上下文（含独立 `trace` 记录器与 `commandApproval`）。启动调用 restoreBackground(resolve) 返回 resumed、deferred 两个 ID 数组。退出调用 close(true) 等待收尾 | 权限重查、过期过滤、按分支/子图隔离失败，服务启动不等待模型完成 |
| subagent-child/src/child-runner.ts | runSubagentTask(input) 异步返回 TaskRecord。阶段换版时递归一次并携带 recompute | 不重置步骤、工具、token 或超时，丢弃陈旧推导 |

## 共享路径解析依赖（2026-12-25，429cc15 本地集成）

`packages/workspace/src/access.ts` 的 `resolvePath(workspace: string, p: string | undefined, mode: "read" | "write"): Resolved` 由 `capability-scope.ts`、`scoped-tool-executor.ts` 和 `write-verification.ts` 调用。空路径默认为当前工作区，显式 `~\` 前缀下的反斜杠先转换成目录分隔符。函数同步查询本地文件系统，用 `real` 解析已存在的父目录，不创建文件或长期持有句柄。

返回值的 `full: string` 供实际访问，`shown: string` 供展示，`inWorkspace: boolean` 标记是否在工作区内。越出授权范围或试图向只读目录写入会抛错。调用方还须核对任务级权限。路径展开和越界拒绝见 `packages/tools/test/tools-hardening.test.mjs`。

## 子任务审批入口（2026-12-25，main@5fec41a 本地改动）

`packages/agent-loop/src/run.ts` 的 `ExecCtx.confirm(callId, tool, req, signal?, onPending?, approvalPolicy?)` 返回 `Promise<boolean>`。主工具使用登记名，委派回调使用实际子调用的 `child:工具名`，继续转发取消信号和待审批通知。子任务从 scope.find 取得策略，经 `subagent-recovery/src/runtime-types.ts` 的 ResearchContext.confirm 末尾可选参数 `approvalPolicy?: ToolMeta["approvalPolicy"]` 传递。主轮使用派发时取得的元数据。`packages/subagent/subagent-child/src/child-runner.ts` 的独立入口没有父轮回调时使用同样的工具名规则。结束时清理通知并恢复计时。授权以同账号、同会话、同作用域工具为单位，同会话不同子任务可复用同名子工具的临时许可。参见[授权与控制接口](terminal-runtime.md)和 `packages/permissions/test/approvals.test.mjs`。

## 2026-12-25 · 工作流函数索引

`7b764b5` 加本轮工作区修改。当前 30 个 TypeScript 实现文件，旧索引中的 orchestrator.ts 方法以本节为准。相对路径从 packages/subagent 开始。

| 文件与入口 | 输入、输出、调用及资源边界 |
| --- | --- |
| subagent-contract/src/task-machine.ts | TaskMachine.initial(deadline) → MachineTask。reduce(task,event,facts) 与 escalate(task,intent) 同步返回新快照，非法事件抛错。compareProjection(task,status) 返回匹配与阶段可知性 |
| subagent-orchestration/src/plan-compiler.ts | parseDelegationPlan 校验契约、任务键、输出、依赖、阶段与备用来源。PlanCompiler.compile(input,disabled,resolve) 同步返回 plan、external、readOnly，失败不派发。delegation-policy.ts 保留解析导出和 ParentDelegation，ownBackground 接收移交回调，close(true) 调用 |
| subagent-orchestration/src/orchestrator.ts、workflow-engine.ts | 兼容类继承 WorkflowEngine。构造参数为可选容量、模式、旁路订阅。start、continueTask、startPlan 同步返回句柄，single、registerAssignments、admit 在事务内登记。replan 修改排队计划。recoverTasks 和 restoreBackground 异步重建依赖（按分支隔离故障，detached 保留 trace 且收紧审批为 ask）。routedContext 按角色解析专用模型并写入指纹与 providerId。reconcileWriteReview 人工解除 external_effect 写锁。pruneHistory 委托清理过期终态工作流冗余事件与旧计划。cancel 先登记停止，close 等待运行项释放 |
| subagent-orchestration/src/task-scheduler.ts、capacity.ts | queueAfter(prepared,upstream,ctx,parent) → Assignment。按直接上游完成事件唤醒，改图中止旧控制器。launch(prepared,ctx,parent?) 绑定凭据、超时、聊天、容量、角色路由/维护模型和子执行器。ChildCapacity.bind 可接收 onWait，真正排队时才登记，领取和取消释放等待；`withStreamTimeout` / `isCapacityBound` 让压缩与复核超时在获取容量额度后再起算。finally 清理看门狗、定时器与运行表 |
| subagent-orchestration/src/shadow.ts | observeShadow(assignment,report?) 订阅现有 finished，传出 ShadowReport，失败不干扰原任务 |
| subagent-recovery/src/workflow-store.ts | inspectWorkflowTask(owner,id) → Cursor 或 undefined。readWorkflowEvents(owner,workflowId,after=0,taskId?: string) 每页最多 200 行。enroll、claimQueued、revisePlan、finishWorkflow、interruptWorkflow、reclaimWorkflow、restoreAccepted 在登记、改图、结算、恢复事务中调用。move 计算转换，save 对比版本和序号再追加事件 |
| 同上 | leaseFor 与 ownsAttempt 获取和核对凭据。park 返回一次唤醒闭包。beginVerification、replaceStage、requestCancel、handOff 分别登记候选、换版、取消和移交。同步事务失败回滚，无网络 I/O |
| subagent-recovery/src/ownership-claim.ts、subagent-orchestration/src/write-lock.ts | updateQueuedPlan 返回下一任务版本，startQueuedTask 校验预期版本和阶段准入。checkpointTask、settleTask 接收可选 Lease。settleInterrupted 与失主处理同事务。pendingWriteReviews(owner) 仅锁定 `state='blocked'` 且 `blocker='external_effect'`（或失主 `running`）且无 `retry:<id>` 的路径，WriteLockCoordinator 在父写与批次准入时检查。reconcileWriteReview(owner, id) 通过 `reconciled_cancel` 或 `abandoned` 解除锁定并清除 blocker/stopIntent；`inspectWorkflowTasks` 批量投影 `TaskWorkflowView`；`pruneWorkflowHistory` 仅裁剪过期终态工作流历史；`beginRetryBackoff` / `resumeAfterBackoff` 支撑瞬时故障指数退避与代次递增；HTTP `GET ?workflowId=&after=` 返回增量事件，`PATCH ?taskId=<id>` 支持 `{ acknowledgeWrites: true }` |
| packages/protocol/src/lib/settings.ts、packages/llm/src/index.ts | `SUBAGENT_MODEL_ROLES` 与 `resolveSubagentModel` 校验角色模型覆盖并在连接缺失时回退；`makeSubagentResolver` 为聊天、独立接口和后台恢复统一装配 `resolveProvider` |
| subagent-child/src/child-runner.ts | runSubagentTask(input) → Promise&lt;TaskRecord&gt;。suspend 记录审批、消息和最终输入等待。换版最多重算一次并沿用原预算，信号取消后不唤醒已停止的执行者 |

验证入口见[测试索引](subagent-tests.md)。工具实现、终端和前端接口未随此次改动重写。

## 2026-12-25 增补（`243ccba` 工作区）

- `budgetLimits(role,input,contextWindow)` 同步补齐双阈值。`ChildCapacity.connectionLimit(maxConcurrency?)` 计算上限，`feedback(key,maxConcurrency,sample)` 用 busy、slow、fast、error 调整内存配额。`bind` 返回的异步流在领取额度后起算首片时限，`finally` 清定时器并释放配额。
- `assessResult` 在证据过滤后调用 `emptyFinding(value: string)`。`readReviewConcern(text,excerpts,verified=false)` 返回待复核歧义或 undefined。`ParentDelegation.validate(records,statusOf?)` 冲突时调用 `readTaskStatus(owner,id): TaskStatus | undefined`，按会话和用户只读状态列，拒绝重复登记并提示可用入口。
- `packages/agent-loop/src/args.ts` 中 `parseToolArgs(raw)` 解析失败后用 `repairObject` 同步得到修复文本和原文偏移数组。`syntaxOffset` 优先用解析器位置，再尝试 V8 的错误片段，不能定位时回退到末尾。报错窗口左右各最多 80 个 UTF-16 码元。`normalizeArgs` 仅回写成功修复的参数。
- `packages/ui/src/lib/client.ts` 中 `workflowEvents(id,workflowId,after,signal,taskId?)` 异步读取事件与下一游标。路由把 taskId 传入 `readWorkflowEvents` 的第 4 个参数。条件由固定 SQL 片段与绑定参数构成。
- `evals/checks.mjs` 中 `hasAnswerNumber(answer,expected)` 比较完整数字。`checkTraceSelection(filename,sessionId)` 只读 SQLite，按 rowid 逐条解压请求并检查统计归属，成功返回 null，失败返回诊断，finally 关闭数据库。`run.mjs` 用可取消定时器在相邻执行间等待。

## 2026-12-25 回放与压测判分接口（`243ccba` 工作区）

- `packages/llm/src/providers/openai-compatible.ts` 导出同步纯函数 `replayArguments(raw: string): string`。复用 `isCompleteJson` 验证，合法字符串保持字节表示，非法值返回 `"{}"`。调用方为本文件的 `toOpenAI` 和 `openai-responses.ts` 的 `toResponsesInput`，不用于执行工具或解析入站流。
- `makePrompt` 由 `buildInitialMessages` 调用，使用传入的事实键生成结构化样例。`runSubagentTask` 的内部 `runSteps` 在收尾时追加允许键提示，不增加模型轮数和权限。
- `evals/checks.mjs` 的 `hasAnswerJson(answer, expected)` 返回指定属性是否逐项相等，非法 JSON 返回 false。`checkSubagentTasks(tasks, checks, add)` 将数量上下界、全量完成和指定状态逐项提交给 `grade` 的回调，沿用独立判分。

## 2026-12-25 新增及调整入口（`cbfd0f0` 加本轮修改）

- `delegation-policy.ts` 的 `workSignature(task)` 同步返回签名或 undefined。`ParentDelegation.validate` 先验证事实归属，再判断独立只读重复，`assign` 仅在事务成功后登记。签名表属于一个父轮。
- `ownership-claim.ts` 的 `checkGoalBudget(owner: TaskOwner, records: TaskRecord[]): void` 由 `WorkflowEngine.admit` 在登记事务中同步调用。只检查含新任务的目标，超额 409，非法配置 503。`inspectWorkflowTasks` 读取跨批标识。
- `plan-compiler.ts` 的 `parseDelegationPlan` 校验选择器。`result-contract.ts` 的 `assessResult` 识别纯漏报，`canSupplyFacts(status, role, result, keys): boolean` 无副作用。`dependencyIssue` 返回阻断原因或 undefined。`TaskScheduler` 异步等待终态，`withDependencyContext` 投影指定键，`bindings` 在领取、完成时核对来源。
- `ChildCapacity.acquire` 在 grant 同步通知，`bind` 在模型首片时填充数据并沿原路径归还槽位。`child-runner.ts` 在退避前结算已有输出。`workflow-store.ts` 的 `beginRetryBackoff(owner, id, lease, delayMs): boolean` 最后一项改为相对毫秒数，事务中检查租约与截止时间。
- `evals/checks.mjs` 的 `workflowMetrics(filename, sessionId)` 按会话同步读取 SQLite 元数据并关闭只读连接，缺失或读取失败返回 undefined。`checkSubagentTasks(tasks, checks, add, metrics)` 追加依赖或并发断言。`evals/run.mjs` 在成功和失败时采集，报告保留父会话历史口径。

## 2026-12-26 · 703728f 工作区增量索引

| 源码和接口 | 调用与边界 |
|---|---|
| subagent-orchestration/src/plan-compiler.ts · parseDelegationPlan(raw) | 同步生成缺省字段、精确审阅依赖及 feedback 双向元数据。仅调整局部副本，冲突在登记前抛错。PlanCompiler.compile 同步检查禁用能力。 |
| subagent-orchestration/src/workflow-engine.ts · registerAssignments / startPlan | 事务内验证联调双方同批、同为新建或重放，权限冲突回滚。启动后把联调双方挂入 TaskBoard。 |
| subagent-orchestration/src/task-board.ts · resolveId(id: string): string | 工具适配器管理任务时先认真实 ID，再找唯一的本轮 async 短键。歧义报错，未识别的 ID 仍按原跨轮归属校验。 |
| 同文件 · sync(record, action, signal) | endpoint 绑定记录，异步返回事件，写入信箱并等待条件。对端结算触发通知，超时、取消均清理监听器。all 和 async 都可驱动。 |
| subagent-child/src/child-runner.ts · runSubagentTask / runSteps | 读写回执、命令状态和版本计数推动联调。等待下一版本在命令槽领取之前。对端退出和超限返回 dependency。校验失败不得转 completed。 |
| subagent-contract/src/role-budget.ts · budgetLimits / TokenBudget.reserve | 同步计算角色预留及显式限额，缺省免累计扣减。旧行仍沿已有 limits。 |
| agent-loop/src/guard.ts · CallGuard.disabled(name: string): boolean | 同步读取连续失败计数，run.ts 构造下一步工具表时撤下已熔断的委派工具。 |
| agent-loop/src/steer.ts · Progress.shouldClose | endStep 后同步判断连续无进展是否达到 12 轮，新增成功结果清零。 |

### 2026-12-26 · UI 合并（7acf541 + dbb6121）

- `apps/server/src/routes/api/sessions/[id]/agent/subagents/route.ts` 的 GET 异步处理线程查询，校验会话后按页批量装配工作流、锁和审批。分页游标与事件查询仍独立，失败沿用 requestFailure。
- `packages/ui/src/lib/subagent-store.ts` 的 useSubagentSession 返回 syncTask(record: TaskRecord)，同步安排当前会话两组分页状态更新。省略工作流或写锁的动作回执沿用列表旧值。刷新由 useEffect 的 AbortController 与定时器管理，切换会话清理。
- `packages/ui/src/components/subagent/SubagentConversation.tsx` 的 acknowledgeWrites() 返回 Promise<void>，用户操作后调用 api.acknowledgeSubagentWrites 并通知 onSyncTask，保留核验详情。错误进组件提示，finally 解除发送忙状态。SubagentConsole 与详情共用 SubagentTasks 的 formatSubagentStatus。

## 2026-12-28 · V2 函数与组件索引增量（`c286e8f` 工作区）

| 文件与入口 | 职责、调用与边界 |
| --- | --- |
| `packages/protocol/src/lib/settings.ts` · `normalizeSubagentModels` / `resolveSubagentModel` | 兼容对象与旧字符串格式解析 `SubagentModelSelection`，非默认档位缺失时回退 `default` 并按 `reasoningOptions` 校验 `effort`。 |
| `packages/llm/src/index.ts` · `makeSubagentResolver` | 解析子智能体模型时同步透传 `reasoningEffort: resolved.effort`，支持主/子异构模型+思考强度调用。 |
| `packages/subagent/subagent-orchestration/src/write-lock.ts` · `acquireChildWrite` | 运行时动态写锁获取入口，按实际写入路径与同会话/父轮/其他活跃子任务互斥，返回释放函数并登记至 `RunningTask.activeWriteLocks`。 |
| `packages/subagent/subagent-guardrails/src/capability-scope.ts` · `capabilityScope` | 直接从 `packages/tool-runtime/src/types.ts` 导入 `resolveToolMeta`（避免测试夹具 mock `index.ts` 缺失导出），按 `ToolMeta.effect` 自动继承父工具；从 `PARENT_ONLY_TOOLS` 移出并显式放行 `todo_write`；`run_python`/`run_command` 均开放 `seatbelt` 与 `docker`。 |
| `packages/subagent/subagent-orchestration/src/tool-adapter.ts` · `manage_agents` | 收敛为 4 动作：`status`、`wait`（`all` \| `any`）、`cancel`、`send`。已移除 `RESEARCH_SPEC`、`SIGNAL_SPEC` 与图修改/信箱历史等旧动作。 |
| `packages/subagent/subagent-recovery/src/ownership-claim.ts` · `listSubagentThreads` | 聚合线程列表时同步返回 `parentCallId`、`taskKey`、`writtenPaths`、`artifactIds`。 |
| `packages/ui/src/components/shared/ModelPicker.tsx` · `ModelPicker` | 自 `ComposerBar.tsx` 抽取的共享模型与思考强度选择器（支持可选 `followMain` 动作），1:1 复用于主对话 `ComposerBar.tsx` 与右侧 `SubagentConsole.tsx`。 |
| `packages/ui/src/components/chat/ChatPane.tsx` · `DelegationDispatchCards` | 在对话流内渲染 Claude 风格子智能体派发卡片（`{brief} 已分发给 {agentName}`、实时状态、文件/产物计数），点击经 `onOpenSubagent` 在右侧 `RightWorkbench` 打开对应子智能体。 |
| `packages/ui/src/components/subagent/SubagentConversation.tsx` · `subagent-deliverables-bar` | 在子智能体对话面板内渲染可点击的产出物与写入文件栏（HTML/网页/应用产物与磁盘文件）。 |
| `packages/ui/src/components/trace/Trace.tsx` · 任务规划与思考三层布局 | 固定按「顶行（思考展开按钮 + `{done}/{total} steps` 进度胶囊）→ 中层（圆角任务规划清单卡 `.trace-plan-card`）→ 底层（点击展开的详细思考过程与工具轨迹）」渲染，主对话与子智能体嵌套面板均生效（修复 `namesOnly` 隐藏推理正文）。 |
| `packages/ui/src/components/project/ProjectModal.tsx` / `ProjectHome.tsx` | 新建项目弹窗集成顶部 `IconPicker`、分组配置（基本信息 / 协作与上下文 / 存储位置）与「多智能体默认开启」说明并持久化 `icon`；项目主页芯片展示记忆模式、共享状态、`rulesFile` 与「多智能体协同已就绪」。 |

## 2026-12-28 · 管理页入口（c805ad3 工作区）

- `packages/ui/src/components/subagent/SubagentThreads.tsx` 的 `ThreadName({task: SubagentThread})` 同步返回图标及省略名称的 JSX，供预览、汇总、管理页共用，无请求或定时器。
- `packages/ui/src/components/subagent/SubagentConsole.tsx` 的 `SubagentConsole(props)` 在 agents 页签内同步渲染列表、文件或统计。顶部刷新触发 onRefresh 及 treeRev 递增。加号仅在 enabled 且未归档时调用 onCreateSubagent，模型选择随草稿对话显示。打开具体线程和文件走 onSelect、onOpenView。停止和重试仍由异步 stopTask、retryTask 管理，失败显示 actionError，finally 清 busyId。

## 2026-12-28 · 子任务读取预算（aeed17d 工作区）

- `packages/subagent/subagent-child/src/scoped-tool-executor.ts` 的 `executeScopedTool` 异步传递现有 `ResearchContext.contextWindow?: number`，无新模型参数。`documentExcerpt(raw: string, offset: unknown)` 同步解析为 `{text: string, next: string}`，非文档回执返回 undefined。next 只用于模型提示。
- `packages/subagent/subagent-child/src/child-runner.ts` 读取成功文件页时保留完整 JSON，文档保留 text，其余回执受 `packages/subagent/subagent-recovery/src/runtime-types.ts` 的 `MAX_TOOL_RECEIPT_CHARS = 64000` 限制。本任务持有的 `excerpts: Map<string, string>` 按证据编号保存可供回读的内容。回读只访问当前 Map，不跨任务共享，无新增持久化表。
- `packages/subagent/subagent-guardrails/src/context-boundary.ts` 的 `readEvidence(args: Record<string, unknown>, excerpts: ReadonlyMap<string, string>, contextWindow?: number): string` 同步返回带编号的文本。窗口由 child-runner 提供，省略时使用默认大页。按 evidenceId、可选 query 和 offset（码点，默认 0）定位，不可用、未命中、已到末尾或窗口不足会抛错。与主轮历史共用默认回读长度及 token 预算函数。

## 2026-12-28 · 子对话菜单与关闭提示（e006e16 工作区）

- `packages/ui/src/components/chat/ChatPane.tsx` 的 `ComposerMenu` 为浏览器内同步回调接口，必填 `onOpenWorkspace(): void` 与 `onOpenSettings(tab: "skills" | "memory" | "agent"): void`，无缺省实现。`Workspace.tsx` 构造，`RightWorkbench.tsx` 和 `SubagentConversation.tsx` 透传，主子 ChatPane 共用。上传仍走当前实例 onAttach。syncAddMenuPos 读取已挂载菜单高度、按钮矩形及窗口尺寸，打开或调整窗口时更新位置，关闭后沿用原监听器清理。
- `packages/ui/src/components/workspace/workbench-fsm.ts` 的 SET_QUICK_OPEN 增加 `fromSubagent?: boolean`，省略时走普通路径。`RightWorkbenchState.quickOpen` 必填，类型为 `boolean | { subagentTabId: string }`，初始 false，普通打开为 true。来源是当前活动的子页签时记录其字符串 id。Workspace 使用该 id 选择 SET_LINKED_VIEW 或 openView，关闭和会话恢复清为 false，toPersistedWorkbench 不序列化此字段。
- `packages/ui/src/components/subagent/SubagentConsole.tsx` 中 `dismissedLoadError: string` 初始为空，仅保存当前被关闭的加载错误文本。与 props.error 相等时隐藏加载提示。上游错误变化、手动刷新或会话重挂载后重置。操作错误通过 setActionError 清空，下一次失败可再次显示。上述界面状态均不进入模型输入、服务端任务记录或跨进程协议。

## 2026-12-29 · 主对话与子线程共享的输入和文件视图（c68739c 工作区）

以下字段只在浏览器内使用，均由所属组件创建，卸载时释放，不持久化、不入模型上下文，不增加跨进程协议。

| 定义位置与调用方 | 同步输入、结果和生命周期 |
| --- | --- |
| `packages/ui/src/components/chat/ChatPane.tsx`，主对话与 SubagentConversation | 每次渲染计算 `showStop: boolean`，仅 streaming 且去空白草稿为空且附件数为零时为 true。否则渲染唯一提交按钮，`sendLabel: string` 按嵌入、排队、普通发送顺序选择。禁用仍由 canSend 决定。onStop 与表单 onSend 互斥。 |
| `packages/ui/src/lib/file-chips.ts` 的 resolveFileName，ChatPane 点击文件名时调用 | 接收 name、messages、artifacts，返回产出 ID 或文件路径的判别联合。产出匹配后检查显式路径，再以 collectChangedPaths 的唯一候选解析短名，缺记录才查工具参数。候选 Set 仅用于本次解析。 |
| `packages/ui/src/lib/diff.ts` 的 fileChanges，Canvas 按路径查历史时调用 | 输入 StoredMessage[] 与 path，返回 FileChange[]。成功工具回执的 fields 与正文合并，正文同名字段优先。路径统一使用 normalizeOutputPath。 |
| `packages/ui/src/components/workspace/Workspace.tsx` → RightWorkbench | `fileOpenRevision: number` 初始 0，openView 打开文件时自增。`threadFileRevision: string` 从当前项目线程 ID、状态、工具次数派生，空列表为 ""。两者参与 refreshKey，fileSessionId 用于隔离挂载。workbench-fsm.ts 的 OPEN_TAB 仅在目标文件页未记录 treeOpen 时继承已打开的树。 |
| `packages/ui/src/components/outputs/Canvas.tsx` → FileTree、useFile | `refresh: number` 初始 0，refreshFiles() 与 openTreeFile(path: string) 均同步返回 void。刷新或重选当前文件递增本地计数，其他路径交给 onOpenFile。`historicalChange: FileChange \| undefined` 仅在文件缺失且无对应产出时取最后一条变更。FileTree.tsx 的 expanded 为初始空的 ReadonlySet<string>，路径变化时合入祖先，刷新保留折叠选择。 |
