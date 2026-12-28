# 01 · 统一入口与工具协议

> 2026-12-24（日本） · `feat/subagent-recovery` · `adfd6e1` 加本轮工作区修改。异步协作见[图 09](../diagrams/subagent/09-async-delegation.svg)。历史行号与外链保留原提交基线。

![入口与协议](../diagrams/subagent/01-entry.svg)

## 统一门面

`src/subagent.ts` 导出四个父工具规格、编排器、delegationService、runSubagentTool 和类型。子分支的 agent_signal 在 child-runner.ts 受控注入。

`runSubagentTool(call, ctx)` 位于 `tool-adapter.ts`。`DelegationContext extends ResearchContext`，其中 `origin` 与 `parent` 为必填，`orchestrator` 为可选。`parseToolArgs(call.arguments)` 是外部依赖（只需了解语法解析），契约校验另由本模块负责。

`delegationService` 优先使用 Host 注入对象，缺省惰性复用同一备用编排器，主轮的占位和子分支写锁在同一实例中比较。

## 父模型工具路径

| call.name | 执行入口 | 结果 |
|---|---|---|
| research | 拒绝 implementation；start → collectSettlements | 单项 formatTaskResult；resultToolStatus 决定状态 |
| delegate_tasks | startPlan | 默认 collectSettlements 收齐，async/background 立即返回分配的 ID 和初始状态 |
| manage_agents | manage → TaskBoard、编排器或 mailHistory | status、wait、send、cancel、add_dependency、remove_dependency、replace_task、history。只有 wait 挂起。history 按原归属查询单个任务，无需复活旧句柄 |
| recover_subagent_tasks | 没有 taskIds 或 []：列记录、核验、递归 canRecover；有 ID：recoverTasks | 只查不运行，或恢复选定尝试及必要上游 |

恢复入口还检查 interruptedInputId 和禁用状态；taskIds 最多 40 项，每项非空且不超过 120 字符，执行前 Set 去重。`canRecoverTransitive` 缓存各节点可恢复性并用 visiting Set 防循环。上游已验收则复用，否则须可恢复。

`SubagentRequestError(403)` 映射到 denied，其他请求错误映射到 error，父轮取消或到期优先标记 cancelled。管理操作先验证范围和字段，整组检查后再取消。

## 异步收件箱

`collectSettlements(assignments, receive)`：

1. pending = Set(taskId)，queue = []，received = Map，sequence = 0。
2. 为每个 finished 注册一次 then(success, failure)，均调用 publish；Promise 拒绝仍以原记录发事件并标 failed。
3. publish 用 pending.delete 去重，push 序号事件，wake?.()。
4. 消费循环无事件时 await new Promise 保存 resolve；事件到达后恢复并消费 queue.splice(0)，调用 receive。
5. 最终通过 assignments.map 从 received 取值，保持输入顺序。

`failed` 标志是完成 Promise 的拒绝，不是业务状态 `failed` 的同义词。前端实时通知不等于父模型已接收完整工具结果。

## 回执和业务完成程度

批内全 completed → batchStatus=completed；任一 completed/有核验事实/有写入路径 → partial；其余 failed。工具状态在父信号已取消时为 cancelled，整批失败为 unknown，否则 ok。`delegationReceipt` 只传回被引用的证据元数据、事实、验收、缺失键、未解决项、writtenPaths、verification 等。`delegationJson` 将其包装为说明和 JSON 文本。

## 设计审计点（未实测）

- `receive` 回调抛异常没有在收件箱内单独捕获；应核对调用者是否保证回调无异常。
- 实时结算事件以完成顺序发出，完整工具回执仍待全部结算；不应据此宣传流式传递给父模型。
- JSON 语法修复不能替代后续严格字段校验。

## 运行中父模型的决策入口

父模型主动 wait 时，即使只选下游，其他分支提出需要答复的问题也能解除等待。所选分支的新增提问在 reports，其余在 questions，回复使用 taskIds 与 replyTo。提前尝试收尾时 collectOutstanding(false) 在首个结果或待处理消息到达时返回，步骤入口调用 takeDecisions 合并通知。单批序列化预算 12000 字符，超出的整条通知留待后续步骤。最后一步才等待剩余普通分支全部结算。后台组独立存活，历史消息不会自行发起新主模型轮次。

## 2026-12-25 非法工具参数的历史回放（`243ccba` 工作区）

父轮 `packages/agent-loop/src/run.ts` 和子执行器 `child-runner.ts` 在收到工具调用后使用 `normalizeArgs`。能安全修复的参数沿用已有规范化逻辑，无法修复的原文仍用于执行校验、历史和诊断。`tool-adapter.ts` 解析失败时拒绝委派并生成带偏移的工具错误回执。仅凭后续请求中的空对象，不能判定上一次工具调用没有参数或已执行成功。

下一次请求由 `packages/llm/src/providers/openai-compatible.ts` 的 `toOpenAI` 或 `openai-responses.ts` 的 `toResponsesInput` 序列化。两者只在出站历史副本上调用 `replayArguments`，以原始调用 ID 关联先前的错误回执。Responses 先按当前调用列表或已答复 ID 过滤历史块，优先使用当前参数，避免原始块恢复已裁剪的内容。仅有原始块、追加调用和跨模型重建也使用同一校验。模型可依据工具错误回执发出新的调用，新的入站参数仍须经过完整解析、分工校验和权限检查。

### 2026-12-26 · 右侧工作台接入（7acf541 + dbb6121）

线程列表请求由 useSubagentSession 统一发起。GET 在会话鉴权后按逻辑线程代表任务 ID 合并审批、写锁与工作流。SubagentConsole 展示列表，ApprovalDock 读取审批明细。SubagentConversation 单独拉取当前任务详情，运行时刷新并通过 onSyncTask 同步当前页和历史页命中的记录。单文件核验提示、写锁核对入口可同时出现。点击解除锁定通过 PATCH 交给服务端核对，成功后刷新可见状态，不改磁盘文件。控制流见[工作台线程视图](../diagrams/subagent/README.md#workspace-threads)。

## 2026-12-28 · V2 同步说明（`c286e8f` 工作区）

- 父工具面已收敛为 3 个正交工具：`delegate_tasks`、`manage_agents`、`recover_subagent_tasks`；已移除 `research` 重复入口与子分支 `agent_signal`。
- `manage_agents` 仅保留 4 个动作：`status`、`wait`（`all` | `any`）、`cancel`、`send`。
- 全局默认自动开启多智能体协同，`packages/application/chat/src/index.ts` 固定 `multiAgent: true`，`apps/server/src/routes/api/sessions/[id]/agent/subagents/route.ts` 与 `packages/runtime/src/background.ts` 已移除 409 多 Agent 开关门控；`subagents/route.ts` 向子任务上下文透传真实 `emitArtifact` 与 `projectId`。
- `listSubagentThreads`（`ownership-claim.ts`）新增返回 `parentCallId`、`taskKey`、`writtenPaths`、`artifactIds`，驱动聊天主区域 Claude 风格派发卡片（`DelegationDispatchCards`）与右侧子智能体产出栏（`subagent-deliverables-bar`）。
- 前端已移除多 Agent 开关按钮（`ChatPane.tsx`、`Workspace.tsx`），设置页无多 Agent 开关；`ComposerBar.tsx` 与 `SubagentConsole.tsx` 共用 `ModelPicker.tsx` 保持 1:1 模型与思考强度选择一致。
- 项目采用「单进程持续对话」模型：侧栏点击项目直接打开其主会话（无独立 `ProjectHome` 仪表盘与「新建对话」按钮），项目下各并行任务作为子智能体线程运行，通过派发卡片与右侧工作台查看状态与产出物。

## 2026-12-28 · 子 Agent 管理页（c805ad3 工作区）

RightWorkbench 在 agents 页签挂载 SubagentConsole，线程来源仍为 useSubagentSession。管理页只切换组件正文，文件夹与统计不会派发 OPEN_TAB。默认线程列表共用 ThreadName，审批和异常提示跨视图保留。统计计算当前已加载的线程和会话产出，未加载的分页不计入。文件树按需挂载，useFile 在目录关闭或切换视图时取消读取。新建按钮只调用 onCreateSubagent，模型选择位于对话草稿。见[工作台线程视图](../diagrams/subagent/README.md#workspace-threads)。

## 2026-12-28 · 管理页提示和子对话加号（e006e16 工作区）

SubagentConsole 按会话挂载。停止和重试错误保存在组件内部，加载错误来自 useSubagentSession。关闭当前提示只影响展示，轮询、任务状态及上游关系不变。操作失败优先展示，关闭后仍可单独处理加载错误。相同加载错误持续发生时不重复提示，恢复或错误内容变化时解除隐藏。主动刷新可重新显示当前加载错误。

主、子对话共用 ChatPane 的加号按钮、Portal 菜单和文件输入框实现，每个实例仍单独持有附件和草稿。Workspace 通过 RightWorkbench 和 SubagentConversation 传递菜单回调。三个设置入口打开现有全局设置页。子对话打开快速选择器时，workbenchReducer 在 quickOpen 记录来源子页签。选择文件或产出时，来源仍为活动页签就交给 SET_LINKED_VIEW，在现有子对话内查看。主对话和通用快捷键沿用 openView。见[交互图](../diagrams/subagent/README.md#agent-composer-menu)。
