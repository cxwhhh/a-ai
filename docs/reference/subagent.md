# Subagent API 与数据字典

> 2026-12-24（日本） · `feat/subagent-recovery` · `adfd6e1` 加本轮工作区修改。异步协作见[图 09](../diagrams/subagent/09-async-delegation.svg)。历史行号与外链保留原提交基线。

`?` 对应“否”。继承字段在主要对象中展开。类型中的 `|` 为联合类型；方法参数的可选性见签名。接口字段以源码为事实源，运行语义依据消费位置整理。

## TaskOwner

定义：[subagent-recovery/src/ownership-claim.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-recovery/src/ownership-claim.ts#L11)。

所有权入参；数据库通过 sessions 用户归属查询，内存编排器也使用两个 ID 匹配。

| 字段 | TypeScript 类型 | 必填 | 来源 / 约束 / 消费用途 |
|---|---|:---:|---|
| `sessionId` | `string` | 是 | 当前会话 ID；限制任务查询、写锁及取消范围。 |
| `userId` | `string` | 是 | 已认证用户 ID；不可仅信任模型传入的值。 |

**运行边界：** 不是模型角色，也不是 TaskRecord 的完整继承基类。TaskRecord 无 userId 字段。

## TaskOrigin

定义：[subagent-recovery/src/ownership-claim.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-recovery/src/ownership-claim.ts#L16)。

标记任务来源及重试链，编排器登记时传递给 SQLite。

| 字段 | TypeScript 类型 | 必填 | 来源 / 约束 / 消费用途 |
|---|---|:---:|---|
| `runId` | `string` | 是 | 一次运行占用标识，可关联多轮 inputId。 |
| `inputId` | `string` | 是 | 当前父轮或独立子轮输入标识；参与父轮去重及恢复查询。 |
| `parentCallId` | `string` | 否 | 父 Agent 工具调用标识，缺省通常代表独立启动。 |
| `retryOf` | `string` | 否 | 被重试、续聊或微调的上一尝试 ID；不是新任务的 ID。 |

## ResearchContext

定义：[subagent-recovery/src/runtime-types.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-recovery/src/runtime-types.ts#L15)。

继承 TaskOwner；由调用方提供，不是模型可见 Prompt，不直接整体持久化。

| 字段 | TypeScript 类型 | 必填 | 来源 / 约束 / 消费用途 |
|---|---|:---:|---|
| `sessionId` | `string` | 是 | 继承 TaskOwner；编排器、持久化及工具执行使用。 |
| `userId` | `string` | 是 | 继承 TaskOwner；所有权及工作区访问校验。 |
| `provider` | `LLMProvider` | 是 | 父轮/独立路由选择模型后传入；child-runner 调 stream()，provider.id 进入指纹。 |
| `workspace` | `string` | 是 | 工作区根路径；capabilityScope、工具执行和哈希核验使用。 |
| `signal` | `AbortSignal` | 否 | 调用方取消；launch/queueAfter 与任务及父轮信号组合。 |
| `disabled` | `Record<string, string>` | 是 | 工具名→禁用原因；准入及 scope.find 再检查。 |
| `registry` | `Pick<ToolRegistry, "toolSpecs">` | 否 | 父工具定义视图；决定工具交集，不是子任务直接任意执行接口。 |
| `session` | `Pick<Session, "messages" \| "artifacts">` | 否 | selectContext 按显式引用选择内容；不是全量聊天历史继承。 |
| `contextWindow` | `number` | 否 | 单次模型上下文窗口；默认 DEFAULT_MODEL_CONTEXT_WINDOW，影响预算与请求压缩。 |
| `projectRules` | `string` | 否 | 项目指令文本；prepare 合成角色指令及指纹。 |
| `trace` | `{ recorder: ConversationTraceRecorder; step: number }` | 否 | 父步数及追踪记录器；标识子请求/工具关联。 |
| `confirm` | `(task: TaskRecord, call: ToolCall, request: ApprovalRequest, signal: AbortSignal, onPending?: (notice: ApprovalNotice \| undefined) => void) => Promise<boolean>` | 否 | 父轮审批回调；子执行器暂停 idle watchdog，传递真实审批通知并清理。 |
| `commandApproval` | `Settings["commandApproval"]` | 否 | 无 confirm 时的独立审批策略；两者都缺失时拒绝。 |
| `onOutput` | `(text: string) => void` | 否 | 实时输出给调用方；不代替最终结果。 |
| `acquireCommand` | `() => Promise<() => void>` | 否 | 领取命令并发额度并返回释放函数。 |
| `collaboration` | `NonNullable<ResearchContext["collaboration"]>` | 否 | 异步分支的收发、阶段事实和文件回调，完整签名见文末。 |

**运行边界：** provider、signal、registry、trace 和函数引用属于当前进程对象；恢复依靠 TaskRecord/checkpoint 重建而非反序列化它们。

## DelegationContext

定义：[subagent-orchestration/src/tool-adapter.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-orchestration/src/tool-adapter.ts#L25)。

继承 ResearchContext，父 Agent 工具入口专用。

| 字段 | TypeScript 类型 | 必填 | 来源 / 约束 / 消费用途 |
|---|---|:---:|---|
| `orchestrator` | `SubagentOrchestrator` | 否 | 优先使用 Host 实例；缺失则模块级 standalone 惰性创建。 |
| `origin` | `TaskOrigin` | 是 | 登记来源；传入 start/startPlan/recoverTasks。 |
| `interruptedInputId` | `string` | 否 | 上一轮中断输入 ID；没有时恢复入口拒绝 403。 |
| `parent` | `ParentDelegation` | 是 | 父轮共享取消、事实归属、查询去重、deadline。 |
| `onSettlement` | `(event: DelegationSettlement) => void` | 否 | 按结算顺序发布通知；工具最终返回仍按 assignments 顺序。 |

**运行边界：** 继承的 16 个字段见 ResearchContext。

## TaskContract

定义：[subagent-contract/src/task-contract.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-contract/src/task-contract.ts#L6)。

模型或用户提交的任务契约，经 parseTaskContract 严格校验；登记后作为记录的一部分。

| 字段 | TypeScript 类型 | 必填 | 来源 / 约束 / 消费用途 |
|---|---|:---:|---|
| `task` | `string` | 是 | 1–4000 字符，trim 后非空。 |
| `name` | `string` | 否 | 原值不超过120字符；trim、折叠空白、截断24字符；指纹排除名称。 |
| `role` | `SubagentRole` | 否 | research/review/analysis/implementation；默认 research；research 入口禁止 implementation。 |
| `purpose` | `string` | 否 | 最多200字符；用途描述。 |
| `acceptance` | `string[]` | 否 | 最多8项，每项500字符；验收项；批量计划省略时补齐、显式空数组拒绝。 |
| `plan` | `string[]` | 否 | 最多8项，每项500字符；有序步骤；批量计划省略时补齐、显式空数组拒绝。 |
| `factKeys` | `string[]` | 否 | 最多8项，每项120字符；NFKC、trim、lowercase，字符集与唯一性检查。 |
| `tools` | `string[]` | 否 | 最多12项，每项64字符；省略使用角色默认，空数组不授予工具。 |
| `paths` | `string[]` | 否 | 最多12项，每项500字符；读范围，仍受 resolvePath 与敏感路径限制。 |
| `writePaths` | `string[]` | 否 | 最多12项，每项500字符；research 和 implementation 精确写目标；禁止目录/通配符。 |
| `hosts` | `string[]` | 否 | 最多12项，每项253字符；明确主机名；声明后关闭通用 web_search。 |
| `contextMessages` | `string[]` | 否 | 最多8项，每项120字符；当前会话消息 ID。 |
| `contextArtifacts` | `string[]` | 否 | 最多8项，每项120字符；当前会话产物 ID。 |
| `contextFiles` | `string[]` | 否 | 最多8项，每项500字符；引用文件路径，仍需 readPath 许可。 |
| `budget` | `Partial<BudgetLimits>` | 否 | 允许显式指定步数、token、时限、idle 和工具次数，严格整数范围。 |
| `idempotencyKey` | `string` | 否 | 最多120字符且非空；与来源组合成去重键；不同指纹冲突。 |

**运行边界：** 以上为代码中的 JavaScript string.length 约束，而非 Unicode 字素数。未知字段拒绝；列表 trim 并去重；批内 taskKey/dependsOn 由 parseDelegationPlan 单独处理。

## BudgetLimits

定义：[subagent-contract/src/role-budget.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-contract/src/role-budget.ts#L43)。

登记后的有效预算；每个子任务独立结算。

| 字段 | TypeScript 类型 | 必填 | 来源 / 约束 / 消费用途 |
|---|---|:---:|---|
| `steps` | `number` | 是 | 各角色默认及上限 96。 |
| `tokens` | `number` | 是 | 目标预留量或指定的累计额度，手动 512–256000。非执行角色预留 min(256000,max(48000,contextWindow))，执行角色默认 min(256000,max(48000,2×window))。 |
| `timeoutMs` | `number` | 是 | 600000–1800000毫秒；implementation 默认 1200000，其他默认 600000；排队期间不启动自身总时限。 |
| `firstTokenTimeoutMs` | `number` | 是 | 每次取得配额后起算，默认 90000 毫秒，显式 10–180000。 |
| `idleTimeoutMs` | `number` | 是 | 默认 45000 毫秒，显式 10–180000。首片前、审批及脚本等待期间可暂停。 |
| `toolCalls` | `number` | 是 | 各角色默认 192，上限 384；允许0。 |
| `unlimitedTokens` | `true` | 否 | 2026-12-26，`703728f` 工作区。由 budgetLimits 在未配置单项 tokens 和 A_SUBAGENT_GOAL_TOKENS 时生成，序列化到 limits，模型不能传入。子任务运行与后台接管保留统计但不扣累计余额。旧行缺失仍按有限额度执行。 |

单次窗口、协议要求、服务端实际额度、任务时限仍有效。

## TaskAssignment（内部）

定义：[subagent-recovery/src/ownership-claim.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-recovery/src/ownership-claim.ts#L23)。

嵌入数据库 contract JSON 的编排元数据。

| 字段 | TypeScript 类型 | 必填 | 来源 / 约束 / 消费用途 |
|---|---|:---:|---|
| `key` | `string` | 否 | 批内 taskKey，省略自动分配 t1、t2 等。 |
| `feedback` | `{ peer: string; side: "code" \| "test" }` | 否 | PlanCompiler 根据测试端 feedbackTo 建立双向短键，存入两行 contract.assignment。只在同一 workflowId 有效。TaskBoard、child-runner 读取，不提供正文授权，不能单端续跑协议。 |
| `objective` | `string` | 否 | 父分工目标，仅供线程回读。 |
| `mode` | `"retry" \| "followup" \| "revision"` | 否 | 区分恢复、普通续聊、微调。 |
| `recoveryInputId` | `string` | 否 | 原中断父输入 ID。 |
| `tools` | `string[]` | 否 | 实际 scope.identity.tools；重试不扩大旧工具范围。 |
| `revisionPath` | `string` | 否 | 明确的微调文件路径。 |
| `readOnlyFiles` | `string[]` | 否 | 续聊继承旧写目标的精确只读授权；微调期间同步保留于元数据，不开放给微调自身。 |
| `readScope` | `{ paths?: string[]; contextFiles?: string[] }` | 否 | 微调轮次临时收窄路径范围前保留的原只读上下文，供后续普通续聊还原。 |

## TaskRecord

定义：[subagent-recovery/src/ownership-claim.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-recovery/src/ownership-claim.ts#L35)。

任务尝试的持久化投影；继承 TaskOrigin；read(row) 从列、contract JSON、snapshot JSON 和 result JSON 组合。

| 字段 | TypeScript 类型 | 必填 | 来源 / 约束 / 消费用途 |
|---|---|:---:|---|
| `runId` | `string` | 是 | 继承 TaskOrigin；run_id。 |
| `inputId` | `string` | 是 | 继承 TaskOrigin；input_id。 |
| `parentCallId` | `string` | 否 | 继承；parent_call_id。 |
| `retryOf` | `string` | 否 | 继承；retry_of。 |
| `id` | `string` | 是 | registerTask 生成 UUID；每次尝试唯一。 |
| `sessionId` | `string` | 是 | session_id；用户归属由 sessions 表校验。 |
| `role` | `SubagentRole` | 是 | role 列。 |
| `status` | `TaskStatus` | 是 | status 列；业务执行状态。 |
| `chatActive` | `boolean` | 是 | chat_active 投影；旧 NULL 值按 cancelled/interrupted 推断；与 status 独立。 |
| `contract` | `TaskContract` | 是 | contract JSON（解出依赖与 assignment 后的契约）。 |
| `assignment` | `TaskAssignment` | 否 | contract JSON 中的编排元数据。 |
| `dependencyIds` | `string[]` | 否 | contract JSON 中直接上游任务 ID。 |
| `limits` | `BudgetLimits` | 是 | limits JSON；缺 firstTokenTimeoutMs、idleTimeoutMs 时分别补默认值，保留已存数值。 |
| `progress` | `TaskProgress` | 是 | snapshot 中执行进度。 |
| `evidence` | `Evidence[]` | 是 | snapshot 中证据元数据。 |
| `messages` | `StoredMessage[]` | 否 | snapshot 中对话和工具回执。 |
| `pendingMessages` | `StoredMessage[]` | 否 | snapshot 中待领取补充消息。 |
| `pendingApproval` | `ApprovalNotice` | 否 | 运行期审批视图，非原始 read(row) 持久字段。 |
| `unansweredMessages` | `StoredMessage[]` | 否 | 中断快照未答补充；read(row) 仅 interruptedFrom 存在时投影。 |
| `interruptedFrom` | `"queued" \| "running"` | 否 | 旧执行器中断时原阶段。 |
| `verificationPending` | `boolean` | 否 | `read()` 从尝试快照投影，普通执行任务由 `needsVerification()` 更新。重试继续检查，旧快照按落盘状态、工具和末次回执推断。只读续聊不继承执行权限。 |
| `writeAttempts` | `string[]` | 否 | 由 snapshot.fileWrites/fileWrite 派生路径，不等同成功写入。 |
| `revisionVerification` | `{ path?: string; status: FileWriteVerification["status"] }` | 否 | 单文件微调核验视图，类型等价简写。 |
| `writeVerifications` | `FileWriteVerification[]` | 否 | 多文件核验视图，不改变原终态。 |
| `writeReviewPending` | `boolean` | 否 | 2026-12-25 P0 修复新增的只读视图字段。当 `implementation` 或有写入检查点的 `research` 任务在 `workflow_tasks` 中处于 `blocked` 且 `blocker === "external_effect"`（或失主仍显示 `running`）且尚未创建 `retry:<id>` 时为 `true`，供前端提示人工核对并提供解锁入口。 |
| `workflow` | `TaskWorkflowView` | 否 | 2026-12-25 P1 新增的细粒度工作流视图（由 `inspectWorkflowTasks` 批量查询附加，不含 `N+1`）。含 `workflowId`、`workflowState`、`state`、`epoch`、`taskVersion`、`revision`、可选 `wait`（`kind` / `expiresAt`）、`retryAt`、`blocker`、`background`、`handedOff`。 |

### 角色化模型路由与重试策略配置

| 字段 | 类型 | 必填 | 默认值与说明 |
| --- | --- | --- | --- |
| `Settings.subagentModels` | `Partial<Record<SubagentModelRole, string>>` | 否 | 角色（`research`/`review`/`analysis`/`implementation`/`maintenance`）→ 模型标识映射；留空或连接已删除时自动回退主对话模型。 |
| `ResearchContext.retryPolicy` | `{ maxRetries?: number; baseDelayMs?: number; maxDelayMs?: number }` | 否 | 瞬时模型错误（429/500/502/503/504、`ModelStreamInterrupted`、网络断开错误码）的指数退避参数；默认最多 2 次、500ms 起步、封顶 4000ms。 |
| `ResearchContext.resolveProvider` | `(role: SubagentRole \| "maintenance") => { provider: LLMProvider; contextWindow?: number } \| undefined` | 否 | 由入口通过 `makeSubagentResolver(settings, models)` 注入；按角色或维护任务解析专用模型与窗口。 |
| `ResearchContext.maintenanceProvider` | `LLMProvider` | 否 | `TaskScheduler.launch` 绑定容量队列后注入的压缩/复核专用模型，超时通过 `withStreamTimeout` 在获取额度后起算。 |
| `result` | `TaskResult` | 否 | result JSON，最终结算结果。 |
| `createdAt` | `number` | 是 | 创建 Unix 毫秒时间戳。 |
| `updatedAt` | `number` | 是 | 最近登记/领取/检查点/结算时间。 |

**运行边界：** 不是数据库单行的直接类型映射；不是可恢复的 Promise。运行中信息可能只存在内存或由 HTTP 路由叠加。

## RunningTask

定义：[subagent-recovery/src/runtime-types.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-recovery/src/runtime-types.ts#L31)。

编排器 running Map 的值；只在内存，排队及执行阶段均可占用。

| 字段 | TypeScript 类型 | 必填 | 来源 / 约束 / 消费用途 |
|---|---|:---:|---|
| `sessionId` | `string` | 是 | 继承 TaskOwner。 |
| `userId` | `string` | 是 | 继承 TaskOwner。 |
| `name` | `string` | 是 | 展示名称。 |
| `stop` | `AbortController` | 是 | 取消控制器；cancel/cancelSession/close 调 abort()。 |
| `finished` | `Promise<TaskRecord>` | 是 | 结算后兑现；失败拒绝；队列与收件箱等待。 |
| `writePaths` | `readonly string[]` | 是 | 预留写入路径；同会话双向锁校验。 |
| `send` | `(content: string) => StoredMessage` | 否 | launch 安装，保存 pending 消息；排队对象不安装。 |

**运行边界：** launch 的 finally 清 timer/watchdog 和 running Map；queueAfter 的 finally 使用 finished 身份判断，防止删掉已替换的运行项。

## ChildChat

定义：[subagent-recovery/src/runtime-types.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-recovery/src/runtime-types.ts#L39)。

执行中可变聊天容器，launch 创建，child-runner 安装 checkpoint。

| 字段 | TypeScript 类型 | 必填 | 来源 / 约束 / 消费用途 |
|---|---|:---:|---|
| `messages` | `StoredMessage[]` | 是 | 历史及已领取消息、模型与工具回执。 |
| `pending` | `StoredMessage[]` | 是 | 未领取补充；send 入队，下次模型请求前领取。 |
| `save` | `() => void` | 否 | checkpoint 回调，运行结束置 undefined；send 失败时回滚 pending。 |

## TaskProgress

定义：[subagent-contract/src/progress-blockers.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-contract/src/progress-blockers.ts#L19)。

子任务执行器持续更新，checkpoint 与结算持久化。

| 字段 | TypeScript 类型 | 必填 | 来源 / 约束 / 消费用途 |
|---|---|:---:|---|
| `steps` | `number` | 是 | 执行步骤计数。 |
| `toolCalls` | `number` | 是 | 工具调用额度消耗。 |
| `inputTokens` | `number` | 是 | 累计输入 token。 |
| `outputTokens` | `number` | 是 | 累计输出 token。 |
| `estimated` | `boolean` | 是 | 用量存在估算的标志。 |
| `blockers` | `Blocker[]` | 是 | 失败、超限、依赖等阻塞原因。 |
| `lastOutputAt` | `number` | 否 | 最近正文输出时间（Date.now）。 |
| `lastProgressAt` | `number` | 否 | 最近有效进展时间。 |
| `lastProgressKind` | `ProgressKind` | 否 | text/reasoning/tool-call/tool-output/tool-result。 |

## Blocker

定义：[subagent-contract/src/progress-blockers.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-contract/src/progress-blockers.ts#L14)。

任务状态的结构化原因，stopReason/执行器/依赖调度写入。

| 字段 | TypeScript 类型 | 必填 | 来源 / 约束 / 消费用途 |
|---|---|:---:|---|
| `code` | `BlockerCode` | 是 | budget、timeout、idle-timeout、repeated-output、tool-loop、cancelled、interrupted、truncated、model、tool、acceptance、queue、dependency。 |
| `detail` | `string` | 是 | 面向父轮或 UI 的原因说明。 |

## Evidence

定义：[subagent-contract/src/result-contract.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-contract/src/result-contract.ts#L5)。

证据元数据；正文在 excerpts 或配对工具消息中，不能仅凭 ID 判断事实真假。

| 字段 | TypeScript 类型 | 必填 | 来源 / 约束 / 消费用途 |
|---|---|:---:|---|
| `id` | `string` | 是 | C 系列显式引用，D 系列上游，E 系列执行回执。 |
| `kind` | `"tool" \| "message" \| "artifact"` | 是 | 来源类型。 |
| `source` | `string` | 是 | 来源标识，如消息 ID、文件、URL、subagent 引用。 |
| `tool` | `string` | 否 | 产生证据的工具名称。 |
| `childStep` | `number` | 否 | 子任务步数。 |
| `callId` | `string` | 否 | 工具调用 ID。 |
| `traceId` | `string` | 否 | 关联追踪记录。 |
| `factKey` | `string` | 否 | 工具证据的事实归属。 |

## VerifiedFact

定义：[subagent-contract/src/result-contract.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-contract/src/result-contract.ts#L16)。

通过 assessResult 的事实输出。

| 字段 | TypeScript 类型 | 必填 | 来源 / 约束 / 消费用途 |
|---|---|:---:|---|
| `key` | `string` | 是 | 必须归属当前 factKeys，归一化后匹配。 |
| `value` | `string` | 是 | 非空，最多1000字符；冲突值不通过。 |
| `evidenceIds` | `string[]` | 是 | 至少有一个允许且支持引文的证据。 |
| `quote` | `string` | 是 | 非空，最多600字符；检查原文及 measurement 匹配规则。 |

**运行边界：** 这里的 verified 指满足程序规则，不保证外部来源事实真实，也不等于语义证明。

## AcceptanceResult

定义：[subagent-contract/src/result-contract.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-contract/src/result-contract.ts#L23)。

按原验收项顺序生成。

| 字段 | TypeScript 类型 | 必填 | 来源 / 约束 / 消费用途 |
|---|---|:---:|---|
| `criterion` | `string` | 是 | 契约中的验收项。 |
| `met` | `boolean` | 是 | 模型声明且有有效证据；事实模式还须引用已核验事实的证据。 |
| `evidenceIds` | `string[]` | 是 | 已知证据 ID，去重。 |

## TaskVerification

定义：[subagent-contract/src/result-contract.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-contract/src/result-contract.ts#L29)。

脚本/命令工具结构化执行回执，不从模型声称的测试结果推断。

| 字段 | TypeScript 类型 | 必填 | 来源 / 约束 / 消费用途 |
|---|---|:---:|---|
| `command` | `string` | 是 | 命令摘要或 run_python。 |
| `exitCode` | `number \| null` | 是 | 实际工具回执退出码。 |
| `timedOut` | `boolean` | 是 | 工具执行是否超时。 |

## TaskResult

定义：[subagent-contract/src/result-contract.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-contract/src/result-contract.ts#L35)。

子任务终态结果，settleTask 写入 result JSON。

| 字段 | TypeScript 类型 | 必填 | 来源 / 约束 / 消费用途 |
|---|---|:---:|---|
| `status` | `TerminalTaskStatus` | 是 | 七种终态之一。 |
| `summary` | `string` | 是 | 事实模式由已验收键值拼接；普通模式受限文本。 |
| `evidence` | `Evidence[]` | 是 | 任务证据元数据。 |
| `acceptance` | `AcceptanceResult[]` | 是 | 逐项验收。 |
| `unresolved` | `string[]` | 是 | 缺失事实、证据或其他未完成项。 |
| `progress` | `TaskProgress` | 是 | 最终进度及 blocker。 |
| `facts` | `VerifiedFact[]` | 是 | 通过验收的事实。 |
| `writtenPaths` | `string[]` | 否 | 实际落盘或恢复核验确认的路径。 |
| `verification` | `TaskVerification[]` | 否 | 最近最多8条验证回执。 |
| `dialogue` | `{ messages: string[]; reply?: string; unanswered: number }` | 否 | 运行中用户补充、回答及未答计数。 |

## TaskFileWrite

定义：[subagent-recovery/src/ownership-claim.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-recovery/src/ownership-claim.ts#L70)。

写入前检查点；不是成功标记。

| 字段 | TypeScript 类型 | 必填 | 来源 / 约束 / 消费用途 |
|---|---|:---:|---|
| `path` | `string` | 是 | 工作区精确相对路径。 |
| `beforeHash` | `string \| null` | 是 | 写入前指纹；不存在可为 null。 |
| `expectedHash` | `string` | 是 | 预期写入后的指纹。 |

## FileWriteVerification

定义：[subagent-recovery/src/ownership-claim.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-recovery/src/ownership-claim.ts#L64)。

磁盘只读核验输出。

| 字段 | TypeScript 类型 | 必填 | 来源 / 约束 / 消费用途 |
|---|---|:---:|---|
| `path` | `string` | 是 | 被核验路径。 |
| `status` | `"matches-expected" \| "matches-before" \| "changed" \| "unreadable" \| "not-started" \| "unknown"` | 是 | 前两种才可通过多文件受控恢复安全判断；微调仍需人工核对。 |

## Checkpoint（内部）

定义：[subagent-recovery/src/ownership-claim.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-recovery/src/ownership-claim.ts#L72)。

由 child-runner.checkpoint 写入 snapshot JSON，兼容旧单文件记录。

| 字段 | TypeScript 类型 | 必填 | 来源 / 约束 / 消费用途 |
|---|---|:---:|---|
| `progress` | `TaskProgress` | 是 | 当前进度。 |
| `evidence` | `Evidence[]` | 是 | 证据元数据。 |
| `messages` | `StoredMessage[]` | 否 | 完整已保存对话与工具消息。 |
| `pendingMessages` | `StoredMessage[]` | 否 | 待领取补充。 |
| `unansweredMessages` | `StoredMessage[]` | 否 | 已领取但未答补充。 |
| `interruptedFrom` | `"queued" \| "running"` | 否 | 中断时阶段。 |
| `candidate` | `string` | 否 | 完整结束的候选输出；半截流不作为候选。 |
| `carried` | `Pick<TaskResult, "facts" \| "acceptance">` | 否 | 可复用的已验收内容。 |
| `references` | `[string, string][]` | 否 | 执行器保存的引用编号和检查点原文。长引用只写预览与已核验引文，恢复时重新选择当前获准的原文。 |
| `fileWrite` | `TaskFileWrite` | 否 | 兼容单文件检查点。 |
| `fileWrites` | `TaskFileWrite[]` | 否 | 多文件写入意图及哈希。 |
| `writtenPaths` | `string[]` | 否 | 实际已写路径。 |
| `verificationPending` | `boolean` | 否 | 执行分支是否仍欠验证；随进度与结算写入检查点。 |
| `verification` | `TaskVerification[]` | 否 | 验证回执。 |

**运行边界：** checkpointTask 只更新当前 executor 的 running 记录；settleTask 比较 queued/running 状态，防止迟到更新覆盖终态。

## DelegationSettlement

定义：[subagent-orchestration/src/delegation-inbox.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-orchestration/src/delegation-inbox.ts#L8)。

每次工具调用自己的收件箱事件。

| 字段 | TypeScript 类型 | 必填 | 来源 / 约束 / 消费用途 |
|---|---|:---:|---|
| `sequence` | `number` | 是 | publish 时递增的完成事件序号。 |
| `record` | `TaskRecord` | 是 | 完成后的记录；Promise 拒绝时使用原记录。 |
| `failed` | `boolean` | 是 | finished Promise 是否拒绝，不等价于 record.status=failed。 |

## CapabilityScope（推断类型）

定义：[subagent-guardrails/src/capability-scope.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-guardrails/src/capability-scope.ts#L155)。

ReturnType<typeof capabilityScope>，以下为返回对象成员。

| 字段 | TypeScript 类型 | 必填 | 来源 / 约束 / 消费用途 |
|---|---|:---:|---|
| `specs` | `ToolSpec[]` | 是 | 筛选后的工具 schema。 |
| `readPath` | `(requested?: string) => resolved path` | 是 | 解析、范围与敏感文件校验。 |
| `writePath` | `(requested: string) => resolved target` | 是 | 精确路径或选定微调文件校验。 |
| `checkUrl` | `(url: URL) => void` | 是 | 协议、凭据、hosts 检查。 |
| `writablePaths` | `string[]` | 是 | 锁定写入目标（或微调文件）。 |
| `pythonInputs` | `string[]` | 是 | contextFiles。 |
| `commandInputs` | `string[]` | 是 | 读范围及 contextFiles 合并去重。 |
| `revisionPath` | `string \| undefined` | 是 | 返回对象属性存在但可能 undefined。 |
| `identity` | `object` | 是 | tools、roots、hosts、workspace、revisionPath、writePaths、readOnlyFiles；进入指纹。 |
| `find` | `(name: string) => tool \| undefined` | 是 | 已授予且未 disabled 时查找工具。 |

**运行边界：** 该表中 resolved path/target、tool 和 identity 使用语义简写；精确推断类型以源码为准。并非 OS 沙箱。

## RunSubagentTaskInput

定义：[subagent-child/src/child-runner.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-child/src/child-runner.ts#L26)。

launch 传给实际执行器的内部对象。

| 字段 | TypeScript 类型 | 必填 | 来源 / 约束 / 消费用途 |
|---|---|:---:|---|
| `record` | `TaskRecord` | 是 | 已登记任务。 |
| `ctx` | `ResearchContext` | 是 | 运行环境。 |
| `scope` | `CapabilityScope` | 是 | 权限范围。 |
| `inherited` | `ReturnType<typeof selectContext>` | 是 | 继承文本、证据和原文。 |
| `rolePrompt` | `string` | 是 | 角色及项目/任务指令。 |
| `signal` | `AbortSignal` | 是 | 组合取消信号。 |
| `watchdog` | `TaskWatchdog` | 是 | 无进展监控。 |
| `lookups` | `DelegatedLookupClaimer` | 否 | 父轮查询认领接口。 |
| `chat` | `ChildChat` | 是 | 消息容器。 |
| `pendingApprovals` | `PendingApprovalStore` | 是 | 共享待审批表接口。 |
| `prior` | `TaskRecord` | 否 | 历史尝试。 |
| `followup` | `boolean` | 否 | 普通续聊/微调标记，默认 false。 |
| `verifiedWrites` | `readonly FileWriteVerification[]` | 否 | 恢复文件核验结果。 |

## ScopedToolAssignment

定义：[subagent-child/src/scoped-tool-executor.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-child/src/scoped-tool-executor.ts#L28)。

传给 executeScopedTool 的单次执行环境。

| 字段 | TypeScript 类型 | 必填 | 来源 / 约束 / 消费用途 |
|---|---|:---:|---|
| `taskId` | `string` | 是 | 任务 ID。 |
| `role` | `TaskRecord["role"]` | 是 | 角色。 |
| `factKey` | `string` | 否 | 本次调用归属事实。 |
| `facts` | `string[]` | 是 | 契约允许的事实键。 |
| `lookups` | `DelegatedLookupClaimer` | 否 | 跨分支查询认领。 |
| `confirm` | `(request: ApprovalRequest) => Promise<boolean>` | 是 | 审批回调。 |
| `checkpointFileWrite` | `(path: string, beforeHash: string \| null, expectedHash: string) => void` | 是 | 写前记录哈希。 |
| `fileCommitted` | `(path: string) => void` | 是 | 报告命令提交路径。 |
| `onLookup` | `(signature: string) => void` | 是 | 更新标准化查询签名。 |
| `onOutput` | `(delta: string) => void` | 是 | 输出并监控重复。 |

## InitialMessagesInput

定义：[subagent-child/src/child-prompt.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-child/src/child-prompt.ts#L37)。

构建初始模型消息的入参。

| 字段 | TypeScript 类型 | 必填 | 来源 / 约束 / 消费用途 |
|---|---|:---:|---|
| `record` | `TaskRecord` | 是 | 任务契约及身份。 |
| `rolePrompt` | `string` | 是 | 角色指令。 |
| `criteria` | `string[]` | 是 | 验收标准。 |
| `facts` | `string[]` | 是 | 事实键。 |
| `scope` | `CapabilityScope` | 是 | 工具/文件范围。 |
| `inherited` | `ReturnType<typeof selectContext>` | 是 | 继承证据。 |
| `followup` | `boolean` | 是 | 是否续聊。 |
| `prior` | `TaskRecord` | 否 | 旧尝试。 |
| `chatMessages` | `readonly StoredMessage[]` | 是 | 持久对话。 |
| `priorMessageCount` | `number` | 是 | 历史分界。 |
| `reusableFacts` | `VerifiedFact[]` | 是 | 可复用事实。 |
| `cachedEvidence` | `{ id: string; excerpt: string }[]` | 是 | 缓存证据节选。 |
| `previousToolText` | `ReadonlyMap<string, string>` | 是 | 历史工具原文索引。 |
| `excerpts` | `ReadonlyMap<string, string>` | 是 | 当前证据原文索引。 |
| `verifiedWrites` | `readonly FileWriteVerification[]` | 否 | 恢复文件状态。 |
| `verificationPending` | `boolean` | 否 | `runSubagentTask` 传给 `buildInitialMessages` 的尝试级提示开关。为真时写入 `verificationRequired` 提示，缺省不提示。实际验收只读取工具结果和状态。 |

## ChildMaintenanceContext

定义：[subagent-child/src/child-maintenance.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-child/src/child-maintenance.ts#L17)。

压缩和候选复核共用上下文。

| 字段 | TypeScript 类型 | 必填 | 来源 / 约束 / 消费用途 |
|---|---|:---:|---|
| `record` | `TaskRecord` | 是 | 任务记录。 |
| `ctx` | `ResearchContext` | 是 | 模型/追踪环境。 |
| `window` | `number` | 是 | 上下文窗口。 |
| `budget` | `TokenBudget` | 是 | 共享当前子任务预算。 |
| `progress` | `TaskProgress` | 是 | 累计用量与步数。 |
| `signal` | `AbortSignal` | 是 | 取消信号。 |
| `watchdog` | `TaskWatchdog` | 是 | 进度控制。 |
| `excerpts` | `ReadonlyMap<string, string>` | 是 | 证据原文。 |
| `checkpoint` | `() => void` | 是 | 持久化当前进度。 |

## PreparedWriteTarget

定义：[subagent-orchestration/src/write-lock.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-orchestration/src/write-lock.ts#L15)。

写锁预检只依赖必要字段，避免编排器强耦合。

| 字段 | TypeScript 类型 | 必填 | 来源 / 约束 / 消费用途 |
|---|---|:---:|---|
| `created` | `boolean` | 是 | 只有新登记任务预留写目标。 |
| `record` | `Pick<TaskRecord, "id">` | 是 | 任务身份。 |
| `scope` | `{ writablePaths: readonly string[] }` | 是 | 当前可写目标。 |

## 其他关键类型与运行对象

2026-12-25 主线整合（`27eebdb`、`5af2600`）。`getTaskThreadState(owner, id)` 同步派生必填布尔字段 `branched`。当线程代表存在且与指定尝试 ID 不同时为 true，其他情况为 false。它与 `active`、`paused` 一并由所有权模块查询，供恢复预览和事务内再检查使用。每次查询重新计算，无单独数据库列，不进入模型正文。

| 对象 | 定义 | 用途 |
|---|---|---|
| `TaskStatus` | progress-blockers.ts L1 | queued / running / completed / partial / blocked / failed / timed-out / cancelled / interrupted |
| `TerminalTaskStatus` | progress-blockers.ts L2 | 排除 queued、running |
| `RETRYABLE_TASK_STATUSES` | progress-blockers.ts L4 | partial、blocked、failed、timed-out、cancelled、interrupted |
| `SubagentRole` | role-budget.ts L42 | research、review、analysis、implementation |
| `ChildToolMessage` | runtime-types.ts L40 | ChatMessage 与 createdAt/durationMs/status/isError/errorKind 交集 |
| `PendingApprovalStore` | runtime-types.ts L43 | get/set/delete 审批记录接口，内存 Map |
| `DelegatedLookupClaimer` | runtime-types.ts L50 | claim(signature, taskId): boolean |
| `RunningDelegation` | ownership-claim.ts L232 | listRunningDelegations 返回元素类型 |
| `SubagentThread` | ownership-claim.ts | listSubagentThreads 返回元素与审批、工作流、写锁视图的交集，见下方 2026-12-26 合并说明 |
| `TaskWrites` | ownership-claim.ts L73 | fileWrite/fileWrites/writtenPaths/verification/verificationPending（均可选） |
| `Assignment` | delegation-inbox.ts L3 | record + finished Promise |

## 核心 Class 的内存成员

| 类 | 成员 | 生命周期 / 功能 |
|---|---|---|
| SubagentOrchestrator | running: Map<string, RunningTask> | Host 级，活跃/排队任务；按 ID 取消、查写锁 |
| SubagentOrchestrator | pendingApprovals: Map<string, ApprovalNotice> | 活跃审批；子执行器更新并清理 |
| SubagentOrchestrator | writeLocks: WriteLockCoordinator | 同会话文件/目录写占位协调 |
| SubagentOrchestrator | accepting: boolean | close 后 false，prepare 拒绝新任务 |
| ParentDelegation | lookups: DelegatedLookups | 父轮共享查询认领 |
| ParentDelegation | owners: Map<string,string> | factKey → taskId |
| ParentDelegation | lifetime: AbortController | 父轮统一取消 |
| ParentDelegation | pending: Set<Promise<unknown>> | track 后登记，settle 后删除 |
| ParentDelegation | deadline / timeoutMs | 首次 track 开始共享总时限，默认30分钟 |
| DelegatedLookups | owners: Map<string,string> | signature → taskId |
| WriteLockCoordinator | parentWrites: Map<string, Map<string,{exact:number;tree:number}>> | userId+sessionId 分区，引用计数 |
| TokenBudget | available: number | reserve 预扣输入/输出；settle 按实际 usage 调整 |
| TaskWatchdog | activityAt / timer / waits / closed / idleMs / stop | 单调时钟，暂停计数、计时与 abort |

## 维护规则

源码字段变化时同时检查消费者、持久化兼容性、测试和本表。不要从 Markdown 反向推断类型或修改源码。

## 异步派发与协作数据字典（2026-12-24）

以下源路径相对 `packages/subagent/`。对象均为普通结构，无新增类继承。除持久化列明确列出者以外，运行对象留在单个 Node 进程，不序列化给模型。模型只能读取显式工具结果、消息与所选引用。

| 定义与字段 | TypeScript 类型、默认值 | 创建、消费与校验 | 生命周期和数据边界 |
|---|---|---|---|
| subagent-contract/src/task-contract.ts 的 DELEGATE_SPEC，顶层 dispatch | 可选 `"all" \| "async" \| "background"`，默认 all | parseDelegationPlan 将 all 归一为 undefined。后台 implementation 及写文档的 research 要求 backgroundWrites，异步管理禁用时不派发 | 原始参数随工具历史保存，非默认值写入 TaskAssignment.dispatch |
| 分工项 dependsOnIds、channel | 可选 `string[]`、`string`，默认空数组、无频道 | async 可用，依赖与 dependsOn 合计不超过 8 项。频道为 1–64 位标识，必须提供非 parent 的 taskKey | 原始 ID 合并到 TaskRecord.dependencyIds，频道写入 assignment.channel，同频道内键唯一 |
| subagent-recovery/src/ownership-claim.ts 的 TaskAssignment | `dispatch?: "async" \| "background"`，`channel?: string` | registerTask 比较旧行，生命周期或频道变化时拒绝。attachBackground 要求后台标记、有效后台写声明或只读角色和当前会话归属 | SQLite contract JSON，旧行兼容。只有协作分支获得自己的键和频道提示 |
| subagent-recovery/src/runtime-types.ts 的 ResearchContext | `acquireCommand?: () => Promise<() => void>`，`collaboration?: { pending(): string, exchange(args: Record<string, unknown>, signal: AbortSignal): Promise<string>, fact(value: VerifiedFact): void, file(path: string, version: string): void }`，默认缺省 | launch 绑定，child-runner 消费。用完释放命令配额，取消可中断信箱等待 | 本次执行独占，回执可存入子线程，回调不保存 |
| RunningTask.replan | `replan?(ids: string[], replacement?: string): void` | queueAfter 创建，replan 查验后调用。数据库更新成功再切换等待版本 | 领取时替换运行句柄，终态删除 |
| subagent-orchestration/src/capacity.ts 的 CapacityLimits | 必填正整数 `global: number` 24、`user: number` 16、`session: number` 10、`provider: number` 6、`commands: number` 2 | 构造器接受 Partial 覆盖，零、负数、非安全整数报错。有连接时按用户和连接共享，无连接时沿用 provider.id | 同一编排器的子模型共享，命令单列，不控制主模型、其他进程或计费总量 |
| ChildCapacity.used、queue、Ticket | `Map<string, number>`、`Set<Ticket>`，初始空。Ticket 的 `keys: string[]`、`priority: number`、`arrived: number`、`grant(): void` 必填，`maxConcurrency?: number` 沿用连接值 | acquire 注册取消并暂停 idle，pump 同步一次领取多维额度，abort 或 finally 幂等归还 | 内存可变，计数归零删除，关闭流后唤醒后续请求 |
| subagent-orchestration/src/task-board.ts 的 Handle 和 Entry | Handle 必填 `record: TaskRecord`、`finished: Promise<TaskRecord>`。Entry 为 Handle 交叉类型，增加 `scope: string`、`sequence: number`、`settled: boolean`、`failed: boolean`、`read: boolean`、`inbox: Letter[]`、`reports: Letter[]`、`facts: Map<string, VerifiedFact>`、`files: Map<string, string>` | attach 按 ID 去重。scope 缺省空串，显式频道才计算。序号初始 0，标志初始 false，容器初始空。failed 标记句柄拒绝，业务失败查看 record.status | 父轮独占。inspect 和 drain 标记终态已读，结算清空临时事实与文件。独立后台组按 ID 再订阅 |
| TaskBoard.entries、listeners、waitingFor、cursor、owner | `Map<string, Entry>`、`Set<() => void>`、`Map<string, string>`、`number`、`TaskOwner \| undefined` | 初始空、游标 0，bind 首次绑定归属，until 注册回调，notify 递增序号。等待消息时登记接收方到发送方的边 | finally 移除等待边，定时器、取消监听、订阅按竞争结果一起释放。游标仅在本父轮内有效 |
| Letter | `replyTo?: string`，必填 `id: string`、`kind: LetterKind`、`from: string`、`text: string`、`sequence: number` | send 写入，receive 按来源取一条。每个队列最多 20 条，每条 1–1000 字，子分支等候最多 30000 毫秒 | 队列在内存，信件另存 SQLite，已记录的工具参数与回执服从原会话保留策略。消息无证据或授权效力 |
| ParentDelegation.board、background | `TaskBoard`、`Set<ParentDelegation>`，新建空对象与空集 | ownBackground 跟踪分组，close(detach = false) 区分取消和正常移交 | 生产 Host 停机移交，下一进程重建合格任务的运行句柄 |

### 管理回执

`manage_agents` 需要 action。status 和 wait 缺省选本轮普通异步任务，后台必须显式传 taskIds。显式 ID 列表 1–40 个，互不重复。send 需要一个目标和 message，cancel 需要明确目标，add_dependency 需要单个排队目标与 upstreamId。wait 的 mode 默认 all，可选 any、first_success、quorum、fact、artifact、event。count 是 quorum 的成功数，key 是事实键或文件相对路径，after 为非负整数，timeoutMs 为 1–120000，默认 30000。

查询与等待回执含 `cursor: number`、`matched: string[]`、`outcome`（satisfied、pending、timeout、impossible、question）、`results` 及可选 `questions: Letter[]`（所选任务新增报告之外的待答问题）。各结果在 delegationReceipt 基础上含 `sequence: number`、`reports: Letter[]`、`provisionalFacts: VerifiedFact[]`、`provisionalFiles: Record<string, string>`。例如先等 `{"action":"wait","mode":"event"}`，收到 cursor 3 后用 `{"action":"wait","mode":"event","after":3}` 等下一次变化。长结果通过 read_tool_result 回读。

### 重规划、版本核对和恢复字段

以下类型对应 adfd6e1 加 2026-12-24 工作区变更。TaskAssignment 由 registerAssignments 构造，经 registerTask 保存到 subagent_tasks.contract。旧记录缺省字段不会自行获得后台执行权。

| 定义与字段 | 类型、缺省值 | 创建、修改、消费与边界 |
|---|---|---|
| DELEGATE_SPEC 顶层 | `backgroundWrites?: boolean` 默认未开启 | 仅 background 接受。开启后 implementation 仍须指定 writePaths 并遵守独立审批。只给执行分支保存该标志 |
| TaskAssignment 调度 | `priority?: number` 默认 0，`fallbackKey?: string`、`fallbackId?: string` 缺省无备用 | 优先级 0 至 3 交给 bind。fallbackKey 解析成实际根任务 ID，切换时只更新 dependencyIds。去重时校验策略 |
| TaskAssignment 阶段 | `stage?: { mode: "fact" \| "artifact", key: string }`，默认缺省 | 来自分工 startWhen，核对上游声明。queueAfter 交付阶段材料，禁止进一步临时传播。未配置时等完整验收 |
| TaskAssignment 生命周期 | `workflowId?: string`、`deadline?: number`、`providerId?: string`、`backgroundWrites?: boolean`、`resumes?: number` | 异步批次 UUID，后台另存到期毫秒、模型 ID 及写入声明。接管次数默认 0，上限 3。只记录标识，不存密钥。接管不延长期限 |
| ChildCapacity | `served: Map<string, number>`、`round: number`、`pressure: Map<string, {limit: number, successes: number, slow: number}>` | 构造时空表和 0。服务轮次按模型领取递增。慢首片、失败或完整成功反馈调整连接上限，显式 provider 调整重置压力。进程内独占 |
| TaskBoard | `decisions: Map<string, string>`，初始为空 | 以任务或信件 ID 保存未反馈的失败或消息。inspect 和 takeDecisions 消费，主模型通过工具结果或检查提示获知。游标不跨轮 |
| RunSubagentTaskInput | `recompute?: {progress: TaskRecord["progress"], budget: TokenBudget}` | 同一只读任务重算时复用活对象。无新任务行。进度进入快照，预算对象不序列化 |

ResearchContext.validateStage 可选，返回布尔值或用于重算的输入。由 queueAfter 创建，runSubagentTask 在模型流结束后调用，不保存闭包。inherited 的准确类型取自 selectContext。

```ts
validateStage?(signal: AbortSignal): Promise<boolean | {
  inherited: ReturnType<typeof selectContext>
  verifyFile?(signal: AbortSignal): Promise<boolean>
}>
```

### 持久信件

packages/storage/src/db.ts 定义 subagent_mail，subagent-recovery/src/mail.ts 写入及查询。每行 id 和 session_id 为必填 string，sender、recipient 为 string 或 null，null 表示父端，两者不可同时为空。kind 为 LetterKind，取值 message、question、reply。body 为必填 string，created_at 为创建毫秒时间 number。reply_to 为原问题 ID 或 null，必须由相反端点答复，唯一索引防止重复。received_at 为 number 或 null，仅真正领取时赋值。任务、会话或原问题删除时外键级联。history 按创建时间和 rowid 排序，映射 body 为 text，时间和 replyTo 使用驼峰字段名。历史仅作资料，不授予权限。

manage_agents 的 remove_dependency 使用 upstreamId，replace_task 使用 replacement，send 可传 replyTo，history 显式指定一个任务。分支 agent_signal 可 question、reply、receive，按 peer 与可选 replyTo 过滤。消息先写表再通知。示例中父模型对问题 Q 的答复为 `{"action":"send","taskIds":["T"],"replyTo":"Q","message":"按原文核对"}`。

## 2026-12-25 · 工作流数据字典

基线 `feat/subagent-recovery@7b764b5` 加工作区修改。下表为当前 TypeScript 及 SQLite 实现。[P0 类型草案](subagent-design.md)仅说明设计目标。除 ? 标识外字段必需，时间单位为毫秒。所有接口为普通结构，无继承。内部令牌、事件和执行者编号不进入模型或旧客户端。数据库可跨进程重读，同一时刻只支持一个服务进程。

### 纯状态机与运行对象

源码相对 `packages/subagent/`。枚举的完整取值见[状态转换表](../architecture/subagent-12-state.md)及 `subagent-contract/src/task-machine.ts`。

| 对象 | 字段及准确类型 | 来源、默认值、消费与生命周期 |
| --- | --- | --- |
| MachineTask | state: TaskState、taskVersion: number、epoch: number、deadline: number | initial 建立 pending、1、0 及服务端绝对期限。reduce 返回新快照，claim 增加 epoch，save 按版本提交。快照随任务持久化 |
| MachineTask | activeAttemptId?: string、retryAt?: number、stopIntent?: StopIntent、blocker?: string | 初始均无。分别为唯一活动 ID、退避截止、停止意图、阻塞原因。StopIntent 为 pause、cancel、timeout、replan。退避目前只在纯函数推演 |
| MachineTask.wait? | { id: string, kind: WaitKind, resume: "active" 或 "verifying", expiresAt: number } | park 创建，使用工作流原期限。模型额度 capacity、审批 approval、协作 message、最终输入 final_input 已接入。write_lock 和 user_input 仅类型预留。resume_step 或 resume_check 匹配后移除 |
| TransitionFacts | now、version、epoch 均为 number。attemptId?、waitId?、reason? 均为 string。kind?: WaitKind、intent?: StopIntent、retryAt?: number。verified?、authorized?、budget?、safe? 均为 boolean | 调用方按事件提供，不持久化。未提供的许可和核验条件视为未通过。版本不符或守卫失败抛错，状态不变 |
| Lease | { attemptId: string, epoch: number } | `subagent-recovery/src/workflow-store.ts` 从活动快照构造。RunSubagentTaskInput.lease?: Lease 仅在托管执行中存在，换版时更换。检查点和结算时验证。不得从外部请求构造 |
| Cursor | id: string、workflowId: string、revision: number、seq: number、task: MachineTask、workflowState: string、background: boolean、handedOff: boolean | inspectWorkflowTask 从归属校验后的关联查询生成。事务内局部可变，事务外只供观察，不在进程间传递 |
| Assignment | { record: TaskRecord, finished: Promise<TaskRecord> } | task-scheduler.ts 返回。仅本进程共享。完成、取消或失败后释放运行项和计时器。调用方等待 finished，重放复用已有句柄 |
| Prepared | record: TaskRecord、created: boolean、scope: ReturnType&lt;typeof capabilityScope&gt;、inherited: ReturnType&lt;typeof selectContext&gt;、prompt: string、prior?: TaskRecord、followup: boolean、verifiedWrites?: readonly FileWriteVerification[] | WorkflowEngine.prepare 按实际授权生成。只在当前执行链内传递。子模型接收经范围过滤的提示与材料。created=false 不重新执行 |
| ShadowReport | { id: string, matches: boolean, unknownPhase: boolean } | shadow.ts 在原 Promise 结束后做一次诊断，无法观察细分阶段时 unknownPhase 为真。可给订阅者，不写入数据库 |

### SQLite 事实与投影

`packages/storage/src/db.ts` 创建表。TEXT 字段在 TS 中为 string，INTEGER 为 number，两个标志位读成 boolean。可空列以 ? 标识。默认无其他隐含值。通过 sessions.user_id 和 session_id 限制读取，删除会话级联释放表行。可用 `inspectWorkflowTask(ctx, id)?.task.wait?.kind` 检查等待原因。

| 表 | 列、键和变更规则 |
| --- | --- |
| workflows | id、session_id、state 为 TEXT。state 初始 active，批内归并可为 succeeded、failed、cancelled，仍有 blocked 时保持 active。revision、seq、deadline、background、handed_off 为 INTEGER，版本初值 1，序号和移交标志初值 0，登记时确定期限与后台属性 |
| workflow_tasks | id 为兼容行主键，workflow_id 指向所属批次，version 为整数，snapshot 为 MachineTask JSON。登记后按旧版本条件更新，失败回滚 |
| workflow_plans | task_id 和 revision 为联合主键。contract 保存登记或改图后的契约 JSON，含依赖和原分工声明。仅追加修改节点版本 |
| workflow_attempts | id、task_id、executor、inputs、state 为 TEXT，epoch、revision、started_at、ended_at? 为 INTEGER，usage? 为 TEXT。inputs 保存来源及正式版本摘要或临时阶段声明，验收后绑定正式输入。usage 为该代结束时的进度快照，重算时进度累计，禁止直接相加。task_id 与 epoch 唯一，ended_at 为空的行按任务唯一 |
| workflow_events | workflow_id、task_id、kind、wait_id?、wait_kind? 为 TEXT。seq、version、epoch、at、revision 为 INTEGER。每个工作流的 seq 连续递增，同一任务版本唯一，登记及改图也记事件。与父轮游标独立 |
| workflow_outputs | task_id 与 version 为联合主键，version 为正式交付代次，attempt_id 指向生产尝试。digest 为结果 JSON 摘要，result 保存正式验收内容以便修复旧投影。不得用摘要替代磁盘权限与文件核验 |

旧 subagent_tasks 保留契约、检查点、写前记录、会话重试链、实际用量、去重键和九状态。subagent_mail 继续使用原外键。审批回调、模型流、运行 Map、AbortController 和 Timer 不落库。没有迁移或推测历史等待事件。

## 连接、预算与评测字段（2026-12-25，`243ccba` 工作区）

| 对象及定义位置 | 字段、默认值与所有权 | 使用和生命周期 |
|---|---|---|
| `Connection`，`packages/protocol/src/lib/settings.ts` | `maxConcurrency?: number`，用户可设 1–64 整数。缺省沿用进程配置，默认 6 | 设置表单写入，服务端归一化后随账号设置保存。无效值在表单阻止保存，直接提交的非法值被忽略 |
| `LLMProvider`，`packages/llm/src/types.ts` | `readonly connectionId?: string`、`readonly maxConcurrency?: number`，未配置为 undefined | `getProvider` 创建适配器时附加，传给本进程的调度器。同用户同连接跨模型共享。无连接 ID 回退显示标识，两个字段均不进入请求载荷 |
| `ChildCapacity`，`capacity.ts` | `providerCap?: number` 保存显式进程限制。`pressure` 的 limit 为当前额度，slow 为连续慢首片数，successes 为连续快速完整流数 | 实例独占。取连接配置与显式限制的较小值，再叠加动态降额和其余维度。恢复至上限后清除降额记录 |
| `TaskWatchdog`，`progress-blockers.ts` | `readonly firstTokenTimeoutMs: number`，默认 90000 | 由调度器从已存 limits 构造，等待由每次流自己的控制器实现，首片或 finally 清除定时器 |
| `evals/run.mjs` 的 checks | `answerNumber?: number \| string \| (number \| string)[]`、`traceSelection?: boolean`、`subagentTasks.allCompleted?: boolean`，缺省不检查 | 分别要求所有目标数出现、每轮只有末次主请求含选用统计、任务列表非空且全为 completed。检查结果写测评报告，轨迹正文不复制进判分说明 |

## 2026-12-25 历史调用和裁决字段（`243ccba` 工作区）

| 位置 | 字段类型与所有者 | 数据边界 |
|---|---|---|
| `packages/llm/src/types.ts` 的 ToolCall | `arguments: string`，由模型产生，保存于工具调用历史 | 无法修复时保留原文。仅 OpenAI 历史请求序列化时，对不能解析为 JSON 的参数使用字符串 `"{}"`。原调用的 id、name 与错误回执不变，出站占位值不写回数据库 |
| `evals/subagent-stress.json` 的 ST04 | `checks.answerJson` 指定 `version: string` 与 `color: string`。回答另可提供 `reason?: string` | 核对有效版本和颜色的字段值，解释文本不参与匹配。其他题的 answerNone 规则不变 |
| `evals/run.mjs` 的 `checks.subagentTasks` | `maxCount?: number`，省略时不限制上界 | 统计当前测评会话返回的子任务数，独立于 minCount 和 allCompleted。ST04 要求恰好两个任务且均完成 |

## 2026-12-25 目标、事实选择与容量样本（基线 `cbfd0f0` 加本轮修改）

| 对象与定义位置 | 类型及缺省值 | 写入、读取和生命周期 |
|---|---|---|
| `subagent-recovery/src/ownership-claim.ts` 的 `TaskAssignment` | `goalId?: string`，`logicalTaskId?: string`，有分工记录时分别取输入 ID 与首次任务 ID | `WorkflowEngine.prepare` 在受控重试继承，`registerTask` 写入会话的 `contract.assignment`。续聊和微调使用新指令。旧入口无分工对象则保持缺省，不能据此恢复有分叉的旧任务 |
| 同上 | `reservedTokens?: number`、`reservedSteps?: number`、`reservedCalls?: number` | 保存登记时任务上限，旧行读取 limits。目标检查只统计本会话，后台接管不覆盖，任务行删除时随之删除。内部计量，不作授权凭证 |
| 同上与 `subagent-contract/src/task-contract.ts` 的 `DELEGATE_SPEC` | `requiredFactKeys?: string[]`，缺省全量依赖 | 父模型可提出 1–8 项，计划编译后归一化、排序、去重校验。存入 assignment 和执行尝试 inputs。消费者收到匹配的事实、引文与证据引用 |
| `subagent-contract/src/result-contract.ts` 的 `TaskResult` | `omittedFactKeys?: string[]`，缺省无例外 | 由程序验收生成。只在有已验收项且唯一缺口为未返回某些事实时标记，模型不能自授。写入 result，重试重新验收，选择性交接时检查阻塞原因 |
| `subagent-recovery/src/workflow-store.ts` 的 `TaskWorkflowView` | `goalId: string`、`logicalTaskId: string` | 批量查询时投影，经原有会话接口返回。旧行取自身 input_id 和 id。工作流事件仍按 workflowId、seq 读取 |
| `packages/llm/src/types.ts` 的 `ChatRequest` | `onCapacity?: (sample: CapacitySample) => void`，缺省无 | 轨迹记录器建立的单次回调，容量层消费后移除。不会序列化到模型请求或 SQLite |
| 同文件 `CapacitySample` 与 `packages/conversation-trace/src/types.ts` 的 `RequestMetrics.capacity?: CapacitySample` | `queued: boolean`、`queueMs: number`、`active: number`、`limit: number`、`firstTokenMs?: number` | 同步领取时创建，首片到达补写时长，单位毫秒。连接占用含本次。请求收尾时随 metrics 持久化，可跨进程只读分析。旧数据、未领取和未跟踪请求缺省，无连接密钥 |

### 协作字段补充（2026-12-26，703728f 工作区）

| 对象与字段 | 类型与缺省 | 来源、所有权与生命周期 |
|---|---|---|
| delegate_tasks.assignments[].feedbackTo | `string`，可选 | 测试分支声明编码分支 taskKey。模型可见，编译器检查同批互异、可写、独立、无频道、非后台后构造双方 TaskAssignment.feedback。原始调用随父消息存储。 |
| TaskBoard 内部 Entry.control | `{ id: string; event: "READY" \| "FAIL" \| "FIXED" }`，可选 | 同批对端写、接收方清除。仅存进程内，不接受模型输入。事件与领取时间保存在 subagent_mail。PASS 由最终测试状态和命令回执判定。 |
| Entry.versions | `number`，可选，初始按 0 处理 | 编码端每次发布增加一，只允许首版与三次修复。随 TaskBoard 释放，不跨进程恢复。 |
| ResearchContext.collaboration.sync | `(action: "ready" \| "failed" \| "next", signal: AbortSignal) => Promise<"READY" \| "FAIL" \| "FIXED" \| "PASS" \| "STOP">`，可选 | 仅由配对 endpoint 注入。child-runner 在等待前挂起、结束后恢复。使用本任务取消信号，不进入模型工具列表。中断、对端失败或版本上限阻止联调成功。 |
| Settings.maxSteps | `number`，默认 128 | 由 normalizeSettings 限定 1 至 512，设置页更改后持久化，聊天入口传给主循环。仅用于父轮基础步数。 |

### 2026-12-26 · 工作台线程视图（7acf541 + dbb6121）

`packages/subagent/subagent-recovery/src/ownership-claim.ts` 的 `SubagentThread` 扩展 `ReturnType<typeof listSubagentThreads>[number]`。会话授权后的 GET 在线程列表响应中装配下列可选属性。视图经过 HTTP 传递给当前会话的工作台，不回写任务记录，不进入模型上下文。新响应按任务 ID 替换前端快照，切换会话时清空。字段缺省不能视为操作授权。

| 字段 | TypeScript 类型 | 默认和用途 |
| --- | --- | --- |
| awaitingApproval | boolean | 服务端取 Boolean(pendingApproval)，无通知为 false。控制台显示待审批标记。 |
| pendingApproval | ApprovalNotice | 默认 undefined。来自当前运行时的 pendingApproval(owner, id)，工作台据此建立审批卡片。 |
| workflow | TaskWorkflowView | 默认 undefined。inspectWorkflowTasks 批量读取，缺失时 formatSubagentStatus 使用旧状态。 |
| writeReviewPending | boolean | 按 pendingWriteReviews 的 ID 集合求值，未命中为 false。交由用户核对，成功 PATCH 后为 false。 |

## 2026-12-28 · V2 数据字典增量（`c286e8f` 工作区）

以下为本轮 V2 模型驱动重构、1:1 模型强度路由、派发卡片及任务规划清单新增或变更的核心类型与字段。

| 对象与定义位置 | 字段 / 类型 / 默认值 | 创建、消费、持久化与边界 |
| --- | --- | --- |
| `packages/protocol/src/lib/settings.ts` · `SubagentModelSelection` | `{ model: string; effort: ReasoningEffort }` | 由 `normalizeSubagentModels` 向后兼容解析（兼容旧纯字符串及新对象）；`resolveSubagentModel` 在非默认档位缺失时回退至 `default`，并按 `reasoningOptions` 校验 `effort`。持久化于用户设置，不直接进入子模型上下文。 |
| `packages/protocol/src/lib/settings.ts` · `SUBAGENT_MODEL_TIERS` | `["default", "fast", "strong", "maintenance"]` | 定义 1:1 模型与思考强度计算档位路由；设置页按该列表 1:1 复刻 `DefaultModelRows`。 |
| `packages/subagent/subagent-contract/src/role-budget.ts` · `SubagentAccess` | `"readonly" \| "workspace"` | V2 极简权限模型，替代原 4 角色静态工具白名单。结合 `ToolMeta.effect`、`isSensitivePath` 与工作区边界做运行期鉴权。 |
| `packages/conversation-trace/src/types.ts` · `SubagentTraceKind` | 新增 `"readonly" \| "workspace"`（保留历史枚举值） | 兼容历史会话 trace 投影与新 V2 子任务轨迹展示。 |
| `packages/subagent/subagent-recovery/src/runtime-types.ts` · `ResearchContext` | 新增 `projectId?: string`、`emitArtifact?: ...`、`acquireWriteLock?: ...`、`resolveExplicitModel?: ...` | 由 `agent-loop/run.ts` 与 `subagents/route.ts` 装配传入；仅存于当前进程执行链，不落盘、不序列化给模型。 |
| `packages/subagent/subagent-recovery/src/runtime-types.ts` · `RunningTask` | 新增 `activeWriteLocks?: Set<...>`（或动态锁释放句柄集合） | 跟踪运行中子任务通过 `acquireChildWrite` 持有的动态写锁；任务结算或取消时在 `finally` 中释放。 |
| `packages/subagent/subagent-recovery/src/ownership-claim.ts` · `listSubagentThreads` 返回项 | 新增 `parentCallId`、`taskKey`、`writtenPaths`、`artifactIds` | 供前端 `DelegationDispatchCards` 与 `SubagentConversation` 产出栏渲染任务归属、写入文件与 HTML/应用产物列表；缺省值向后兼容旧记录。 |
| `packages/subagent/subagent-contract/src/task-contract.ts` · `DELEGATE_SPEC` | 保留 `dispatch: "all" \| "async"`、`dependsOn`、`writeScope` / `readScope`（文件或目录）、内联 `context`、`modelTier`；移除 `background`、`channel`、`feedbackTo`、`startWhen`、`fallbackKey`、`requiredFactKeys` | 模型可见工具协议；同步移除 `RESEARCH_SPEC` 与 `SIGNAL_SPEC`。 |
| `packages/subagent/subagent-contract/src/result-contract.ts` · `TaskResult` | 支持最高 16,000 字符自由自然文本摘要与 `artifactIds` | 不再强制结构化取证 JSON、`factKeys`、`quote` 或 `reviewCandidate` 校验；支持真实网页/代码交付。 |

## 2026-12-28 · 管理页局部状态（c805ad3 工作区）

`packages/ui/src/components/subagent/SubagentConsole.tsx` 持有以下 React 状态，均为必有值，仅在当前组件实例内修改。卸载后重建，不进工作台持久化快照、服务端或模型。

| 名称 | 类型和初值 | 写入与消费 |
| --- | --- | --- |
| view | `"threads" \| "files" \| "stats"`，初值 threads | 文件夹和统计按钮切换，再点当前按钮或左侧返回键回到列表。正文互斥，切换时重置滚动容器。 |
| fileTab | `"tree" \| "outputs"`，初值 tree | 文件分段按钮决定展示 FileTree 或产出与变更。离开文件视图保留分段值，卸载文件树会清空展开状态。 |
| treeRev | `number`，初值 0 | 刷新时加一，和父组件 refreshKey 拼接后交给 FileTree。目录组件卸载会取消 useFile 请求。 |

## 2026-12-29 · 项目内总控台与一等公民独立工作线程数据字典增量

仅在项目内对话（`Boolean(session.projectId)`）生效；非项目普通对话保持原契约与默认值不变。

| 对象与定义位置 | 字段 / 类型 / 默认值 | 创建、消费、持久化与边界 |
| --- | --- | --- |
| `packages/protocol/src/lib/shared.ts` · `StoredMessage.artifactIds` | `string[] \| undefined`，默认 `undefined` | 由 `agent-loop/src/run.ts` `executeDelegation` 在整批委派产生 1 个以上产物时写入（保留 `artifactId` 为首项兼容旧消费方）。持久化于 `messages.data`；由 `collectChangedPaths`、`collectOutputs`、`TurnFileChanges` 与项目主对话 `extractTurnDeliverables` 消费。 |
| `packages/agent-loop/src/run.ts` · `executeTurn` 入参 `projectOrchestrator` | `boolean \| undefined`，默认 `undefined`（非项目） | 由 `packages/application/chat/src/index.ts` 按 `Boolean(project)` 传入。启用后切换 `PROJECT_ORCHESTRATOR_PROMPT`、收紧主控台工具面至 `PROJECT_ORCHESTRATOR_READONLY_TOOLS` + 委派工具、跳过无条件 `selfCheck()`，并向委派上下文传递 `projectWorker: true, depth: 0`。 |
| `packages/subagent/subagent-recovery/src/runtime-types.ts` · `ResearchContext` | 新增 `inputId?: string`、`projectWorker?: boolean`、`depth?: number`、`runDelegation?: (call, signal, parentCallId) => Promise<TraceToolResult>` | 仅存在于进程内运行上下文，不落盘、不序列化给模型。`depth` 标记嵌套层级（主对话 `0`、项目工作线程 `1`、二级子任务 `2`）。`runDelegation` 由 `TaskScheduler.launch` 仅对 `scope.canDelegate` 的项目一级工作线程注入，避免 `subagent-child` 反向依赖编排层。 |
| `packages/subagent/subagent-guardrails/src/capability-scope.ts` · `CapabilityScope` | 新增 `toolsFor(history)`、`deferredCatalog: string`、`workerDisabled: Record<string, string>`、`projectWorker: boolean`、`canDelegate: boolean` | 非项目模式下 `toolsFor` 直接返回 `specs` 且保持 `PARENT_ONLY_TOOLS` 拦截；项目工作线程模式下放通 `read_terminal`、`list_terminals`、`list_terminal_logs`、`read_tool_result`、`load_tools`（`workspace` + 可执行沙箱下另放通 `write_stdin`、`stop_terminal`），并在 `depth=0` 时附带 `delegate_tasks` / `manage_agents`。 |
| `packages/ui/src/components/trace/Trace.tsx` · `Trace` props | 新增 `hiddenSayIds?: ReadonlySet<string>` | 仅项目主对话传入已上浮外显的分工说明 `assistant.id` 集合，避免外层正文与折叠框内重复渲染同一段分工说明。 |

### 补充：Subagent（普通对话）与线程（仅项目内）概念及入口边界（2026-12-29）

| 维度 | Subagent（普通对话 `!session.projectId`） | 线程（项目内 `Boolean(session.projectId)`） |
| --- | --- | --- |
| 定位 | 主对话轮内调用的工具型子代理，随该轮委派完成即收口 | 一等公民独立工作线程，拥有独立生命周期（新建、续聊、暂停、恢复、停止、重试、独立模型） |
| `/api/sessions/:id/agent/subagents` | `GET ?threads=1/active` 返回 `{ tasks: [] }`；`POST`/`PATCH`/`DELETE` 返回 `403` | 全部放行，且 `POST` 创建/续聊上下文注入 `inputId`、`projectWorker: true`、`depth: 0` |
| 右侧工作台与入口 | 隐藏「线程」页签/区块/卡片/搜索项；`RESTORE_SESSION(allowThreads: false)` 剔除旧线程页签，`PURGE_THREAD_TABS` 清理会话移出项目后的残留 | 显示「线程」管理页、`新线程` 草稿、ContextPopover 线程区块、NewTab「线程」卡片、QuickOpen 线程搜索及项目主对话分发卡片 |

### 补充：审查问题全量修复字段增量（2026-12-29）

| 对象与定义位置 | 字段 / 类型 / 默认值 | 说明 |
| --- | --- | --- |
| `packages/subagent/subagent-recovery/src/runtime-types.ts` · `ResearchContext.drainDelegations` | `() => Promise<readonly { taskId; status; summary?; writtenPaths?; artifactIds? }[]>` | 仅项目一级工作线程由 `TaskScheduler.launch` 注入，在线程结束前 `board.drain()` 补收未等待的二级异步任务并合并写入路径与产物 ID。 |
| `packages/subagent/subagent-recovery/src/ownership-claim.ts` · `TaskAssignment.depth` | `number \| undefined`，默认省略（`0`） | 二级及以上派生任务记录嵌套深度；`listSubagentThreads` 同步透出，供右侧 `SubagentConsole` 区分一级线程与缩进的 `二级 Subagent`。 |
| `packages/ui/src/components/chat/ChatPane.tsx` · `ChatPane` props `isProject` | `boolean \| undefined` | 显式标记项目主对话，避免刷新首帧 `projectName` 未就绪时闪烁。 |

### 补充：产出物库聚合与 9 项深度审查修复增量（2026-12-29）

| 对象 / 函数与定义位置 | 类型 / 签名 | 说明 |
| --- | --- | --- |
| `packages/storage/src/store.ts` · `appendSessionArtifact` | `(userId: string, sessionId: string, a: Artifact) => Artifact` | 在 SQLite 事务内校验会话归属、原子递增 `history_revision`、写入 `artifacts` 与 `artifact_versions`；不依赖旧内存 `s.revision`，避免右侧独立线程在主对话并发推进后撞 `HistoryConflict` 丢产物。 |
| `packages/storage/src/store.ts` · `listSessionSubagentWrittenFiles` | `(userId: string, sessionId: string) => { path: string; ts: number }[]` | 聚合 `subagent_tasks.result.writtenPaths` 与 `snapshot.writtenPaths`，去重并保留最新 `updated_at`，供 `GET /api/artifacts` 补齐项目线程直接落盘文件。 |
| `packages/storage/src/store.ts` · `toMeta` / `createSession` | `multiAgent: boolean` | `multi_agent === 0` 时显式投影 `multiAgent: false`（不再省略为 `undefined`），修复普通对话关闭多 Agent 开关无效的缺陷。 |
| `packages/protocol/src/lib/outputs.ts` · `normalizeOutputPath` | `(value: unknown) => string \| undefined` | 统一规范化 `/workspace/` 与 `./` 前缀、反斜杠及越界路径，供 `collectChangedPaths`、`collectOutputs` 与 `GET /api/artifacts` 共用。 |
| `packages/subagent/subagent-recovery/src/runtime-types.ts` · `ResearchContext.parentTaskId` / `parentScope` | `string \| undefined` / `{ access; writeScope?; readScope?; hosts? }` | `parentTaskId` 用于 `WriteLockCoordinator` 祖先静态写锁豁免（防二级派生自死锁）；`parentScope` 在 `WorkflowEngine.prepare` 中强制子任务只能维持或收窄父边界（防权限逃逸）。 |
| `packages/subagent/subagent-recovery/src/runtime-types.ts` · `RunningTask.parentTaskId` | `string \| undefined` | 内存运行表记录直系父任务 ID，供 `acquireChildWrite` 与 `checkBatchWrites` 沿祖先链回溯（带 `visited` 防环）。 |
| `packages/ui/src/components/outputs/OutputsCard.tsx` · `TurnFileChanges` | 新增 `excludePaths?: ReadonlySet<string>` | 仅剔除已被 `ProjectDeliverableCards` 展示的产物关联文件，保留同轮修改的其他源码文件。 |

### 补充：项目主对话行内可点击线程芯片（2026-12-29）

| 对象 / 函数与定义位置 | 类型 / 签名 | 说明 |
| --- | --- | --- |
| `packages/ui/src/components/chat/dispatch-match.ts` · `InlineThreadRef` | `{ name: string; taskId?: string; status?: string }` | 行内可点击线程引用的最小视图模型；`status` 优先取实时线程状态（含 `approval`），回退工具回执或 `running`/`queued`。 |
| `packages/ui/src/components/chat/dispatch-match.ts` · `extractTurnThreadRefs` | `(steps, threads?, live?) => InlineThreadRef[]` | 汇总本轮 `delegate_tasks` 回执/参数及本会话历史线程（过滤长度 `< 2`、本轮优先去重），替代原 `DelegationDispatchCards` 长条卡片。 |
| `packages/ui/src/lib/thread-chips.ts` · `createRehypeThreadChips` | `(names: readonly string[]) => () => (tree: HNode) => void` | 按长度降序转义正则（防短名抢占长名），将 Markdown 正文里的线程名转为 `span.thread-chip[dataThreadName]`，跳过 `pre`/`code`/`a`/`script`/`style` 及已有 `.file-chip`/`.thread-chip`。 |
| `packages/ui/src/components/chat/Markdown.tsx` · `Markdown` props | 新增 `threadRefs?: readonly InlineThreadRef[]`、`onOpenThread?: (thread: InlineThreadRef) => void` | 仅项目主对话分工说明与汇总回答传入；支持点击与 `Enter`/`Space` 在右侧打开对应线程（无 `taskId` 回退打开线程列表）。 |

### 补充：对话与线程级命令权限覆盖（2026-12-29）

| 对象 / 函数 / 接口 | 类型 / 签名 | 说明 |
| --- | --- | --- |
| `packages/protocol/src/lib/settings.ts` · `COMMAND_APPROVAL_MODES` / `CommandApprovalMode` / `isCommandApprovalMode` | `["ask", "readonly", "auto"]` / `(v: unknown) => v is CommandApprovalMode` | 统一全局、会话、线程三层命令确认模式类型与运行时守卫。 |
| `packages/protocol/src/lib/shared.ts` · `SessionMeta.commandApproval` | `CommandApprovalMode \| undefined` | 持久化于 `sessions.command_approval`（`NULL` 表示继承全局 `settings.commandApproval`）。 |
| `packages/subagent/subagent-contract/src/task-contract.ts` · `TaskContract.commandApproval` | `CommandApprovalMode \| undefined` | 仅在 `parseTaskContract(..., { allowCommandApproval: true })`（控制台/线程接口）允许写入，**不暴露于 LLM `ToolSpec`**，防止模型通过 `delegate_tasks` 自我提权。 |
| `packages/subagent/subagent-recovery/src/ownership-claim.ts` · `getSubagentCommandApproval` / `setSubagentCommandApproval` | `(owner, id) => CommandApprovalMode \| undefined` / `(owner, id, mode \| null) => TaskRecord \| undefined` | 从 `subagent_tasks.contract` 读写 `$.commandApproval`；更新仅允许作用于当前逻辑线程代表尝试（`threadHead`）。 |
| `packages/subagent/subagent-recovery/src/runtime-types.ts` · `ResearchContext.resolveCommandApproval` | `(taskId: string) => Settings["commandApproval"] \| undefined` | 运行期每次审批前按「线程覆盖 → 会话覆盖 → 全局设置」动态取值，切换后即时对下一次命令生效。 |
| `PATCH /api/sessions/:id` | `{ commandApproval: CommandApprovalMode \| null }` | 更新或清除（`null`）会话级命令确认覆盖；校验 `user_id`。 |
| `PATCH /api/sessions/:id/agent/subagents?taskId=...` | `{ commandApproval: CommandApprovalMode \| null }` | 更新或清除（`null`）独立线程命令确认覆盖（`POST` 续聊同样支持可选 `commandApproval`）。 |
