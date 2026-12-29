---
title: 异步委派、编排写锁、子执行引擎与 SQLite 安全恢复（历史档案）
domain: subagent
kind: history
status: superseded
truth_source: false
superseded_by: docs/domains/subagent/SPEC.md
packages: [packages/subagent]
updated: 2026-12-24
---

# 异步委派、任务编排、双向写锁、子执行引擎与 SQLite 安全恢复

> 日期：2026-12-24（基于 `feat/subagent-recovery@adfd6e1` 加本地工作区修改） · 所属分支：`a-ai-feat-subagent-recovery`
> 本篇完整整合了原 `subagent-01-entry.md`（统一门面/父工具/异步收件箱/决策入口）、`subagent-02-orchestration.md`（2.1–2.9）、`subagent-03-contract.md`、`subagent-05-child.md`（5.1–5.6 + 异步通信与阶段证据）、`subagent-06-recovery.md`（6.1–6.5 + 异步恢复与 Host 重启移交）、`adr/subagent-design-notes.md`（S-011、S-012）以及 `reference/` 中的 2026-12-24 数据字典、函数增量与测试回归。
> 关联高清图件：[01-entry.svg](../diagrams/subagent/01-entry.svg) ([PNG](../diagrams/subagent/01-entry.png)) · [02-orchestration.svg](../diagrams/subagent/02-orchestration.svg) ([PNG](../diagrams/subagent/02-orchestration.png)) · [03-contract.svg](../diagrams/subagent/03-contract.svg) ([PNG](../diagrams/subagent/03-contract.png)) · [05-child.svg](../diagrams/subagent/05-child.svg) ([PNG](../diagrams/subagent/05-child.png)) · [06-recovery.svg](../diagrams/subagent/06-recovery.svg) ([PNG](../diagrams/subagent/06-recovery.png)) · [09-async-delegation.svg](../diagrams/subagent/09-async-delegation.svg) ([PNG](../diagrams/subagent/09-async-delegation.png)) · [10-workflow.svg](../diagrams/subagent/10-workflow.svg) ([PNG](../diagrams/subagent/10-workflow.png))。

## 第一部分：统一入口与工具协议（01）

![入口与协议](../diagrams/subagent/01-entry.svg)

## 统一门面` 及 `2026-12-24`–`2026-12-28` 章节记录的仍为当前源码基线（已实现状态）。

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

---

## 第二部分：任务编排、并发与双向写锁（02）

> 2026-12-24（日本） · `feat/subagent-recovery` · `adfd6e1` 加本轮工作区修改。异步协作见[图 09](../diagrams/subagent/09-async-delegation.svg)。历史行号与外链保留原提交基线。

![任务编排](../diagrams/subagent/02-orchestration.svg)

## 2.1 编排器运行对象

2026-12-25 · `7b764b5` 加工作区修改。[图 14](../diagrams/subagent/14-runtime.svg) 更新了本章的文件分工。`orchestrator.ts` 保留公开类，`workflow-engine.ts` 持有 `running: Map<string, RunningTask>`、`pendingApprovals`、`writeLocks`、`accepting`。`start`/`continueTask` 可独立执行；`startPlan` 负责批量分工；`recoverTasks` 重建旧 DAG。`activeWriteOwner` 和 `trackParentWrite` 把父轮写入操作交给双向锁。

## 2.2 准入、DAG 与事务

`admitDelegation` 拒绝 disabled.research、depth != 0 和超出角色的显式工具。`plan-compiler.ts` 的 `PlanCompiler.compile` 调用 `parseDelegationPlan` 校验 objective/reason/synthesis/assignments、分工角色与步骤/验收项、事实唯一归属、taskKey、dependsOn；默认 all 可直接接收单项，缺省字段先按契约补齐。构造直接依赖索引、下游邻接表和入度，按 Kahn 风格拓扑排序；循环/未知依赖在登记前拒绝。

`startPlan` → `registerAssignments`：parent.assertOpen → 同一同步 SQLite 事务中 settleInterrupted、依拓扑顺序 prepare、parent.validate、checkBatchWrites、admit、enroll → 提交后 parent.assign → TaskScheduler 按拓扑顺序执行 launch/queueAfter。ready 与 claim 同事务提交，排队节点改图递增 revision 和任务版本，旧 Promise（异步结果句柄）即使完成也不能领取。

事务失败时不启动已预检的前几个分支。SQLite 调用是同步的，JS 同步段中不经过 await；它不是通用分布式锁，也不保障不同会话或外部程序的文件并发。

## 2.3 prepare逐阶段

| 阶段 | 源码关键动作 | 不变量 |
|---|---|---|
| 接入 | accepting、getSubagentTask、getTaskThreadState | 关闭/不存在/活跃/暂停时拒绝 |
| 恢复 | mayHaveWritten、canSafelyRecoverWrites | 非微调有写入须安全核验；微调不能自动重试 |
| 契约 | parseTaskContract、历史 timeout 兼容、续聊/微调读权限 | 普通写入分支续聊禁执行工具并继承 `readOnlyFiles`；微调仅开放单文件但将原 `paths`/`contextFiles` 保留在 `assignment.readScope` 供后续普通续聊还原 |
| 准入 | admitDelegation、budgetLimits | 角色和有效预算 |
| 能力 | capabilityScope、scope.find | 明确请求却不可用的工具拒绝 |
| 上下文 | selectContext、retry upstream、dependencyIssue | 不跳过旧上游验收 |
| 指令 | 项目规则、taskRequirementsPrompt | 形成 rolePrompt 与指纹输入 |
| 指纹 | SHA256(...) | 契约排除 name；limits 排除 firstTokenTimeoutMs 和 idleTimeoutMs（显式预算仍参与契约）；兼容缺省 timeout=120000、tokens=24000；包含 scope.identity、继承文本（超 `EXCERPT_CHARS` 长引用追加原文哈希）、provider.id、指令、排序依赖 ID |
| 幂等键 | parent/inputId/显式键或指纹；background/显式键或 runId；retry/prior.id；followup 或 revision/prior.id/runId | 不同任务来源使用不同键空间 |
| 登记 | registerTask(...); 返回 record, created, scope, inherited, prompt, prior, followup, verifiedWrites | 相同键不同指纹或 `objective`/`taskKey` 变化 → 409；命中旧记录不重新启动 |

## 2.4 launch

`created=false` 时直接返回已存在 finished 或 Promise.resolve(record)。否则创建 stop、总 timeout（unref）、TaskWatchdog；用 AbortSignal.any 组合任务/父轮/调用方；重建 ChildChat，将未回答消息重新入 pending；首次任务或续聊追加用户消息。调用 `runSubagentTask(...)` 得到 finished，再把运行对象放入 running。`finally` 清除总计时器、关闭 watchdog、删除运行项。parent.track(finished) 把完成承诺纳入父轮生命周期。

进程中断优先用 `unansweredMessages`，并接上 `pendingMessages`。正常结算时 `chat.pending` 已写入 `messages`，`launch` 根据 `result.dialogue.unanswered` 选出最后 N 条用户消息，用原 ID 从历史中移出，再按顺序投递。只对已进历史的补充执行最近三条、每条 1,000 字符的预览限制。

`send` 仅活跃且 chat.save 可用时接收补充，按本次尝试用户消息与 pending 计算最多20条；先 push 再 checkpoint，保存失败 pop 回滚。`sendMessage`/`cancel` 先比较 userId/sessionId。`close` 禁止新接入，abort 所有运行项并等待 allSettled；cancelSession 只取消指定归属。

## 2.5 queueAfter

排队项也进入 running 并预留 writePaths；upstream.map(finished.then(...dependencyIssue...)) → Promise.all。`abortable(ready, signal)` 与取消竞争。上游结果不合格或等待取消则直接结算 queued 记录，不开模型。通过后 `startQueuedTask` 以 executor 和 queued 状态条件领取，拼接 `withDependencyContext`，再 launch。队列 finally 仅当 Map 中 finished 仍是自己才删除，防止误删新运行项。排队时间不占子任务自身 launch timeout，但受父轮共享截止时间约束。

示例：A、B 无依赖并发；C dependsOn A/B。若 A 成功、B partial，则 C blocked，即使 B 有部分事实，也不能视为完整上游验收。

## 2.6 写锁（write-lock.ts）

`pathKey` 将反斜杠转斜杠，posix.normalize，去尾斜杠，非 Linux 小写。`ownerKey` 为 userId+NUL+sessionId。parentWrites 的 exact/tree 引用计数分别表示精确文件/目录级联占位。父写前 `trackParentWrite` 查询子任务并占位；返回幂等 release。子任务在整批 checkBatchWrites 时对照父占位、现有 running、同批其他写者。只有 DAG 传递闭包证明严格先后，才允许同批 A→B 接力写同一文件。待依赖期间也保留写目标。

注意：这是进程内、同会话级协调，不是操作系统文件锁；不同会话、外部进程和直接文件修改不一定被这把锁阻挡。实际写前哈希/审批后版本校验仍必要。

## 2.7 底层调度与取消

- `async` 函数同步执行至 await；LLM I/O 等待时其他任务能运行。
- Promise.all/allSettled/.then 不是 worker_threads；普通 JS 片段在同一 Node JS 执行线程交错。
- I/O 由 Node/libuv 与操作系统承载；具体网络、文件 API 的线程使用不能简单归结为每个 Agent 一个线程。
- 真正子进程边界位于外部 sandbox 的 child_process.spawn（Python/命令/Docker），不是 Orchestrator 创建的 Agent 线程。
- AbortSignal 为协作取消；Promise.race 不会自动杀掉输掉竞争的工作。底层工具仍需响应 signal，并由 waitForCleanup/finally 清理。
- DatabaseSync 及较长同步工作可能阻塞其他 JS 任务。并发上限、模型限流和公平性仍需实际压测。

## 2.8 分开登记、等待与交付

![异步调度](../diagrams/subagent/09-async-delegation.svg)

- `packages/agent-loop/src/run.ts` 通过 delegationService 与工具适配器取得同一服务。一次派发只对应一条工具回执。旧 all 路径继续收齐。async 由 startPlan 将每个句柄挂到父轮 TaskBoard，返回任务 ID 后模型可进行下一步。管理调用作为单独批次执行，父模型可以在慢任务未结束时等待指定结果、调整依赖、追加工作。
- TaskBoard.attach 在 finished 落定时覆盖阶段快照并推进游标。inspect 先读快照，条件不足才通过 until 注册回调。notify 只唤醒条件已满足或已无解的订阅。超时、取消和成功均清理监听器和 Timer。等待期间无轮询模型请求。any 看终态，first_success 和 quorum 用 dependencyIssue 检查完整验收，event 看序号，fact 和 artifact 可提前返回阶段数据。主模型可据此准备独立分工，硬依赖依旧等待上游完整验收。
- C 排队等 A 时，父轮可以增加 B、移除 A 或替换 C 的工作说明。replan 只接受排队中且未使用频道、阶段或备用策略的普通 async 分支。checkEdge 回溯查环。checkRemoval 检查同路径的活跃写入者仍保持祖先关系，包含经过中间节点的传递依赖。updateQueuedPlan 条件写库再更新内存，旧 revision 的 AbortController 撤销等待。微任务恢复时再次比较 revision，只有最新版本能领取。
- 提前总结时先补收已结算的结果或响应协作事件，最后一步前收齐普通异步任务。等待仍转发审批，摘要最多 16000 个 UTF-16 码元。未收齐时 ask_user 提示先处理分工，后台组不参与屏障。

## 2.9 请求资源与生命周期

ChildCapacity 为每个编排器持有一个请求队列。模型流开始迭代时一次性检查服务、用户、会话和连接四项容量（无连接标识时用 provider.id）。只比较当前可领取的请求，先按用户、会话最近获服务轮次，再按优先级和每等待四次分配增加一级的分值，同分保持插入顺序。脚本调用单独计数。工具等待、审批及通信不持有模型额度，脚本额度覆盖其内部审批。等待容量时暂停空闲看门狗，任务总时限和父轮时限继续走。取消会归还逻辑额度，忽略取消的外部驱动仍可能在运行。数据库 running 包含等待模型额度的尝试，不能用行数推算实际连接数。

普通委派共享父轮时限。background 由独立 ParentDelegation 持有总时限和信号，detached 仅复制必要运行字段，移除旧回调和轨迹。显式后台写入沿用独立审批与写锁。正常移交后由 Host 管理，用户取消或父轮异常关闭时收回未移交的组。同会话按 ID 订阅。重启见[恢复分章](./2026-12-24-subagent-async-delegation-and-recovery.md)。

### 调额与故障处理

服务端默认每个连接最多同时执行 6 个子模型请求。用户在模型服务高级选项填写的 `maxConcurrency` 可以覆盖默认值，同一用户在此连接使用的不同模型共享额度。构造器显式设置或 `resizeModelCapacity` 调整的 provider 上限仍是硬限制。服务、用户和会话的额度同时生效。调低不抢占在途请求，调高后立即尝试唤醒队列。

`ChildCapacity.feedback` 使用 AIMD（加性增、乘性减）调节准入。收到两次连续慢首片（各超过 30 秒）、429、503、504、请求超时或传输中断时，该连接额度向下折半，最低 1。连续四次首片不超过 30 秒且收到 done 并正常结束后加 1，最高恢复到有效上限。主动取消不触发降额。统计仅在编排器进程中有效，显式调整 provider 时清空。脚本额度独立。

备用策略只接受两个不同的独立只读来源。登记时将 fallbackKey 解析为实际 fallbackId。主来源未通过验收时，queueAfter 将唯一依赖改为备用 ID，再次等待完整验收。主动取消不触发替代，备用失败不循环。startWhen 分支可提前计算，结果必须经过[版本核对](./2026-12-24-subagent-async-delegation-and-recovery.md)。两种策略互斥。

---

## 第三部分：任务契约、预算、进度与验收（03）

> 2026-12-24（日本） · `feat/subagent-recovery` · `adfd6e1` 加本轮工作区修改。异步协作见[图 09](../diagrams/subagent/09-async-delegation.svg)。历史行号与外链保留原提交基线。

![契约与验收](../diagrams/subagent/03-contract.svg)

## 输入契约

`task-contract.ts` 的四个父工具和一个受限分支工具的 ToolSpec 是模型看见的调用格式；`parseTaskContract` 是运行时严校验。未知字段直接拒绝，不能用拼错路径字段退回更宽权限。task 为 1–4000 字符；name 原始最多120，规范化后24；purpose 200；幂等键120。列表大小与长度参见数据字典。`normalizeFactKey` 使用 NFKC/trim/lowercase，检查允许字符和重复。

`parseDelegationPlan` 在解析单项契约前剥离 taskKey、channel、dependsOn、dependsOnIds、priority、fallbackKey、startWhen。默认 all 支持单项和多项，单项也可直接走 research。async 允许跨批追加。频道需要有效 taskKey。阶段或备用消费方仅限无频道、唯一批内上游、无跨批依赖的 async 只读分工。阶段键必须由上游声明，禁止用临时产物再串接下一层临时消费。background 接收 implementation 或有写目标的 research 前必须显式声明 backgroundWrites 为 true。该开关不授予文件权限。消息调用占用原工具次数。

## 角色与预算

2026-12-26，日本，基于 `703728f` 工作区。工具说明要求 purpose，业务层只需给出 objective 和 assignments，每项提供 task。缺省 role 为 research。自动步骤和验收从任务文本前 440 字生成，完整要求保留在 task。省略事实清单的只读任务会分配一个 result 键，多事实应显式提供。写授权只能来自 writePaths。

| role | steps | toolCalls 默认/上限 | 工具范围 |
|---|---:|---:|---|
| research | 96 | 192/384 | web_search, web_fetch, 文件读取及授权写入, calculator, current_time |
| review | 96 | 192/384 | 文件只读、calculator |
| analysis | 96 | 192/384 | 文件只读、calculator |
| implementation | 96 | 192/384 | 文件只读、calculator、write_file/edit_file/write_document、run_python/run_command |

文件读取组：read_file/read_document/grep/glob/list_files。最终是否允许由 capabilityScope 决定。未配置目标和单项 Token 限额时，`unlimitedTokens` 为 true，TokenBudget 继续记录调用用量但不扣累计余额，tokens 用于预留。有限模式下 `TokenBudget.available` 为累计额度，`inputRoom` = available−128，reserve(input,maxOutput=2048,keep=0) 计算 output，低于128返回 null，扣除 input+output；settle(usage) 按实际输入输出修正余额。累计预算不等于单次上下文限制。预留量以 48000 为基线，implementation 可按双倍 window 且最高256000；普通角色默认 max(48000,window)。显式额度上限256000。

子任务总时限允许 10 至 30 分钟。implementation 默认 20 分钟，其他角色默认 10 分钟。父轮委派共享 30 分钟截止。父 Agent 默认基础步数为 128，设置页可选 1 至 512。记录规划和自动修复可能增加步骤。主循环按工具结果判定停滞，连续 3 轮无新信息触发提示，最多 2 次，12 轮后进入无工具收尾。重复失败的同参数调用两次后拦截，同一委派工具连续失败四次后从后续工具表移除。用户已保存的有效步数优先。

## 进度与取消

`emptyProgress()` 初始化计数。`TaskWatchdog` 记录 performance.now；有效进展只更新时间，timer 到期再计算剩余 idle 时间。pause 增加等待计数、清 timer；最后一个 resume 恢复 idle 时钟（已关闭/取消不再启动）。总 timeout 与 idle timeout 独立；审批和脚本暂停 idle 不暂停总时限。`stopLoop` 使用 TaskLoopStop 把 repeated-output/tool-loop 分类。`waitForCleanup` 在 abort 后给 work 1000ms 清理宽限，并与 deadline Promise 竞争，最后移除监听/计时器。

stopReason：重复输出/工具循环 → 有部分结果则 partial，否则 blocked；IdleTimeoutError/TimeoutError → timed-out；其他取消 → cancelled。业务进度或已写路径可继续保留在终态。

## 结果验收

`assessResult` 从结构化正文读取 checks/facts；逐验收项按 index 匹配，只有声明 met 且有有效证据 ID 才通过；事实模式仅允许当前 factKeys；同键多值冲突拒绝；value 长度、quote 长度、measurement 匹配及原文包含性验证；工具证据的 `factKey` 须属于本任务负责的 `factKeys`（同任务单次读取的受控工具证据可复用支撑多条本任务事实，域外或无标签工具证据及越界声明事实仍被严格拒绝）；必要时允许回用 carried。事实模式 summary 只包含通过的键值，验收项证据还要来自已核验事实。`unresolved` 记录冲突、缺失、越界或未完信息。

已验收是程序规则意义上的证据一致性，不保证来源真实性。`reviewCandidate` 可请求模型复核歧义，也不替代独立事实查证。`child-runner` 还会基于脚本回执、修改后是否重新验证、用户未答补充等条件将 completed 降为 partial。

关键类型、完整字段及可选性参见 [数据字典](./2026-12-02-subagent-v1-api-baseline.md)。

---

## 第四部分：单子 Agent 执行引擎（05）

> 2026-12-24（日本） · `feat/subagent-recovery` · `adfd6e1` 加本轮工作区修改。异步协作见[图 09](../diagrams/subagent/09-async-delegation.svg)。历史行号与外链保留原提交基线。

![执行循环](../diagrams/subagent/05-child.svg)

## 5.1 runSubagentTask 初始化

从 RunSubagentTaskInput 解构 record/ctx/scope/inherited/rolePrompt/signal/watchdog/lookups/chat/pendingApprovals/prior/followup/verifiedWrites。拷贝继承 evidence/excerpts；历史工具证据重新检查当前 scope.find/readPath/checkUrl，只复用仍可读取的事实及引文。新证据的 E 步编号从历史最大 step 偏移。初始化 TokenBudget、进度、重复检测、allowedTools、文件写入哈希映射、writtenPaths、verification、changes、lastCheckedChange、以及跨尝试继承的 `verificationPending`（保留未完成/失败/未复测的验证欠账，并随 `needsVerification()` 写入检查点）。`buildInitialMessages` 构建模型消息；`chat.save = checkpoint` 安装持久化入口（长消息/长文本产物仅存预览与已核验引文）。

`checkpoint` 保存 progress/evidence/messages/pending/unanswered/candidate/references/carried/writes。`advance` 仅在未取消时更新 watchdog 和时间，首次进展即时保存，随后至少约1秒节流并在模型/工具边界保存。检查点不是完整事务日志或文件回滚。

## 5.2 runSteps

每步检查 limits.steps、显式 Token 额度与上下文窗口；在适当条件下调用 compactChildHistory（最多3次成功压缩步骤），boundedContext 压缩请求副本，必要时开放 read_evidence。将 pending 用户补充纳入下一次模型请求，更新 chat，并记录模型 trace。`ctx.provider.stream(request)`（或观测包装 stream）作为 async iterator，逐片处理 text/reasoning/tool call/usage/end，防重复、截断和取消；未完整读取时尝试 stream.return()，在清理宽限内等待。

模型没有工具调用时，检查候选、验收和可修复问题；必要时触发补证或 reviewCandidate。模型产生工具调用时，检查重复 call ID，保留 assistant 工具消息，再执行工具。结构化结果解析失败、refusal、length 或预算不足均有降级路径。

## 5.3 runCall

每个调用先判断剩余额度；推进 toolCalls、检查点；read_evidence 为内部能力，须本步已开放。其余调用解析 factKey，构造 executeScopedTool 需要的回调（confirm、onLookup、checkpointFileWrite、fileCommitted、onOutput）。工具执行前后 trace、取消检查、结果状态及耗时；成功工具回执生成 Evidence 和 excerpts。read_document 可按结构化页片段截取；普通内容最多24000字符。结果 SHA256 结合签名、factKey、status、isError、changes、正文；重复时引用旧证据或提示重复错误。

同一步含任何 write_file/edit_file/write_document/run_python/run_command 时，所有调用按声明顺序逐个 await；纯读取用 Promise.allSettled(calls.map(runCall))。实时完成的工具回执先进入持久聊天，供中途恢复；模型消息最终按 calls 顺序整理，保持工具消息协议。waitForCleanup 与取消信号协同。连续六轮只出现重复结果或连续十二轮工具无成功结果后停止。

## 5.4 executeScopedTool

scope.find → parseToolArgs → factKey 校验 → checkedToolArgs（去掉任务专属 factKey，按 ToolMeta 决定严格校验和未知参数策略，见[工具运行时](./2026-12-25-tool-runtime-baseline.md)）→ readPath/writePath/checkUrl → 规范查询 signature → 父轮 lookups.claim（implementation 共享读取例外）→ signal 检查 → 写前文件哈希及审批 → tool.run(args, ctx)。写入回调必须比较审批时版本与实际 beforeHash；不符拒绝。脚本通过 isolatedCommand/isolatedPython 传入授权输入与可写/输出目标；emitArtifact 明确拒绝。工具返回结构化状态或 inferStatus，错误/取消转换为 TraceToolResult。

审批：confirm 暂停 idle watchdog，优先父轮 confirm 的真实 ApprovalNotice；无父回调时使用 commandApproval；都无时拒绝；finally 清理待审批并恢复 idle。总时限仍有效。

## 5.5 维护与结算

`compactChildHistory` 和 `reviewCandidate` 共享子任务预算与取消信号。正常补证成功返回且确实补到新事实时，`runSubagentTask` 将首份结果交给 `assessResult` 的 `carried` 参数，只填补省略项。第二份报告显式给出的内容必须重新核验。没有新增事实的无效回答不能靠继承清空缺口。中断与复核修订沿用原候选保护逻辑。

`needsVerification()` 同时供 `checkpoint` 和最终结算使用。未通过验证或最后一次成功验证后发生编辑，会阻止交付。当前轮命令必须有结构化的零退出码、未超时且工具无错误。验证缺口与其他阻塞原因可以同时保存。`settleTask` 成功后才返回最终记录。

## 5.6 线程和进程边界

同一 Node 进程内 async functions/async iterators/Promise reactions；LLM HTTP streaming 及异步 I/O 允许交错等待。CPU 密集同步代码仍阻塞 JS；脚本工具经外部 sandbox 启动子进程或容器才形成独立进程边界。没有为每个子 Agent new Worker。取消依赖下游遵守 signal；清理宽限结束并不证明任意外部工作已停止。

## 异步分支通信与阶段证据

launch 通过 ChildCapacity.bind 包装 provider，主推理、压缩与复核都走同一组配额。未声明阶段消费的 async 分支且未禁用通信时传入 TaskBoard.endpoint。runCall 在作用域工具前识别 agent_signal，计工具次数，等待期间暂停 idle，异常或取消走 finally。通信回执使用工具消息保存，不创建证据编号，也不混入用户未答消息。pending 在下一次请求副本提示最多三条未读信件，receive 才登记收取。对等方必须同频道、同材料与权限指纹、同上游，显式等待链不能成环，最长 30 秒。

fact 只交接通过 assessResult 的事实。文件提交从写入检查点取得 expectedHash。queueAfter 等待指定阶段输入，临时事实以 D1.1 进入独立证据表。文件通过当前读权限后核对哈希。消费者关闭协作出口，不能把未经验证的推导再发给其他分支。阶段候选不写入可恢复候选字段。

模型流释放后暂停空闲计时，validateStage 等待上游终态。核对验收、事实值和原文，或核对最后确认写入的哈希、路径和当前磁盘。版本相同直接结算。可信新版本到达时，剩余预算足够才丢弃旧模型与工具消息、保留补充信息、重建证据及模型输入，沿用进度和 TokenBudget 重算一次。新文件还须再次检查。外部改动、未通过验收或预算不足时清空旧事实并阻塞，取消沿用停止原因。普通后继只等最终结算，避免递归扩散错误。

---

## 第五部分：任务所有权、SQLite 与安全恢复（06）

> 2026-12-24（日本） · `feat/subagent-recovery` · `adfd6e1` 加本轮工作区修改。异步协作见[图 09](../diagrams/subagent/09-async-delegation.svg)。历史行号与外链保留原提交基线。

![状态与恢复](../diagrams/subagent/06-recovery.svg)

## 6.1 记录与运行项分离

`TaskOwner` = sessionId + userId；`TaskOrigin` = runId + inputId + parentCallId? + retryOf?。TaskRecord 是每次尝试的投影；RunningTask 包含 stop/finished/send 等进程内对象。`ownership-claim.ts` 使用模块级 worker UUID 识别当前 executor，`owned` SQL 条件结合 sessions.user_id 验证所有权。此实现注释明确假定单服务进程，不能直接当多进程租约/心跳。

### 持久化逻辑（依据 registerTask/read/checkpoint/settle 的实际 SQL）

| 数据位置 | 内容 |
|---|---|
| 标识列 | id/session_id/run_id/input_id/parent_call_id/retry_of |
| 幂等 | dedupe_key/fingerprint/executor |
| 状态 | role/status/chat_active/created_at/updated_at |
| contract JSON | TaskContract + dependencyIds + assignment |
| limits JSON | BudgetLimits |
| snapshot JSON | progress/evidence/messages/pending/unanswered/candidate/references/carried/写入检查点/verificationPending |
| result JSON | 终态 TaskResult |

`registerTask` INSERT SELECT sessions 的授权行，ON CONFLICT(session_id,dedupe_key) DO NOTHING；命中旧记录后比较 fingerprint、assignment.objective 与 assignment.key，冲突409。`startQueuedTask` 仅当前 executor+queued 领取；`checkpointTask` 仅当前 executor+running 写入；`settleTask` 仅当前 executor+queued/running 更新终态。比较状态防迟到事件覆盖结果。

## 6.2 状态机

- 初次登记：无上游 running；有待依赖 queued。
- queued → running：所有必要上游验收通过且 SQL 领取成功。
- queued → blocked / cancelled / timed-out 等：依赖或取消条件导致直接结算。
- running → completed / partial / blocked / failed / timed-out / cancelled：执行和验收决定。
- 旧 executor 的 queued/running → interrupted：settleInterrupted 在读取/登记时识别，保留原阶段与可核验候选。
- retry/followup/revision：新 UUID、新记录，用 retryOf 连接；不会将旧终态简单改回 running。

`chatActive` 为线程是否允许继续对话的状态，与任务业务终态独立。`latestTaskRetry`、`getTaskThreadState`、`listSubagentThreads` 等按尝试链投影；防止从旧祖先绕过暂停或活跃后代的限制。旧 chat_active NULL 有兼容推断。

## 6.3 写入一致性

写之前保存 TaskFileWrite(path,beforeHash,expectedHash)，与实际落盘、writtenPaths 区分。`verifyTaskWrites` 在事务外逐个读取磁盘指纹，对照期望/写前；matches-expected 表示当前字节与预期一致，matches-before 表示仍在写前状态（不证明没有发生过其他修改），changed/unreadable 阻止自动恢复。无写检查点的微调可能返回 not-started/unknown。`canSafelyRecoverWrites` 要求非空且所有项均为前两种。

`recoverable` 要求终态可重试，线程未暂停，且分叉时保留了原分工记录。只要可能写过文件，还须确认属于非微调任务且逐文件核验安全。单文件微调需人工打开核对。旧写入基线在恢复尝试中继承，以便二次中断继续检测外部修改。哈希核验与之后写入之间仍存在时间差，写操作自身也应版本校验。

## 6.4 父轮恢复流程

2026-12-25 合入主线时统一了 `27eebdb` 与 `5af2600` 的分叉规则。若原尝试仍有 `assignment`，续聊与恢复分别使用独立的去重键。若已分叉且没有分工元数据，预览和执行均拒绝自动恢复。异步核对文件返回后重新检查取消信号与父轮，登记事务中重新读取线程占用、暂停与分叉状态。

`runSubagentTool(recover_subagent_tasks)` 无 ID 时读取 listRecoverableDelegations，核验写入并递归 canRecoverTransitive（已在本父轮 `ctx.origin.inputId` 尝试过的分支不再报告 `canRecover=true`）。选择 ID 后 `recoverTasks` 检查 parent.assertOpen，构建 available Map，磁盘核验在数据库事务外；事务内递归 visit 原任务及必要上游，已验收或本轮仍活跃的尝试复用，同一父轮已尝试恢复但未通过验收的分支拒绝 409；其余检查 recoverable、prepare 新记录，parent.validate、checkBatchWrites；事务提交后 parent.assign，依赖顺序 launch/queueAfter。仅允许上一轮中断范围；无法恢复或证据不足的上游不能被直接跳过。单文件微调的 `getInterruptedWrite()` 与详情路由 `verifyRevision()` 同样统一使用 `RETRYABLE_TASK_STATUSES`。

## 6.5 安全边界

恢复 = 重建新尝试并复用仍获授权且可验收的证据，不是恢复 V8 调用栈、旧网络流或完整文件系统快照。进程外部修改、同会话外的并发和多进程部署需额外协调。源代码使用 worker UUID 不是 Node Worker 线程 ID。实际部署测试、崩溃注入、跨进程验证本次未执行。

## 异步分工恢复边界

assignment 与依赖写入原 contract JSON。updateQueuedPlan 只修改当前执行器名下仍在 queued 的行，标记 replanned 指纹，避免旧参数错误命中新任务。手动恢复不继承后台模式及频道。subagent_mail 独立保存消息、关联问题及收件时间。任务或会话删除触发级联清理。只回读历史，不重放旧游标、计时器或审批。

## Host 重启与移交

1. packages/runtime/src/bootstrap.ts 在接受请求前调用 restoreBackground。backgroundGroups 按会话和 workflowId 聚合前任执行器遗留且未过期的后台行。settleInterrupted 保留中断来源、证据和可核对结果。普通 async 不会在重启后自行运行。
2. backgroundContext 根据真实归属重读归档状态、多 Agent 开关、模型选择、工作区、项目规则和不可用工具。按当前授权和旧工具交集重新准入。已新建尝试、主动暂停、模型标识变化、指纹不一致或有写入与命令执行风险的工作不自动接管。
3. 依赖按深度优先访问。已验收来源直接复用，待恢复节点由 reclaimBackground 比较执行器、指纹、期限和中断状态。扣减已记录步数、工具数、输入输出 token，每个任务最多接管三次。组内领取和文件锁预检在同一 SQLite 事务，失败回滚。跨组独立处理。提交后创建新信号、Promise 和剩余时限计时器，按拓扑顺序重新排队或执行。
4. 生产 Host 释放时 close(true) 对停机前仍未主动取消的后台任务执行 releaseBackground。已取消、已完成和前台工作不进入重新领取。硬退出由下一进程识别旧 executor。仅适用于单 Host 独占数据库，未实现多副本租约。任务原 ID 和下游引用保留，重启不会恢复 JS 调用栈或重放已发生的外部操作。

---

## 第六部分：架构决策记录（S-011 / S-012）

## S-011 · 2026-12-24 异步委派的兼容边界

依据 `adfd6e1` 加本地实现。原有整批回执让独立分支拥有相同的交付点。若直接把多条异步结算写成原工具的多次返回，会破坏模型调用与回执配对。全量改成后台执行又会改变已有取消和文件权限语义。因此保留默认 all，另用 async 登记和 manage_agents 收取。S-012 扩展后台写入和进程恢复，S-011 最初的只读限制适用于早期版本。

选择按实际请求限流，避免等待消息时占住模型请求。代价是数据库中的 running 无法直接代表网络并发。同步 all 及普通异步依赖仍等待完整验收。

## S-012 · 2026-12-24 可修改依赖、版本化输入与后台恢复

- 排队时按当前图复核环和写入顺序，再条件写库并撤销旧等待。已领取任务的执行契约冻结，避免修改正在执行的输入。备用来源必须预先通过独立只读准入，失败最多切换一次。
- 可选择在单项事实或文件到达时开始只读计算。阻止其提前对外发布，终态再核对、最多重算一次。这会消耗原有预算，换取后继无需遍历失效子树。普通硬依赖不承担重算成本。
- 同进程使用事件监听和 Promise，信件及收件时间单独落库。恢复以原任务记录和组 ID 为依据，重新检查授权和预算。显式后台写经独立审批，已可能执行过的副作用不自动重放。保留人工核验路径，避免进程失联后盲目重复写入。
- 用户与会话轮转优先于局部优先级，同级排队按等待时长提升。按模型实际过载反馈收缩请求数。阈值是工程默认值，实际部署需观察队列时延。多 Host 协同、跨机租约和重放外部操作不在这套单进程设计内。

---

## 第七部分：异步派发与协作数据字典、函数增量与回归测试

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

## 2026-12-24 回归

`packages/subagent/test/async-delegation.test.mjs` 的前 10 项覆盖快结果触发主模型再次决策和工具配对、跨批追加与持久化加边和拒环、单模型额度下的事实与对等收发、排队取消和无解数量、后台移交与权限、提问与循环等待、真实临时文件阶段版本与独占、提前总结补收、等待中取消与禁用、跨用户与模型维度的排队绕行。`test/subagents.test.mjs` 的 4、7、40 项首批并发用例显式提供相应容量，保留原启动数量和结果断言。

新增 14 项覆盖排队替换与删边、回退与取消、运行期调额及优先级、限流恢复与防饥饿、版本失效且预算不足、提问与唯一答复及跨轮历史、间接同文件写锁、外部改文件、跨轮真实临时写入及审批、正常停机与变权拒绝、事实换版重算、父模型收尾被提问唤醒、旧执行器与不可重放状态、只等下游时被上游提问唤醒。异步专项共 24 项。另有生产入口独立测试，需先构建。

当时共 18 个子任务测试文件。全仓 311/311 通过，0 跳过。独立本地 Qwen3-0.6B 实验使用固定工具模板与合成材料，未纳入回归依赖。中文模式选择和约束输出两条路径通过，英文无约束选择曾重复 any。未验证任意任务的自动规划质量或生产负载。
