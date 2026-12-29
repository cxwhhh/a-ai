# 01 · 统一入口与工具协议

> 2026-12-24（日本） · `feat/subagent-recovery` · `adfd6e1` 加本轮工作区修改。异步协作见[图 09](../diagrams/subagent/09-async-delegation.svg)。历史行号与外链保留原提交基线。

![入口与协议](../diagrams/subagent/01-entry.svg)

> **2026-12-29（日本）定义拆分说明（目标架构，待源码实施）**：本文档已新增「核心概念拆分定义：Subagent vs 线程」章节，将原本混用在一起的概念正式拆分为 **体系 A：Subagent（普通对话按需子智能体）** 与 **体系 B：线程（项目专属独立工作线程）** 两套独立体系。以下新增章节属于**目标架构定义（尚未在源码中完成物理拆分）**；下方 `## 统一门面` 及 `2026-12-24`–`2026-12-28` 章节记录的仍为当前源码基线（已实现状态）。

## 核心概念拆分定义：Subagent vs 线程（2026-12-29 · 目标定义）

### 1. 两套体系边界总表

| 维度 | 体系 A：Subagent（子智能体） | 体系 B：线程（Project Thread / 工作线程） |
| --- | --- | --- |
| **可用范围** | **普通对话**（及极端复杂时，项目线程内部按需进行的二级调用） | **仅限「项目」内调用**（普通对话不可调用） |
| **主会话角色** | 普通对话仍以单流程思考与亲自执行为主（直接读写、推理、回答），按需委派局部任务 | 项目主会话是**纯总控主进程**，不写代码、不生产具体内容、不亲自合并文档 |
| **触发策略** | 按需轻触发（防上下文污染、局部大范围只读探索或独立子查询），不默认拆解 | 项目任务由主进程分析后，直接按模块拆分派发多个（如 4–5 个）并行工作线程 |
| **生命周期** | 依附于当前父轮 / 当前普通对话，**用完即收敛回主对话** | **独立生命周期**：异步持续运行、独立状态机、支持暂停 / 取消 / 断点恢复、跨轮次存活 |
| **工具与权限** | 轻量、局部委派，服务于当前对话的局部目标 | 与**新建独立对话平权**，享有全部工具与完整权限，产出物可独立打开 |
| **思考能力控制** | **由用户显式设置与控制**，框架不得越权覆写或擅自降档 | **由用户显式设置与控制**，框架不得越权覆写或擅自降档 |
| **嵌套调用** | 原则上不继续嵌套派生 | 每个线程默认按单流程闭环执行；仅在极其复杂的子问题下，才可按需二级调用独立 Subagent |
| **UI 位置与呈现** | 归属普通对话流内轻量折叠 / 结果回流，**不占用右侧独立线程面板** | 展示在**右侧工作台独立方框**内；主对话仅保留详细分工说明与最终可点击预览的产出物入口，思维链与过程细节需点进右侧线程查看 |

### 2. 体系 A：Subagent（普通对话按需子智能体）

- **定位与触发**：专用于普通对话中单流程遇到局部瓶颈时（例如大范围检索避免污染主上下文、独立子问题并行查阅），以及项目线程遇到极其复杂的子问题时按需发起的二级辅助调用。
- **主对话单流程优先**：普通对话保持“单流程思考 + 直接执行”的默认模式，不因接入 Subagent 而把常规读写和简单推理强行拆成多轮派单。
- **附属生命周期**：Subagent 绑定在当前父轮或当前普通对话上，完成局部任务后将结果收敛回调用方对话，不作为独立常驻任务长期存活在项目工作台里。
- **轻量化 UI 收口**：过程与结果在当前对话流内以轻量折叠块或结果回流方式呈现，**不进入右侧工作台的独立线程方框与独立线程管理页**。
- **思考强度归属用户**：模型选择与思考能力档位完全遵循用户显式配置，系统不擅自改变用户的思考强度设定。

### 3. 体系 B：线程（项目专属独立工作线程）

- **项目专属边界**：只有「项目」会话才能创建和调度线程；普通对话不暴露线程创建入口，也不挂载右侧独立线程方框。
- **项目主进程职责（纯调度、零直写）**：
  - 主进程只负责意图理解、需求分析、模块拆解、线程派发、状态汇总与最终交付入口展示。
  - **严禁主进程亲自写代码或产出正文内容**；包括最终的代码合并、文档整合、汇总打包等收尾工作，也必须交给专门的独立线程去完成。
- **一等公民工作线程模型**：
  - 项目任务启动后，主进程按分工直接拉起 4–5 个（或按任务复杂度决定的）并行工作线程。
  - 每个线程在能力上**等价于用户新建的一个独立单流程对话**：享有全部工具和完整权限，拥有独立上下文、独立生命周期（异步持续运行、独立状态机、暂停 / 取消 / 断点恢复）以及独立可打开的产出物。
  - 每个线程内部默认以单流程闭环推进；仅在极其复杂的子问题场景下，线程自身才可按需调用独立的 Subagent（二级调用，常规不触发）。
- **主台极简展示 + 右侧独立方框交互**：
  - 用户停留在项目主对话、未点开右侧线程时，主对话显示内容保持高度克制：
    - **派发阶段**：以自然对话文字**非常详细地说明**各项任务分别交给了哪些具体线程（例如 `xxx网页编码线程`、`xxx接口开发线程`、`xxx文档汇总线程` 等）以及各自分工范围；
    - **交付阶段**：等待各工作线程完成后，主对话只呈现收敛后的**最终产出物入口**，点击即可直接预览结果。
  - **过程下钻**：完整的思维链、工具调用明细、运行状态与线程内独立产出物，均在**右侧工作台独立方框（独立线程对话框）**内查看与交互。
- **思考深度控制**：项目主进程与各线程的模型及思考能力完全由用户显式设置。

### 4. 与现行源码基线的差异对照（已实现 vs 待改造）

当前仓库基线（`c286e8f` / `e006e16`）中，`packages/subagent` 与全局 `multiAgent: true` 尚未区分「普通对话 Subagent」与「项目线程」，两类语义仍共用同一套入口、工具与右侧工作台。后续实施拆分时需落地以下 4 个工程切面（**以下均尚未实现，不得视为现有能力**）：

1. **入口与工具协议门控**：按会话归属分流——普通对话仅暴露轻量 Subagent 委派能力；项目会话专属开放独立线程的派发、管理与断点恢复能力，禁止普通对话调用线程。
2. **右侧工作台归属**：右侧工作台的独立方框、线程列表及独立线程管理页收敛为项目模式专属；普通对话不挂载独立线程面板，Subagent 仅在对话流内轻量收口。
3. **项目主会话约束与提示词**：明确项目主会话的纯调度、零直写边界，要求派发时输出详细的自然语言分工说明，并将代码合并与文档整合等收尾任务也派给专门的独立线程。
4. **产物聚合与预览协议**：支持各线程产出物像新建对话一样在各自线程内独立打开，同时将最终产出物引用上浮到项目主对话，供用户点击直接预览。

## 统一门面

> **现行源码基线说明**：当前源码（`2026-12-24`–`2026-12-28`）尚未完成上述「体系 A：Subagent」与「体系 B：线程」的物理拆分，以下章节记录的是现有统一门面实现。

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

> **目标拆分归属**：本节记录的右侧工作台独立方框与独立线程会话能力，在 2026-12-29 目标定义中归属「体系 B：项目线程」（待后续源码按会话类型门控收敛）。

线程列表请求由 useSubagentSession 统一发起。GET 在会话鉴权后按逻辑线程代表任务 ID 合并审批、写锁与工作流。SubagentConsole 展示列表，ApprovalDock 读取审批明细。SubagentConversation 单独拉取当前任务详情，运行时刷新并通过 onSyncTask 同步当前页和历史页命中的记录。单文件核验提示、写锁核对入口可同时出现。点击解除锁定通过 PATCH 交给服务端核对，成功后刷新可见状态，不改磁盘文件。控制流见[工作台线程视图](../diagrams/subagent/README.md#workspace-threads)。

## 2026-12-28 · V2 同步说明（`c286e8f` 工作区）

- 父工具面已收敛为 3 个正交工具：`delegate_tasks`、`manage_agents`、`recover_subagent_tasks`；已移除 `research` 重复入口与子分支 `agent_signal`。
- `manage_agents` 仅保留 4 个动作：`status`、`wait`（`all` | `any`）、`cancel`、`send`。
- 全局默认自动开启多智能体协同，`packages/application/chat/src/index.ts` 固定 `multiAgent: true`，`apps/server/src/routes/api/sessions/[id]/agent/subagents/route.ts` 与 `packages/runtime/src/background.ts` 已移除 409 多 Agent 开关门控；`subagents/route.ts` 向子任务上下文透传真实 `emitArtifact` 与 `projectId`。
- `listSubagentThreads`（`ownership-claim.ts`）新增返回 `parentCallId`、`taskKey`、`writtenPaths`、`artifactIds`，驱动聊天主区域 Claude 风格派发卡片（`DelegationDispatchCards`）与右侧子智能体产出栏（`subagent-deliverables-bar`）。
- 前端已移除多 Agent 开关按钮（`ChatPane.tsx`、`Workspace.tsx`），设置页无多 Agent 开关；`ComposerBar.tsx` 与 `SubagentConsole.tsx` 共用 `ModelPicker.tsx` 保持 1:1 模型与思考强度选择一致。
- 项目采用「单进程持续对话」模型：侧栏点击项目直接打开其主会话（无独立 `ProjectHome` 仪表盘与「新建对话」按钮），项目下各并行任务作为子智能体线程运行，通过派发卡片与右侧工作台查看状态与产出物。

> **与 2026-12-29 目标定义的关系**：上述「全局默认开启 `multiAgent: true`」为拆分前的现行基线状态；后续将按 2026-12-29 目标定义拆分为「普通对话（体系 A：Subagent）」与「项目（体系 B：线程）」两套独立路径。

## 2026-12-28 · 子 Agent 管理页（c805ad3 工作区）

> **目标拆分归属**：本节记录的右侧独立线程管理页与线程列表能力，在 2026-12-29 目标定义中归属「体系 B：项目线程」（待后续源码按会话类型门控收敛）。

RightWorkbench 在 agents 页签挂载 SubagentConsole，线程来源仍为 useSubagentSession。管理页只切换组件正文，文件夹与统计不会派发 OPEN_TAB。默认线程列表共用 ThreadName，审批和异常提示跨视图保留。统计计算当前已加载的线程和会话产出，未加载的分页不计入。文件树按需挂载，useFile 在目录关闭或切换视图时取消读取。新建按钮只调用 onCreateSubagent，模型选择位于对话草稿。见[工作台线程视图](../diagrams/subagent/README.md#workspace-threads)。

## 2026-12-28 · 管理页提示和子对话加号（e006e16 工作区）

> **目标拆分归属**：本节记录的独立子对话窗口与管理页交互能力，在 2026-12-29 目标定义中归属「体系 B：项目线程」（待后续源码按会话类型门控收敛）。

SubagentConsole 按会话挂载。停止和重试错误保存在组件内部，加载错误来自 useSubagentSession。关闭当前提示只影响展示，轮询、任务状态及上游关系不变。操作失败优先展示，关闭后仍可单独处理加载错误。相同加载错误持续发生时不重复提示，恢复或错误内容变化时解除隐藏。主动刷新可重新显示当前加载错误。

主、子对话共用 ChatPane 的加号按钮、Portal 菜单和文件输入框实现，每个实例仍单独持有附件和草稿。Workspace 通过 RightWorkbench 和 SubagentConversation 传递菜单回调。三个设置入口打开现有全局设置页。子对话打开快速选择器时，workbenchReducer 在 quickOpen 记录来源子页签。选择文件或产出时，来源仍为活动页签就交给 SET_LINKED_VIEW，在现有子对话内查看。主对话和通用快捷键沿用 openView。见[交互图](../diagrams/subagent/README.md#agent-composer-menu)。

### 2026-12-29 · 流式输入和文件定位（c68739c 工作区）

主对话和 SubagentConversation 的 ChatPane 在同一操作位互斥渲染停止或提交。运行中没有有效草稿也没有附件时保留停止，输入文字或附加文件后切换为提交。队列、上传和权限条件只决定提交能否执行。清空后若仍在运行，操作位自动切回停止。渲染不发请求，提交继续经过原有表单和线程回调。

点击回答中的短文件名时，resolveFileName 先查产出和明确路径，再根据工具回执及子任务 outputFiles 定位。Workspace.openView 更新打开次数并分发 OPEN_TAB。RightWorkbench 使用文件所属会话隔离内容，Canvas 目录按钮通过 onOpenFile 打开逐级累积路径。FileTree 只在当前路径变化时展开其祖先。手动刷新、重新打开文件、线程状态或工具次数变化都会更新读取依赖，目录和正文共享 Canvas 的刷新键。FileDrawer.useFile 在 effect 清理时用 AbortController 取消旧请求，并在 Promise 回调写状态前检查信号。读取仍受原会话工作区授权限制。

若接口明确返回文件不存在，保留已有同路径产出快照逻辑。没有快照时，改动视图可展示本会话最后一次成功编辑的片段或写入记录。此分支不写盘、不恢复文件，也不处理其他读取错误。
