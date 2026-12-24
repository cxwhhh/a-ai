# 06 · 任务所有权、SQLite 与安全恢复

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
