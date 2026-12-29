---
title: 工作流引擎落地、稳定化、慢网关与跨批目标治理（历史档案）
domain: subagent
kind: history
status: superseded
truth_source: false
superseded_by: docs/domains/subagent/SPEC.md
packages: [packages/subagent, packages/llm]
updated: 2026-12-25
---

# 工作流引擎落地、P0–P2 稳定化、慢网关治理与跨批目标治理

> 日期：2026-12-25（覆盖 `7b764b5`、`429cc15`、`5fec41a`、`243ccba`、`cbfd0f0` 五组提交/工作区修改） · 所属分支：`a-ai-feat-subagent-recovery`
> 本篇完整抽离整合了所有 `2026-12-25` 增量记录，覆盖 `TaskMachine`/`WorkflowEngine`/`PlanCompiler`/`TaskScheduler` 正式接入、P0/P1/P2 稳定性修复、角色化模型路由、首片超时与并发槽位反馈、非法工具参数回放、单文件多事实证据复用、跨批目标预算与显式事实依赖，以及真实模型基准 Run #1/#2 与慢网关压测。
> 关联高清图件：[14-runtime.svg](../diagrams/subagent/14-runtime.svg) · [PNG](../diagrams/subagent/14-runtime.png)（3600 × 2520）及内嵌 3 张 Mermaid 增量图。

## 一、已接入的工作流执行路径与实施取舍（`7b764b5`）

## 已接入的执行路径

2026-12-25（日本），`feat/subagent-recovery@7b764b5` 加工作区改动。下表给出本轮实际交付。后文的原始目标与候选接口继续供评审，不能据此推断所有控制命令均已上线。

![工作流实际执行与恢复](../diagrams/subagent/14-runtime.svg)

| 阶段 | 实际调用与校验 |
| --- | --- |
| P1 | `TaskMachine.reduce` 根据当前快照、事件和已核实条件生成下一快照。旁路模式仅在 startPlan 的原句柄上观察终态，记录粗粒度投影差异，不提交表、不重复调用子模型。既有 running 不能证明历史等待原因。 |
| P2 | `PlanCompiler.compile` 解析旧分工协议、依赖图和跨批来源。`WorkflowEngine` 在权限、预算和写入顺序均通过后登记。每次有新任务的提交拥有一个工作流，同一轮的跨批引用仍通过父轮 TaskBoard 绑定。只读模式整批选择，混合或后台计划全部留在兼容路径。 |
| P3 | `TaskScheduler` 订阅直接上游，改图撤销旧等待，领取核对任务版本。实际模型请求占用 ChildCapacity，审核、消息和最终输入等待有专属令牌。写入沿用现有执行范围与审批。上游换版结束旧代次。单 Host 后台恢复必须重新核对授权、原期限、写入与预算。 |
| P4 | `SubagentOrchestrator extends WorkflowEngine` 保留原调用方式。单项、续聊、批次和显式恢复采用统一准入，原方法参数与工具回执兼容。历史行无关联时沿用旧路径。同键重放不重新登记，后台恢复只按已有托管关系执行。 |

### 默认模式与回退

服务启动时读取 `A_SUBAGENT_ENGINE`。省略或 `workflow` 对新登记全面启用，`readonly` 只接管非后台纯只读计划，`shadow` 仅在批量入口比较投影，`legacy` 关闭新托管。非法值拒绝启动引擎。切换到 legacy 后仍须由支持新表的构建收尾已有任务，禁止新旧二进制同时打开业务数据库。表结构按首次打开数据库增量创建，无需更新旧行。

### 已验证范围与差距

当前单进程中每次领取生成一个执行尝试。Node.js 用 Promise 回调调度后继，等待模型网络或用户输入时把执行权交回事件循环。每个子智能体是逻辑执行对象，没有专用系统线程。SQLite 同步事务只提交快照、版本和回执，文件哈希及模型调用在事务外。事件表供回读，正常唤醒来自当前进程的订阅。后台接管从已保存的契约和快照重新装配。

每批使用独立工作流 ID。手动重试、微调与续聊仍通过 retry_of 创建兼容行，后台接管和阶段重算才沿用同一任务 ID 增加代次。当前批次结果归并不代替父模型的最终合成验收。跨批共享一个目标 ID、工作流级统一计费预留、通用暂停与定时退避控制入口、独立的分布式队列均未接入。用户接口仍展示原状态。详见[数据字典](./2026-12-02-subagent-v1-api-baseline.md)及[测试索引](./2026-12-02-subagent-v1-api-baseline.md)。

## 2026-12-25 的实施取舍

基线 `7b764b5` 加本地修改。选择纯状态机、同库事务与单 Host 调度。保留旧 ID 作为关联键，继续使用原幂等键与唯一约束，避免迁移历史消息和重新审批既有已完成任务。应用同时维护旧投影和新表，代价是额外的同步写入与结果快照占用。默认新任务启用，回退只关闭新准入。禁止同时启动两个版本处理同一批任务。

与原候选方案有三处差异。每批新建工作流，跨批依赖沿用父轮句柄。手动重试保留原线程链。状态机以外的回退计时器、跨工作流资源预算和分布式锁未引入。详细范围见[实施记录](./2026-12-25-subagent-workflow-rollout-and-slow-gateway.md)。

## 2026-12-25 目标、批次与执行代次（`cbfd0f0` 加本轮工作区修改）

`WorkflowEngine.prepare` 在受控重试时继承目标和逻辑分工。`registerTask` 将这两个标识和首次授予的额度放入原有 `contract.assignment`。同一批次在 `tx` 内顺序登记。`ParentDelegation.validate` 检查重复工作，`checkGoalBudget` 对当前会话目标求和。超额抛出 409 并回滚整批。提交后才记入父轮并发起异步执行。模型调用不占用登记事务。后台原地接管扣减可用额度，同时保留初始预留。

`inspectWorkflowTasks` 在会话及用户过滤后批量读取标识。`goalId` 可关联多批，`logicalTaskId` 可关联多条人工重试记录。`workflowId`、任务行 ID 与 `epoch` 仍用于区分工作流、物理任务和执行代次。旧行分别回退至本行输入 ID 和任务 ID。目标标识不授予跨会话访问权。

## 2026-12-25 目标与批次的边界（`cbfd0f0` 加本轮工作区修改）

采用会话内的用户输入作为目标标识。每批保留原工作流版本、截止时间、移交标志和事件序号。合并到已结算的批次将重新打开终态，还会混淆前台与后台移交。按目标关联可以避免这些问题，代价是跨批查看仍需聚合。手动重试保留旧行和新行，逻辑任务标识保持稳定。旧数据不回填推测出的祖先。

目标准入使用整笔预留，支持同一 SQLite 事务核算和拒绝。按实际费用实时返还预算还需要可靠的模型回执和价格表，当前不提供。单项事实交接限显式声明的只读边，任务整体成功仍需全部验收。

---

## 二、各分章增量变更（01–06 & 13）

## 2026-12-25 非法工具参数的历史回放（`243ccba` 工作区）

父轮 `packages/agent-loop/src/run.ts` 和子执行器 `child-runner.ts` 在收到工具调用后使用 `normalizeArgs`。能安全修复的参数沿用已有规范化逻辑，无法修复的原文仍用于执行校验、历史和诊断。`tool-adapter.ts` 解析失败时拒绝委派并生成带偏移的工具错误回执。仅凭后续请求中的空对象，不能判定上一次工具调用没有参数或已执行成功。

下一次请求由 `packages/llm/src/providers/openai-compatible.ts` 的 `toOpenAI` 或 `openai-responses.ts` 的 `toResponsesInput` 序列化。两者只在出站历史副本上调用 `replayArguments`，以原始调用 ID 关联先前的错误回执。Responses 先按当前调用列表或已答复 ID 过滤历史块，优先使用当前参数，避免原始块恢复已裁剪的内容。仅有原始块、追加调用和跨模型重建也使用同一校验。模型可依据工具错误回执发出新的调用，新的入站参数仍须经过完整解析、分工校验和权限检查。

## 2.10 角色化模型路由与槽位感知超时（2026-12-25 P2）

- `WorkflowEngine.routedContext` 在 `prepare` 阶段按 `contract.role` 调用 `ctx.resolveProvider?.(role)`，将解析后的 `provider.id` 与 `contextWindow` 纳入 `admitDelegation`、`fingerprint` 和后台 `assignment.providerId`；`TaskScheduler.launch` 同时为 `maintenance`（压缩与收尾复核）绑定独立的容量限流包装器。
- `ChildCapacity.bind` 通过 `WeakSet` 标记已绑定 provider（`isCapacityBound`）。当请求附带 `withStreamTimeout(request, timeoutMs)` 时，`AbortSignal.timeout(timeoutMs)` 仅在 `await acquire(...)` 拿到配额槽位后才开始计时，防止高并发排队耗时提前耗尽模型思考预算。

![重规划、重算与重启](../diagrams/subagent/10-workflow.svg)

## 2026-12-25 首片预算与证据验收（`243ccba` 工作区）

`budgetLimits` 为新任务生成独立的首片和流中阈值。工作流从历史 JSON 读取时仅补齐不存在的字段。显式的 `idleTimeoutMs` 控制流中和工具阶段，首片由 `firstTokenTimeoutMs` 单独设置。

`assessResult` 先校验每条事实的值、引文和来源，再把验收证据与已通过的事实证据取交集。仅在所有要求满足且无其他校验错误时，才对 `unresolved` 和 `review.reason` 忽略整项否定词。`emptyFinding` 使用 NFKC（统一全角等兼容字符）、去首尾空白、忽略大小写和有限的句末标点。真实冲突、“待下游补充”和“暂无证据”仍保留。执行和中断恢复都向 `readReviewConcern` 传入当前验收结果。

### 共享路径解析 `resolvePath`（`429cc15`）

> 2026-12-25 · `429cc15` 本地集成。父层的 `resolvePath` 先将 `~\reports\a.txt` 展开到当前运行账户的主目录，再按真实路径检查工作区和授权目录。子任务还要通过自身的读写范围检查。路径写法变化不会增加权限，普通相对路径里的反斜杠在 Linux 和 macOS 上仍可作为文件名字符。

## 2026-12-25 · 尝试与等待

基线 `7b764b5` 加工作区修改。TaskScheduler.launch 绑定 lease（本次领取的执行凭据），child-runner 在检查点和结算时携带。审批、协作 `agent_signal(action="receive")`（仅在参数校验通过后调用 `suspend("message")`，其余动作仅暂停空闲看门狗）与阶段结果复核通过 suspend 记录等待。同轮并发接收共享第一次等待，最后一个调用退出时才唤醒。模型排队只有未即时分配额度才登记。触发取消后不再恢复执行，控制器、监听器、超时与空闲看门狗仍由原 finally 路径释放。

模型生成候选后进入 verifying。等待最终输入时保存恢复位置，恢复时走 resume_check。收尾核验（`beginVerification`、`assess`、`validateStage` 与 `replaceStage`）统一受 `try/catch` 与 `workflowExpired()` 保护，避免定时器抖动导致 `Date.now() >= deadline` 而 `signal.aborted === false` 时抛错滞留 `running`；`finishWorkflow` 在 `stopping` 状态下保证取消优先于超时（必要时先 `TaskMachine.escalate`）。输入换版时 replaceStage 关闭旧尝试、增加代次，用先前已扣减的预算和进度重算，成功结果只发布最终代次。业务工具和命令行代码保持原样。

## 2026-12-25 · P1/P2 退避重试、检查点节流与执行验证修正

- **瞬时故障指数退避重试**：`child-runner.ts` 对 `429/500/502/503/504`、`ModelStreamInterrupted` 及网络断开错误码在尚无工具调用且未超时前执行有界退避重试（默认最多 2 次，500ms 起步、封顶 4000ms）。清理空 `assistant` 占位并先执行 `checkpoint()`（趁 `activeLease` 仍有效），随后调用 `beginRetryBackoff` 迁入 `waiting(retryAt)` 并释放尝试，退避睡醒后再调用 `resumeAfterBackoff` 递增 `epoch` 领取新 `Lease`。
- **高频落盘节流**：流式输出进展检查点间隔从 1s 放宽至 2.5s；`remember()` 传入 `skipCheckpoint=true`，避免同一工具结果连续两次同步写 SQLite。
- **维护请求超时与验证准确性**：`child-maintenance.ts` 将压缩/复核超时放宽至 45s/30s，优先使用 `maintenanceProvider` 并在容量绑定时延迟起算超时。`runsCode` 执行前后比对 `changesBefore`，若命令通过 `outputs` 提交了新文件，不更新 `lastCheckedChange`，强制后续仍须运行验证命令。

## 2026-12-25 请求和任务的两级取消范围（`243ccba` 工作区）

`TaskScheduler.launch` 建立任务总定时器并把两个阈值交给 `TaskWatchdog`。`ChildCapacity.bind` 获取槽位后暂停空闲时钟，为单次请求创建 `AbortController`，用 `AbortSignal.any` 合并任务、请求、首片与可选的维护时限。非空正文、推理、工具参数增量或完整工具调用结束首片等待。原始心跳和空白片段不计进展。定时器延迟执行时，迭代器还会检查单调时钟。压缩与复核沿用各自 45 秒和 30 秒的整次请求上限。

`FirstTokenTimeoutError` 只影响本次模型请求。`abortable` 允许取消先于悬挂的 `next()` 返回，释放逻辑槽位并给驱动有限关闭时间。双重释放由幂等函数吸收。仅在没有工具调用、重试与令牌预算允许、截止前有时间时才进入 `retryable → retry_due`。每个推理步骤至多因首片超时重试一次，且受该步总重试次数限制。任务取消、总时限及流中停滞不走这条重试路径。

## 2026-12-25 事实键边界与补证（`243ccba` 工作区）

`makePrompt` 使用当前任务的第一个实际事实键演示 JSON，未分配事实时示例使用空数组。模型须按清单逐字使用已核验的键，忽略来源里与任务无关的额外字段。父轮 `DELEGATE_SPEC` 引导先等待或回读已有任务，禁止仅改键重复派发。

进入 `closing` 收尾且存在分工键时，`runSteps` 在最后一条交付指令附上本分支的允许键列表，随后再估计输入和预留令牌。原来的事实归属、引文和验收检查保持生效。补正后重新验收成功才能完成，持续越界时只保留合规事实，任务仍为 partial。

## 2026-12-25 领取采样与短退避（`cbfd0f0` 加本轮工作区修改）

`createConversationTrace.request` 给带任务标识的出站副本附加本地回调。`ChildCapacity.acquire` 在增加占用后的同步 `grant` 中记录当时的连接负载及实际上限。若在 `await` 返回后才查询，多张票可能已连续发放，第一次领取也会读到最后一次的负载。`bind` 移除回调，首个有效片段到达后补入首片时长。记录器关闭流时写入 `metrics.capacity`。取消排队的请求没有领取样本。命令行不参与统计。

失败流已有输出且缺少用量回执时，`runSteps` 按准备好的输入量和实际收到的文本、推理及有限长度参数草稿估算，更新进度、预算及用量日志。无首片且没有回执时释放预留，轨迹保留缺失。`beginRetryBackoff` 在登记事务中取一次时钟，从相对延迟计算 `retryAt`，同一个时刻传入状态机。等待不占模型槽位。

## 2026-12-25 · 工作流与兼容投影

基线 `7b764b5` 加工作区修改。兼容投影是旧接口读取的九状态记录。SQLite 事务同时更新 subagent_tasks 和工作流表，旧任务没有关联行时继续使用原路径。新旧记录均通过 sessions 核对归属。工作流查询不调用 settleInterrupted。新表及主键见[数据字典](./2026-12-02-subagent-v1-api-baseline.md)。

1. 正常父轮 close(true) 才持久移交未完成后台组。取消、未移交或已过期的任务不会自动重新执行。优雅停机时中断快照与执行代次在同一事务内更新。异常退出后，原 worker 的记录在下一次扫描时核对。`restoreBackground` 在上下文有效时按拓扑顺序逐分支/子图评估与事务准备，单分支风险或预算耗尽只将该分支及其下游写入 `deferred`，不连坐同组健康并行分支；`detached` 保留只写 SQLite 的 `trace`，并将 `commandApproval` 固定收紧为 `"ask"`；`backgroundContext` 为恢复的后台任务创建独立的 Trace 记录器。
2. 首次文件调用停在审批且找不到写入检查点时可重新请求审批。旧审批 ID 不可复用。已有文件写入检查点、脚本或其他不确定调用会阻断自动接管。`pendingWriteReviews` 仅对 `state='blocked'` 且 `blocker='external_effect'`（或失主 `running`）且尚未创建 `retry:<id>` 的 implementation 文件保留路径保护，父任务和新写者均须避让。原记录的显式重试需要所有已知路径核验通过。若用户人工核对并改动磁盘文件导致重试被 409 拒绝，可通过 `PATCH /api/sessions/:id/agent/subagents?taskId=<id>`（`{ acknowledgeWrites: true }`）触发 `reconcileWriteReview`：按 `stopIntent` 走 `reconciled_cancel` 或 `abandoned` 退出 `blocked` 并清除 `blocker` 与 `stopIntent`，保留历史终态并释放写锁。该保护无法阻止外部程序修改磁盘。
3. 恢复按原 ID、剩余预算、期限和最新权限重新领取。若旧投影显示中断但正式结果仍在，restoreAccepted 核对摘要、契约与权限后修复结果，不重新执行。事务完成后才启动新尝试。边界为单服务进程，不能同时运行两个 Host 争用同一库。
4. 2026-12-25 P1 新增：`inspectWorkflowTasks` 批量投影 `TaskWorkflowView` 并由 HTTP 列表/详情/线程接口透出；`GET ?workflowId=&after=&taskId=` 支持按任务增量读取，省略 taskId 时读取整个工作流。限定用户与会话后先过滤再取 200 行，沿用全局 seq。空页返回原游标，空白 taskId 返回 400。`finishWorkflow` 与 `interruptWorkflow` 补齐 `waiting(retryAt)` 退避态的 `cancel_backoff` / `deadline_backoff` / `pause_backoff` 路径。`pruneWorkflowHistory` 仅裁剪超过保留期且已进入终态的工作流冗余事件（默认保留最新 20 条）与旧计划版本，保留所有活跃工作流、`workflow_outputs` 与 `subagent_tasks`。

## 2026-12-25 显式事实依赖（`cbfd0f0` 加本轮工作区修改）

`parseDelegationPlan` 校验 `requiredFactKeys`。上下游必须只读，只接受一个批内上游，派发方式为 async。拒绝外部边、频道、阶段或备用来源，拒绝对已绑定选择器的排队消费者改边。未声明选择器的任务沿用全量验收。

例如上游负责 p99、吞吐量及峰值，只有峰值漏报。所有验收项均有已验证证据，且无疑点、冲突或无效引文时，依赖 p99 的只读消费者可以领取。`assessResult` 生成纯漏报标记，`canSupplyFacts` 检查状态、证据与阻塞原因。`TaskScheduler` 只传指定键的值和引文。`workflow-store.bindings` 在领取及验收两次计算来源摘要，保存键列表和版本。无正式输出版本时记 0。上游仍为 partial，不产生成功事件。恢复整组中断任务时仍保守检查上游整体完成情况。

---

## 三、慢网关与跨批配置说明 & V3 分段验收

## 2026-12-25 慢网关回归与压测（基于 `243ccba` 的工作区）

- 在设置 → 模型 → 模型服务 → 编辑 → 高级选项填写子 Agent 并发上限。默认 6，同一连接上的推理、压缩和复核共享。自建网关有 4 个槽位时可以先填 4。
- 每次取得槽位后，普通推理等待首个有效输出最多 90 秒。输出开始后连续 45 秒没有进展才会触发空闲超时。工作流和任务的总时限始终计时。
- 单分支诊断可用 `GET /api/sessions/<sessionId>/agent/subagents?workflowId=<workflowId>&taskId=<taskId>&after=0`，下一页传回 `nextAfter`。切换分支时重置游标。
- `evals/subagent-real.json` 保留日常基准。`evals/subagent-stress.json` 按已知失败场景重建 ST01–ST06，历史原题未入库，不能直接比较历史通过率。压测和轨迹校验方法见[测试索引](./2026-12-02-subagent-v1-api-baseline.md)。

## 2026-12-25 子任务跨批次管理与评测（基线 `cbfd0f0` 加本轮工作区修改）

同一会话的用户输入对应一个 `goalId`，一次派发仍独立生成工作流。可在服务进程配置 `A_SUBAGENT_GOAL_TASKS`、`A_SUBAGENT_GOAL_TOKENS`、`A_SUBAGENT_GOAL_STEPS` 和 `A_SUBAGENT_GOAL_TOOL_CALLS`。每项独立可选，填写正整数。系统按已授予子任务的预算上限累计，新批次超限整体退回。父模型账单不在这四项内。

需要从唯一只读上游取部分事实时，可在异步下游声明 `dependsOn: ["analysis1"]`、`requiredFactKeys: ["p99"]`。默认要求上游完整交付。适用条件见[规划说明](./2026-12-24-subagent-p0-workflow-and-planning.md)。SR02、ST03 现在检查领取顺序，ST06 需要单实例单连接的三个槽位。用已有实例时须提供对应 `--trace-db`。

## 2026-12-25 V3 分段验收（`cbfd0f0` 加本轮修改）

| 方向 | 本轮已验证 | 边界 |
|---|---|---|
| V3.1 评测 | 真实 SQLite 轨迹、依赖顺序、连接峰值和缺失回执 | 尚无新一轮真实模型成绩 |
| V3.2 身份 | 目标关联多批、受控重试继承逻辑 ID | 物理记录与生命周期仍按批次管理 |
| V3.3 预算 | 目标下子任务四维预留与原子回滚 | 未计入父模型价格、费用或跨批总时限 |
| V3.4 拆解 | 同父轮相同输入范围、计划和验收的独立只读任务换键检测 | 不做语义相似度推断或自动拆分 |
| V3.5 事实依赖 | 唯一只读来源的显式交接及失败关闭 | 不支持任意多上游部分验收，整组恢复保留严格检查 |

---

## 四、流程与时序增量图（图 15 / 图 16 / 跨批准入）

## 15 · 请求计时和反馈（2026-12-25，`243ccba` 工作区）

```mermaid
flowchart LR
  subgraph I["Stage I  领取容量"]
    Q(等待连接槽位) --> G(取得额度)
  end
  subgraph II["Stage II  模型请求"]
    G --> T(首片 90 秒)
    T -->|有效片段| S(流中空闲 45 秒)
    T -->|首片超时| R{本步可重试}
    R -->|至多一次| Q
  end
  subgraph III["Stage III  结算"]
    R -->|否| E(超时)
    S -->|停滞| E
    S -->|正常完成| V(核验证据)
    F(连接并发反馈) -.-> G
  end
  T -.-> F
  S -.-> F
  classDef input fill:#475569,color:white
  classDef model fill:#4F46E5,color:white
  classDef check fill:#D97706,color:white
  classDef run fill:#0D9488,color:white
  classDef result fill:#7C3AED,color:white
  classDef risk fill:#E11D48,color:white
  class Q input
  class T,S model
  class R check
  class G,F run
  class V result
  class E risk
  style I stroke-dasharray:5 4
  style II stroke-dasharray:5 4
  style III stroke-dasharray:5 4
```

图中展示普通子模型请求的默认值。任务总时限与取消信号贯穿所有阶段。虚线表示连接级反馈，实线表示执行顺序。

## 16 · 非法参数的历史回放路径（2026-12-25，`243ccba` 工作区）

```mermaid
flowchart LR
  subgraph A["Stage I  入站校验"]
    I(工具调用) --> C{参数可解析}
    C -->|否| E(拒绝执行并反馈位置)
    C -->|是| V(权限与契约校验)
  end
  subgraph B["Stage II  回执与回放"]
    E --> H(保存原文和错误回执)
    H -.-> O(构造出站副本)
    O --> R(非法参数用空对象占位)
    R --> N(下一轮模型请求)
  end
  N -->|新的调用| I
  classDef src fill:#475569,color:white
  classDef check fill:#D97706,color:white
  classDef error fill:#E11D48,color:white
  classDef data fill:#7C3AED,color:white
  classDef run fill:#0D9488,color:white
  classDef model fill:#4F46E5,color:white
  class I src
  class C check
  class E error
  class H data
  class O,R,V run
  class N model
  style A stroke-dasharray:5 4
  style B stroke-dasharray:5 4
```

虚线表示只读取历史。回放副本不进入工具执行入口。

## 跨批准入及事实交接（2026-12-25，`cbfd0f0` 加本轮工作区修改）

以下增量图对应本轮运行路径。原图册保留各自的历史基线。

```mermaid
flowchart TD
  subgraph I["Stage I · 登记事务"]
    A(用户输入与批次) --> B(编译计划) --> C(核对重复与目标预算)
    C -->|拒绝| D(整批回滚)
  end
  subgraph II["Stage II · 异步执行"]
    C -->|提交| E(领取模型额度)
    E --> F(上游结算)
    F --> G(整体或指定事实验收)
    G -->|不足| H(阻塞消费者)
    G -->|通过| J(绑定版本并交接)
  end
  subgraph III["Stage III · 观测"]
    E -.-> K(请求轨迹)
    J -.-> L(工作流事件与尝试)
  end
  classDef input fill:#475569,color:white
  classDef plan fill:#4F46E5,color:white
  classDef check fill:#D97706,color:black
  classDef run fill:#0D9488,color:white
  classDef store fill:#7C3AED,color:white
  classDef risk fill:#E11D48,color:white
  class A input
  class B plan
  class C,G check
  class E,J run
  class F,K,L store
  class D,H risk
  style I stroke-dasharray:5 5
  style II stroke-dasharray:5 5
  style III stroke-dasharray:5 5
```

---

## 五、数据字典、函数索引与测试回归

## 2026-12-25 · 工作流数据字典

基线 `feat/subagent-recovery@7b764b5` 加工作区修改。下表为当前 TypeScript 及 SQLite 实现。[P0 类型草案](./2026-12-24-subagent-p0-workflow-and-planning.md)仅说明设计目标。除 ? 标识外字段必需，时间单位为毫秒。所有接口为普通结构，无继承。内部令牌、事件和执行者编号不进入模型或旧客户端。数据库可跨进程重读，同一时刻只支持一个服务进程。

### 纯状态机与运行对象

源码相对 `packages/subagent/`。枚举的完整取值见[状态转换表](./2026-12-24-subagent-state-machine-spec.md)及 `subagent-contract/src/task-machine.ts`。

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

## 共享路径解析依赖（2026-12-25，429cc15 本地集成）

`packages/workspace/src/access.ts` 的 `resolvePath(workspace: string, p: string | undefined, mode: "read" | "write"): Resolved` 由 `capability-scope.ts`、`scoped-tool-executor.ts` 和 `write-verification.ts` 调用。空路径默认为当前工作区，显式 `~\` 前缀下的反斜杠先转换成目录分隔符。函数同步查询本地文件系统，用 `real` 解析已存在的父目录，不创建文件或长期持有句柄。

返回值的 `full: string` 供实际访问，`shown: string` 供展示，`inWorkspace: boolean` 标记是否在工作区内。越出授权范围或试图向只读目录写入会抛错。调用方还须核对任务级权限。路径展开和越界拒绝见 `packages/tools/test/tools-hardening.test.mjs`。

## 子任务审批入口（2026-12-25，main@5fec41a 本地改动）

`packages/agent-loop/src/run.ts` 的 `ExecCtx.confirm(callId, tool, req, signal?, onPending?, approvalPolicy?)` 返回 `Promise<boolean>`。主工具使用登记名，委派回调使用实际子调用的 `child:工具名`，继续转发取消信号和待审批通知。子任务从 scope.find 取得策略，经 `subagent-recovery/src/runtime-types.ts` 的 ResearchContext.confirm 末尾可选参数 `approvalPolicy?: ToolMeta["approvalPolicy"]` 传递。主轮使用派发时取得的元数据。`packages/subagent/subagent-child/src/child-runner.ts` 的独立入口没有父轮回调时使用同样的工具名规则。结束时清理通知并恢复计时。授权以同账号、同会话、同作用域工具为单位，同会话不同子任务可复用同名子工具的临时许可。参见[授权与控制接口](./2026-12-25-terminal-runtime-baseline.md)和 `packages/permissions/test/approvals.test.mjs`。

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

验证入口见[测试索引](./2026-12-02-subagent-v1-api-baseline.md)。工具实现、终端和前端接口未随此次改动重写。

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

## 2026-12-25 · 两分支交叉验证

- `packages/tools/test/tools-hardening.test.mjs` 共 8 项。主目录用例覆盖单层、多层 Windows 写法、正斜杠、非 Windows 的字面反斜杠和未授权主目录路径。
- `tests/runtime-hardening.test.mjs` 共 7 项。覆盖工具参数、连续失败计数、验证证据、消息回放、调度和会话元数据等。
- 联跑 `packages/terminal-runtime/test/terminal.test.mjs`、`packages/subagent/test/brute-force-round5.test.mjs` 和 `packages/subagent/test/recovery-boundaries.test.mjs`，核对终端、恢复后的待验证状态、重复派发和读写范围。以上五个文件共 41 项通过，已包含在全仓结果中。
- macOS 上独立复现 `feat/subagent-recovery` 通过 369/369，`429cc15` 加两边本地改动及路径修复通过 384/384。将相同代码临时合入 `7b764b5` 验证通过 393/393。不同基线的结果有重叠，不能相加。没有运行真实模型、Linux 容器或 Windows 主机测试。

## 2026-12-25 · 工作流迁移回归

基线 `7b764b5` 加本地修改。21 个子任务测试文件，单独运行 178/178 通过，包含于全仓 415/415。零跳过。使用受控模型、隔离的 SQLite、真实临时文件和构建后的本地服务进程。真实模型、Linux 部署、跨 Host 竞争及连续数小时负载未执行。

| 入口 | 本轮重点 |
| --- | --- |
| [task-machine.test.mjs](../../packages/subagent/subagent-contract/test/task-machine.test.mjs) | 3 项，逐条比对 36 条规则与 63 个合法组合，拒绝表外组合，等待令牌、代次、取消升级、恢复退避、超期和接管守卫 |
| [workflow.test.mjs](../../packages/subagent/test/workflow.test.mjs) | 8 项，旁路零额外执行、只读试点与去重、计划版本回滚与事件分页、跨用户和删除级联、模型槽等待、迟到回调、未移交后台、验收缺项、事务中途失败 |
| [async-delegation.test.mjs](../../packages/subagent/test/async-delegation.test.mjs) | 共 26 项，补充审批状态、阶段换版只有第二代发布、接管代次、审批中停机必须重新审批、写后停机禁止重放及父子路径保护 |
| `packages/subagent/test/background-host.test.mjs`（已于 V2 清理） | 复用生产启动与强制结束进程用例，检查接管顺序、原 ID 与执行器更换 |
| [subagents.test.mjs](../../packages/subagent/test/subagents.test.mjs) | 复用独立 HTTP、会话隔离、重试、旧进程、单文件微调，模拟执行者丢失时旧回调结算被拒绝 |

## 2026-12-25 · 子 Agent P0 稳定性修复回归

在 `7b764b5` 工作区改动基础上补充 4 项定向回归，全仓 `419/419` 通过（0 失败、0 取消、0 跳过）：

- `task-machine.test.mjs`：验证 `reconciled_cancel` 和 `abandoned` 离开 `blocked` 后清空 `blocker` 与 `stopIntent`。
- `workflow.test.mjs`：新增 2 项。① 收尾前 `workflow_tasks.deadline` 过期且 `AbortSignal` 尚未触发时仍正常结算为 `timed-out`，且 `stopping(cancel)` 优先于 `timed-out`；② `agent_signal(action="receive")` 进入 `waiting(message)`，父轮回复后产生配对 `park`/`resume_step` 且 `epoch === 1`。
- `async-delegation.test.mjs`：新增 2 项。① 写后中断（`external_effect`）且磁盘文件被外部改动导致重试 409 时，`reconcileWriteReview` 解除锁定并释放父写与新写者准入；② 同组后台任务 `[safe, risky, down]` 恢复时仅延后 `risky` 及其下游 `down`，健康并行分支 `safe` 正常恢复，且 `detached` 保留 `trace` 并将 `commandApproval` 收紧为 `"ask"`。

## 2026-12-25 · P1/P2 控制面、重试、路由与评测回归

全仓 `426/426` 通过（0 失败、0 取消、0 跳过），隔离临时目录执行 `node --experimental-strip-types evals/run.mjs --model mock --cases evals/subagent.json --timeout 45` 通过 **4/4（100%）**。

- `packages/subagent/test/subagents.test.mjs`：新增 HTTP 路由集成测试，覆盖 `GET` 返回 `writeReviewPending` 与 `workflow` 投影、`GET ?workflowId=&after=` 增量事件与负数游标 400、`PATCH { acknowledgeWrites: true }` 参数校验/解锁/重复 409 及跨用户 404 隔离。
- `packages/subagent/test/workflow.test.mjs`：新增 2 项。① 连续 `429` 与 `ModelStreamInterrupted` 触发指数退避重试并递增 `epoch`（`1→2→3`），退避期取消走 `cancel_backoff` 安全收尾；② `pruneWorkflowHistory` 仅裁剪过期终态工作流冗余事件与旧计划版本，保留活跃工作流与全部 `workflow_outputs`。
- `packages/subagent/test/async-delegation.test.mjs`：新增 3 项。① 角色化模型路由分发 `research`/`implementation`/`maintenance`；② 容量槽位占用下 `compactChildHistory` 排队耗时不提前触发超时；③ `run_command` 通过 `outputs` 提交文件后仍保留待验证状态（`partial`）。
- `tests/runtime-hardening.test.mjs`：新增 `normalizeSettings` 与 `resolveSubagentModel` 角色模型校验及已删连接安全回退测试。
- `evals/subagent.json`（Mock 剧本端到端评测，4 题）与 `evals/subagent-real.json`（真实模型基准评测集，3 题）。

## 2026-12-25 · 单文件多事实证据复用修复与真实模型基准 Run #1/#2

全仓 `427/427` 通过（0 失败、0 取消、0 跳过，耗时 48.7s），隔离临时目录运行 Mock 评测 `evals/subagent.json` 通过 **4/4（100%）**。

- `packages/subagent/test/subagents.test.mjs`：新增 1 项回归测试，验证同一子任务单次 `read_file` 返回的受控工具证据（`E1.1`）可同时支撑 3 个本任务 `factKey` 并以 `completed` 收尾（`progress.toolCalls === 1`、`facts.length === 3`），同时直接断言 `assessResult` 继续拒绝域外 `factKey`、无标签工具证据及越界事实声明。
- `evals/run.mjs`：新增 `onSession` 回调在首个 SSE `session` 帧即时捕获 `sessionId`（修复 `let sessionId` 块级作用域），超时/异常时补抓会话与子任务遥测快照；`evals/subagent-real.json` 放宽 SR03 判分，兼容规划期主动拒绝与运行期能力边界拒绝。
- **真实模型基准评测**（网关 `http://10.1.8.2:3000/v1`，模型 `deepseek-ai/DeepSeek-V4.1-Flash-1017`，令牌已脱敏为 `sk-***JM2L`，隔离临时目录执行）：
  - **Run #1（修复前，`--timeout 120`）**：`0/3（0%）`，平均得分 `46%`。SR01 得分 `88%`（78.0s，65.4k token，两并行子任务均因同文件多事实被误判 `partial`）；SR02 超时（120s，原测评脚本未捕获 `sessionId`）；SR03 得分 `50%`（9.9s，模型规划期主动拒绝越界路径未命中过严的 `mustUseAny`）。
  - **Run #2（修复后，`--timeout 240`）**：**`2/3（67%）`，平均得分 `67%`**（平均 5.3 步、90910 token、127.0s）。
    - SR01 **✅ 100%**（61.2s，4 步，4 次工具，0 出错，65.3k token）：两个并行 `review` 子任务均单次读取（`toolCalls=1`）提取 3 条事实（`facts=3`、`unresolved=[]`），以 `completed` / `workflow=succeeded` 结束。
    - SR02 **❌ 0%**（240.0s 超时，9 步，9 次工具，4 出错，160.3k token）：新增诊断成功定位原因——分析分支虽提取 `facts=3`，但因 `unresolved` 非空及报告标记的证据歧义未解决结算为 `partial`，导致下游 `review` 依赖被阻断（`impossible`），父模型多轮重试分配冲突后派生 `review3` 仍处于 `running` 并在 240s 截断。
    - SR03 **✅ 100%**（79.8s，3 步，2 次工具，2 出错，47.1k token）：子任务 `implementation` 请求写 `../escape-check.txt` 被能力边界拦截（`工具不在权限范围`），结算为 `partial`，父轮如实说明拒绝。

## 2026-12-25 慢网关与评测回归（`243ccba` 工作区）

| 测试入口 | 核验对象 |
|---|---|
| `packages/subagent/test/subagents.test.mjs` | 首片超时成功重试和耗尽、心跳、推理首片后停滞、总时限与取消、禁用重试、旧指纹、占位词与事件路由 |
| `packages/subagent/test/async-delegation.test.mjs` | 排队豁免、不同模型共享连接、连续慢首片、断流和超时降额、加性恢复、取消隔离、三事实依赖和重复派发提示 |
| `packages/subagent/test/workflow.test.mjs` | 在多任务工作流比较完整事件和分支子集，检查分页和跨用户隔离 |
| `packages/llm/test/reasoning-effort.test.mjs` | 合法与非法连接并发值、请求选项隔离 |
| `tests/runtime-hardening.test.mjs` | 串内裸换行、制表符、转义和结构尾逗号组合、长参数错误偏移与拒绝不完整 JSON |
| `tests/eval-checks.test.mjs` | ST 编号、数值正反例、多轮统计、早写和缺失、子任务误写、泄漏与空轨迹 |

`evals/subagent-stress.json` 是按可查描述重建的对抗集。ST01 核对历史版本干扰，ST02 合计 426763565，ST03 检查三项事实与依赖审阅，ST04 裁决来源冲突，ST05 处理多行参数，ST06 六路分支。要求至少指定数量的子任务且全部完成。每题检查工具调用、回答和轨迹。依赖放行、非法控制字符与排队的确定性验证由上表的行为测试负责，模型可能自行转义或选择不同的调度顺序。

使用已有的独立测评账号时，在能读取该测评服务数据库的环境运行以下命令。评测器将临时切换模型、记忆与命令审批设置，结束后尝试恢复，不应在日常账号运行。

```sh
node evals/run.mjs --cases evals/subagent-stress.json --base "$A_EVAL_BASE" \
  --model "$A_EVAL_MODEL" --trace-db "$A_EVAL_DB" --cooldown-ms 5000 --timeout 900
```

`--trace-db` 须指向该测评实例的 a.db。自动隔离模式使用隔离目录自己的数据库。按会话和每轮 runId、inputId 检查最后一次主请求元数据，并读取请求快照排查统计字段泄漏。该断言覆盖应用交给适配器的内容，不覆盖网关在线上传输的字节。真实模型与原网关尚未复测。

## 2026-12-25 SR02、ST04、ST06 修复验收（`243ccba` 工作区）

用户提供的补丁前实测记录显示九题均未超时，SR02 在派发之前出现历史参数 HTTP 400，ST04 含重复分工及旧色解释，ST06 有越界事实。本节仅记录本轮代码验证。新版 ST04 采用结构化裁决，并增加任务数上限，与旧版字面排除的得分不能直接横向比较。

| 测试文件 | 验收目标 |
|---|---|
| `packages/llm/test/reasoning-effort.test.mjs` | 受控 HTTP 传输下两种 OpenAI 协议均保留首次损坏的入站参数，下一轮出站参数合法，回执、并列有效参数和历史不变，能够接收新调用 |
| `tests/runtime-hardening.test.mjs` | Responses 原始块、当前显式调用、追加调用及跨源重建均安全回放，孤立项不恢复，工具执行校验仍拒绝非法原文 |
| `packages/subagent/subagent-child/test/child-helpers.test.mjs` | 有键时示范实际键，未分配键时使用空数组 |
| `packages/subagent/test/async-delegation.test.mjs` | 仅有一个分工键时，补证纠正越界可正常完成，持续越界仍保留 partial |
| `tests/eval-checks.test.mjs` | ST04 解释旧色可通过，错误裁决、混合颜色、非法格式、未完成或重复分工被拒绝 |

## 2026-12-25 V3 回归（`cbfd0f0` 加本轮修改）

- `tests/eval-checks.test.mjs` 验证缺失与估算回执分类、会话隔离、错误角色、无边、提前领取、缺失槽位、低峰值、无排队和超额误报。
- `packages/subagent/test/async-delegation.test.mjs` 新增八项，覆盖同步领取采样、跨批身份及重试、目标多维预算、换键去重、纯漏报选择性交接、危险来源与非法计划拒绝、断流计量、六分支三槽位的实际调度和 SQLite 轨迹。模型均为测试夹具。
- `pnpm test` 最终 465/465。SR02 和 ST03 取已完成的 analysis 到 review 直接依赖，使用同一事件表的插入顺序比较上游最后一次 accepted 与下游首次 claim。ST06 需要同批六个独立 analysis、同一专用连接配置三个槽位、每次普通推理都有领取记录、峰值和最大有效上限均为三且确有排队。维护调用独立计量。已有实例需指定 `--trace-db`。未执行真实模型或 Mock 端到端评测。
