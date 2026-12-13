# Subagent API 与数据字典

> 当前版本为 `feat/subagent-recovery` 的 `2d0e5a0` 加 2026-12-13 工作区修改。历史行号和 GitHub 链接对应 `f1b2dd3`，新增行为见[恢复与交付验收图](../diagrams/subagent/08-recovery-checks.svg)及[测试索引](../reference/subagent-tests.md)。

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

**运行边界：** 继承的 14 个字段见 ResearchContext。

## TaskContract

定义：[subagent-contract/src/task-contract.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-contract/src/task-contract.ts#L6)。

模型或用户提交的任务契约，经 parseTaskContract 严格校验；登记后作为记录的一部分。

| 字段 | TypeScript 类型 | 必填 | 来源 / 约束 / 消费用途 |
|---|---|:---:|---|
| `task` | `string` | 是 | 1–4000 字符，trim 后非空。 |
| `name` | `string` | 否 | 原值不超过120字符；trim、折叠空白、截断24字符；指纹排除名称。 |
| `role` | `SubagentRole` | 否 | research/review/analysis/implementation；默认 research；research 入口禁止 implementation。 |
| `purpose` | `string` | 否 | 最多200字符；用途描述。 |
| `acceptance` | `string[]` | 否 | 最多8项，每项500字符；验收项；批量计划要求非空。 |
| `plan` | `string[]` | 否 | 最多8项，每项500字符；有序步骤；批量计划要求非空。 |
| `factKeys` | `string[]` | 否 | 最多8项，每项120字符；NFKC、trim、lowercase，字符集与唯一性检查。 |
| `tools` | `string[]` | 否 | 最多12项，每项64字符；省略使用角色默认，空数组不授予工具。 |
| `paths` | `string[]` | 否 | 最多12项，每项500字符；读范围，仍受 resolvePath 与敏感路径限制。 |
| `writePaths` | `string[]` | 否 | 最多12项，每项500字符；仅 implementation 精确写目标；禁止目录/通配符。 |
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
| `steps` | `number` | 是 | 角色上限 research 8/review 6/analysis 7/implementation 24。 |
| `tokens` | `number` | 是 | 累计输入+输出额度；手动512–256000，非执行角色默认 max(48000, contextWindow)，执行角色默认 min(256000,max(48000,2×window))。 |
| `timeoutMs` | `number` | 是 | 600000–1800000毫秒；默认600000；排队期间不启动自身总时限。 |
| `idleTimeoutMs` | `number` | 是 | 默认30000；显式10–180000毫秒；审批及脚本等待期间可暂停 idle。 |
| `toolCalls` | `number` | 是 | 只读默认16/上限24，执行默认36/上限48；允许0。 |

**运行边界：** 单次 contextWindow 和累计 tokens 不等价。非执行角色默认 token 分支没有显式 MAX_TASK_TOKENS 截断；不要把手动上限误作所有默认路径的绝对上限。

## TaskAssignment（内部）

定义：[subagent-recovery/src/ownership-claim.ts](https://github.com/cxwhhh/a-ai/blob/f1b2dd3851311171dab35f1ef6bb667ade3ba3c4/packages/subagent/subagent-recovery/src/ownership-claim.ts#L23)。

嵌入数据库 contract JSON 的编排元数据。

| 字段 | TypeScript 类型 | 必填 | 来源 / 约束 / 消费用途 |
|---|---|:---:|---|
| `key` | `string` | 否 | 批内 taskKey。 |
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
| `limits` | `BudgetLimits` | 是 | limits JSON；兼容旧记录缺 idleTimeoutMs。 |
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
| `SubagentThread` | ownership-claim.ts L282 | listSubagentThreads 返回元素与 awaitingApproval 可选字段交集 |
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
