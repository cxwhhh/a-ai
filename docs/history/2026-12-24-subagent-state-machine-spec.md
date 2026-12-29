---
title: 任务状态机 12 态转换表与等待协议（历史原稿）
domain: subagent
kind: history
status: superseded
truth_source: false
superseded_by: docs/_generated/subagent-transitions.md
packages: [packages/subagent]
updated: 2026-12-24
---

# 12 · 任务状态机与等待语义

> P0 设计与转换白名单。基线 `b7a2098`，2026-12-24（日本）。[核心架构](./2026-12-24-subagent-p0-workflow-and-planning.md) · [任务拆解与示例](./2026-12-24-subagent-p0-workflow-and-planning.md) · [对象契约](./2026-12-24-subagent-p0-workflow-and-planning.md)

2026-12-25 · `7b764b5` 加本地改动。全部 36 条转换规则进入 `task-machine.ts`，由测试逐项比对下表。运行时使用登记、领取、等待、验收、换版、取消、失败、阻塞与接管路径。暂停、定时退避、恢复阻塞与跳过等规则可单独推演，尚无通用外部命令入口。旧聊天暂停只控制后续对话。图 12 为目标，当前调用见[图 14](../diagrams/subagent/14-runtime.svg)。

**任务状态描述交付进展，尝试状态描述本次执行，等待原因说明由谁唤醒。** 用户问“为什么没动”时，应能回答“分析任务等接口 v2 正式验收，当前没占模型槽，最晚在工作流到期时结束”，并提供上游 ID、已耗时和可执行操作。

![目标任务状态转换](../diagrams/subagent/12-state.svg)

## 1. 四个独立对象

| 对象 | 身份与时长 | 允许取值 |
|---|---|---|
| Workflow | 一次目标，覆盖多批计划和授权范围内的多轮 | draft、active、pausing、paused、stopping、succeeded、partial、failed、cancelled |
| Task | 当前工作流内稳定的交付责任 | pending、ready、active、waiting、verifying、blocked、paused、stopping、succeeded、failed、cancelled、skipped |
| Attempt | 每次领取生成独立 ID，结束后不可回流 | leased、executing、waiting、verifying、stopping、succeeded、partial、failed、timed-out、cancelled、interrupted、superseded、paused |
| 子 Agent 实例 | 当前进程中执行一次尝试的运行对象 | allocating、executing、parked、closing、disposed |

父会话 Agent 继续使用当前 idle、running、closing、disposed。一个任务同一时刻最多一个有效尝试，第一次等待上游时尚无尝试。挂起后有安全检查点的逻辑任务可以继续，已结束尝试不能再次获取执行权。

### Task 的 12 个状态

| 状态 | 可观察含义 | 有效尝试 | 下一位责任方 |
|---|---|---|---|
| pending | 尚缺输入，依赖仍有机会满足 | 无 | 图求值器 |
| ready | 输入满足，等可用执行者、配额或写保护 | 无 | TaskScheduler |
| active | 已领取，正在初始化、推理或执行工具 | 1 | AgentRuntime |
| waiting | 有明确的自动唤醒条件 | 续步时 1，退避时无 | 条件订阅者 |
| verifying | 候选已生成，正在做最终验收 | 1 | ResultVerifier |
| blocked | 按当前计划不能安全推进，需要补证、授权或重规划 | 无 | 主 Agent 或用户 |
| paused | 已确认暂停，保留输入、进度与原截止时间 | 无 | 用户或已授权控制方 |
| stopping | 正在停止，保留停止意图，等待清理或核验 | 清理完成前 1 | AgentRuntime 或恢复器 |
| succeeded | 当前输出通过证据、版本及交付验收 | 无 | 终态 |
| failed | 不能继续，已记录最终失败原因 | 无 | 终态 |
| cancelled | 明确取消完成，保留已发生的副作用记录 | 无 | 终态 |
| skipped | 计划明确舍弃此分支，无可交付输出 | 无 | 终态 |

**pending、waiting、blocked 的区别**  缺上游产物用 pending，已开始后等待可匹配的事件或重试时间用 waiting，需要改变外部条件才有继续路径用 blocked。ready 等首个资源，在调度视图展示所缺资源，不额外建立尝试。运行阶段用 phase 细分 initializing、model、tool 和 verify。partial 属于尝试结果或最终工作流结论，单一交付的部分证据不能满足正式成功条件。

## 2. Task 转换表

首条登记命令创建 pending。下表是目标转换白名单。来源列空格分隔，可展开为多条规则。事件名表达已经核验的事实，原始请求须先经过守卫。表中未列出的组合一律拒绝，重复命令先查原回执。每次转换递增 taskVersion，事件不改变状态时也可记录等待原因或进度变更。

<!-- transitions:start -->
| 来源 | 事件 | 目标 | 守卫与同事务动作 |
|---|---|---|---|
| pending | inputs_ready | ready | 输入版本满足且仍在有效计划内，登记就绪时间 |
| ready | inputs_lost | pending | 领取前发生改图或上游撤回，移出就绪索引 |
| pending ready | impossible | blocked | 必要条件已无解且没有合格替代，记录缺口 |
| ready | claim | active | 工作流 active，授权和预算充足，资源预留有效，创建唯一尝试与执行代次 |
| active verifying | park | waiting | 持久化等待原因、签名、续步位置及期限，释放模型槽 |
| waiting | resume_step | active | 同一尝试收到对应事件，续步位置为执行，重新申请所需配额 |
| waiting | resume_check | verifying | 同一尝试收到最终输入或核验资源，续步位置为验收 |
| active | candidate | verifying | 冻结候选、证据及输入版本，释放模型槽 |
| verifying | accepted | succeeded | 当前输入、写后验证和全部必需验收均通过，完成尝试并发布正式输出 |
| verifying | repair | active | 可在原尝试中补证，扣除剩余步骤，不得重新分配预算 |
| active waiting verifying | retryable | waiting | 有活动尝试，原执行已安全清理，结算该尝试并登记持久退避时间 |
| waiting | retry_due | pending | 无活动尝试，原退避已到期，重新检查输入和权限 |
| active waiting verifying | invalidated | pending | 有活动尝试，换版后只读计算已停止且仍有重算预算，旧尝试记 superseded，丢弃临时推导，保留预算扣减 |
| active waiting verifying | needs_review | blocked | 已停止并保存检查点，需要补充材料、审批改变或人工核验 |
| active waiting verifying | exhausted | failed | 不可重试或预算不足，终结原尝试，记录原因 |
| blocked | resolved | pending | 指定阻塞已解决且有证据，重新求值，不直接成功 |
| pending ready blocked | pause_idle | paused | 无有效尝试，保存原阻塞与输入版本，移除调度资格 |
| waiting | pause_backoff | paused | 仅无尝试的退避等待，保留原退避截止时间 |
| paused | resume | pending | 显式恢复，仍在期限内，重查阻塞、退避、授权及输入 |
| pending | backoff_pending | waiting | 暂停前的退避尚未到期，无活动尝试 |
| pending ready blocked paused | cancel_idle | cancelled | 无有效尝试，删除本次等待，不删除证据、写入记录与隔离标志 |
| waiting | cancel_backoff | cancelled | 无有效尝试，撤销退避计时 |
| pending ready blocked paused | omit | skipped | 当前版本明确舍弃，必需交付已被替代或该分支可选 |
| pending ready blocked paused | deadline_idle | failed | 无尝试且绝对期限已到，保留 timeout 原因 |
| waiting | deadline_backoff | failed | 无活动尝试，退避期间绝对期限已到 |
| active waiting verifying | stop | stopping | 有活动尝试，记录 pause、cancel、timeout 或 replan 意图，禁止新外部动作 |
| stopping | paused_safe | paused | 暂停意图仍有效，保存可续检查点，关闭原尝试 |
| stopping | cancelled_safe | cancelled | 取消有效且已确认清理，关闭原尝试 |
| stopping | timed_out_safe | failed | 期限耗尽且清理完成，记录超时 |
| stopping | replaced_safe | skipped | 已停止且新版本批准舍弃原节点 |
| stopping | cleanup_uncertain | blocked | 外部结果不明，保留停止意图、隔离路径和人工核验要求，撤销执行代次 |
| blocked | reconciled_cancel | cancelled | 原意图为取消且已核对外部作用，禁止重新执行 |
| blocked | reconciled_pause | paused | 原意图为暂停且已核对完成，仍需显式恢复 |
| blocked | abandoned | failed | 无可接受修复方案或预算，保留外部风险隔离记录 |
| active waiting verifying | owner_lost_safe | pending | 有旧执行者，原尝试记 interrupted，后台允许安全接管且有预算 |
| active waiting verifying | owner_lost_risky | blocked | 有旧执行者，未交接、待核验或需用户明确恢复，先撤销旧代次 |
<!-- transitions:end -->

- **事件竞争**  事务序号决定已提交顺序。先受理取消则 stopping 拒收 accepted。先提交成功则取消返回已完成。停止中允许同一控制方将暂停升级为取消，不能降级，期限到达且未取消时升级为 timeout。升级只更新意图及版本。迟到的 paused_safe 必须复核当前意图。
- **清理不确定**  stopping 在重启后按持久意图核对。可以证明已清理时走相应 safe 事件，否则 cleanup_uncertain。保留停止意图的 blocked 禁止普通 resolved、resume、omit 和绕过核验的取消。原 replan 经核验清除停止意图、确认可替代后才允许 omit。原 timeout 核验完走 abandoned。即使任务因截止结束，未确认写路径仍受隔离，只有核验可以解除。
- **改图和换版**  运行中节点不得被原地改写。要替换责任就创建新 taskId 并迁移未领取的下游。临时只读结果失效时可用 invalidated 开始新尝试，沿用剩余预算。外部操作结果不明时必须先走核验。已成功节点保留旧输出和版本，新的计划通过新节点取代它。
- **等待守卫**  waiting 只有 retry_backoff 允许无活动尝试，此时仅允许 retry_due、pause_backoff、cancel_backoff、deadline_backoff。其他来自 waiting 的转换都必须核对当前尝试和 waitId。暂停后重新领取时旧审批无效，未确认写入必须先核验，恢复不能绕开原审批。
- **状态外更新**  ready 等待哪类资源、active 正在执行哪一步、等待重连和进度心跳不需要增加 Task 状态。影响调度条件的更新必须递增版本。纯观测日志只递增事件序号，不抢占执行权。

## 3. 等待协议

| 原因 | 状态及续步位置 | 唤醒条件 | 超时处理 |
|---|---|---|---|
| dependency | pending，无尝试 | 合格的正式输出齐备，或满足显式只读阶段条件 | 必要来源均无解则 blocked，到绝对期限仍未领取则 failed |
| capacity / write_lock | 首次 ready，续步 waiting | 所需额度或有序路径可同时取得 | 不消耗模型步，保留绝对截止时间 |
| approval | waiting，回 active | 匹配当前审批 ID 与会话，重新确认原操作和权限 | 拒绝或超时不得执行原操作，交还拒绝结果或进入 blocked |
| message / user_input | waiting，回 active | 同范围原问题答复、授权用户输入或对端终态 | 返回可识别超时或对端关闭事件，必要输入缺失则 blocked |
| final_input | waiting，回 verifying | 生产者终态和最终版本已可核对 | 上游失败走备用策略或 blocked，不能交付临时结果 |
| retry_backoff | waiting，无尝试 | 到 retryAt 且有余额，回 pending | 先达到绝对截止时间则 failed |

每个等待有唯一 waitId，绑定 taskVersion、attemptId（可空）、目标和截止时间。唤醒采用条件消费，每个 waitId 至多兑现一次。若先来的是消息，注册时查未读队列。若先登记等待，提交后通知。重启后补读持久事件，禁止复用旧内存审批和旧代次的等待令牌。主轮的 `wait(timeoutMs)` 只影响订阅，不能把子任务改成 timed-out。

**死锁检查**  静态 DAG 仅表示数据依赖。动态等待图还包含持锁者、必要答复者和父轮。增加必要等待前检查闭环，例如 A 持锁等 B 的答复，B 只能等 A 释放同一路径，立即拒绝该次等待并返回闭环。any 或 quorum 的多个来源不能全部当作必需边，先排除终态失败和环内无法自行推进的来源，剩余可独立唤醒数低于阈值才判无解。父轮接收可打断的提问时先解除其等待再安排答复。

## 4. Attempt 与 Workflow 的收敛

**一次执行**  claim 创建 leased，经实例初始化进入 executing，park 进入 waiting，按续步位置回 executing 或 verifying。候选进入 verifying，补证回 executing。任何运行阶段收到停止命令先进入 stopping。成功、失败、部分证据、暂停确认、取消、超时、进程中断、换版分别记录独立终态。旧尝试一旦关闭，不能再次消耗新预算。retryable 先关闭旧尝试，退避结束重新 claim 才创建下一次。模型步骤内的补证不增加尝试数。

**整个工作流**

1. draft 通过校验后进入 active，校验失败保留草案和拒绝原因。暂停从 active 到 pausing，冻结新领取，所有执行者到达安全点后进入 paused。显式恢复回 active。存在未解决的副作用时显示核验要求，不伪造暂停成功。
2. 取消或绝对到期进入 stopping，禁止新领取并向每项活动尝试传播停止。清理完成后用户取消记 cancelled，超时按已有可交付项归并。内部已暂停的工作流仍受原截止时间约束。
3. 默认所有必需交付且最终合成核验通过才是 succeeded。非必需分支须先完成、明确舍弃或转交独立后台工作流，不能泄漏孤儿执行器。只要必要项还有可行路径或待用户决策，保持 active 并展示原因。
4. 确定无进一步路径后，存在独立可交付结果且目标允许部分交付才记 partial，并列出缺口。其他情况为 failed。明确取消优先于部分交付。终态工作流再次发起需求时建立关联的新工作流。

## 5. 旧状态兼容

当前 `progress-blockers.ts` 定义九个状态，SQLite `subagent_tasks.status` 具有同样的 CHECK 约束。新状态不写进旧列。新读接口返回 taskState、phase、wait、attemptOutcome 和 workflowState。旧工具回执以原尝试 ID 查询历史，稳定 taskId 用于新管理入口。

| 旧读者需要的状态 | 新模型的兼容投影 |
|---|---|
| queued | pending、ready、无活动尝试的退避 |
| running | active、有活动尝试的 waiting、verifying、stopping。另附等待或停止说明 |
| completed | 仅正式 succeeded，必须附通过验收的输出 |
| blocked | blocked 或 paused，明确区分原因。暂停时禁止旧客户端直接重试 |
| cancelled | cancelled 或 skipped，显式标记跳过原因，不能按成功计数 |
| failed、timed-out、partial、interrupted | 查询历史尝试保留对应结果。逻辑任务若仍可继续则按当前状态投影。最终失败时依据原原因展示历史结果与未满足项 |

旧行只能证明 queued 或 running 时，展示历史粗粒度状态和“未记录细分阶段”。不得从缺失事件倒推当时是否在等待模型、审批或用户。兼容投影只读，调度与自动重试不读取该投影。
