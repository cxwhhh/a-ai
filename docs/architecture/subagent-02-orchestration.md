# 02 · 任务编排、并发与双向写锁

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

普通委派共享父轮时限。background 由独立 ParentDelegation 持有总时限和信号，detached 仅复制必要运行字段，移除旧回调和轨迹。显式后台写入沿用独立审批与写锁。正常移交后由 Host 管理，用户取消或父轮异常关闭时收回未移交的组。同会话按 ID 订阅。重启见[恢复分章](subagent-06-recovery.md)。

### 调额与故障处理

服务端默认每个连接最多同时执行 6 个子模型请求。用户在模型服务高级选项填写的 `maxConcurrency` 可以覆盖默认值，同一用户在此连接使用的不同模型共享额度。构造器显式设置或 `resizeModelCapacity` 调整的 provider 上限仍是硬限制。服务、用户和会话的额度同时生效。调低不抢占在途请求，调高后立即尝试唤醒队列。

`ChildCapacity.feedback` 使用 AIMD（加性增、乘性减）调节准入。收到两次连续慢首片（各超过 30 秒）、429、503、504、请求超时或传输中断时，该连接额度向下折半，最低 1。连续四次首片不超过 30 秒且收到 done 并正常结束后加 1，最高恢复到有效上限。主动取消不触发降额。统计仅在编排器进程中有效，显式调整 provider 时清空。脚本额度独立。

备用策略只接受两个不同的独立只读来源。登记时将 fallbackKey 解析为实际 fallbackId。主来源未通过验收时，queueAfter 将唯一依赖改为备用 ID，再次等待完整验收。主动取消不触发替代，备用失败不循环。startWhen 分支可提前计算，结果必须经过[版本核对](subagent-05-child.md)。两种策略互斥。

## 2.10 角色化模型路由与槽位感知超时（2026-12-25 P2）

- `WorkflowEngine.routedContext` 在 `prepare` 阶段按 `contract.role` 调用 `ctx.resolveProvider?.(role)`，将解析后的 `provider.id` 与 `contextWindow` 纳入 `admitDelegation`、`fingerprint` 和后台 `assignment.providerId`；`TaskScheduler.launch` 同时为 `maintenance`（压缩与收尾复核）绑定独立的容量限流包装器。
- `ChildCapacity.bind` 通过 `WeakSet` 标记已绑定 provider（`isCapacityBound`）。当请求附带 `withStreamTimeout(request, timeoutMs)` 时，`AbortSignal.timeout(timeoutMs)` 仅在 `await acquire(...)` 拿到配额槽位后才开始计时，防止高并发排队耗时提前耗尽模型思考预算。

![重规划、重算与重启](../diagrams/subagent/10-workflow.svg)

## 2026-12-26 · 交付依赖与版本反馈

基于 `703728f` 工作区。父轮提交 `dispatch=all` 可同步等待所有结果，分支模型流在并发配额内异步推进。配对任务与一般分支共用同一登记事务，TaskScheduler 为联调双方安装 endpoint，WorkflowEngine 以同一 workflowId 挂接两个运行句柄。all 下内部句柄不进入父轮异步待收列表。async 下也可以用 manage_agents 查询。

测试任务通过 feedbackTo 指向编码任务。两边都必须为独立 implementation、均有确切写目标、无频道和依赖。测试端需要命令或脚本执行能力，禁用 agent_signal 则拒绝配对。TaskBoard.sync 用工作流标识、双方短键及反向关系找到对端。launch 先于 attach，首次等待先让出一次微任务，避免在同批登记尚未结束时找不到对端。等待用 Promise、条件重查、AbortSignal 和超时，退出删除监听与定时器，不建立新的操作系统线程。每次通知都写 subagent_mail，实际领取才写 received_at。普通 send 无法写入内部 control 槽。

只有保存到磁盘的交付和真实执行回执能支撑验收。测试失败后编码分支在原任务修复，测试端能并行准备新断言。下一条命令在领取 FIXED 后才竞争命令槽。测试终态通过且末次命令成功，才给代码分支发 PASS。上限为首版加三版修复。跨重启不恢复内存握手，单边重试被拒绝，需要核对已有文件后成对重派。

联调上限在测试方请求再次修复之前检查。第四版仍失败时保留命令回执并返回 STOP，测试分支结算后唤醒编码方，不触发第五版写入。串行工具批次遇到协议异常后不再执行后续调用。全量同步回执中，全部通过且各分支有事实、没有写入时，tool-adapter 提醒父轮优先复用引文，保留冲突、缺证和独立复核的补读能力。

## 2026-12-28 · V2 同步说明（`c286e8f` 工作区）

- 废弃静态 4 角色分类准入、`DelegatedLookups` 跨分支只读阻塞、一对一 `feedbackTo` 联调槽位、`channel`、`startWhen`、`fallbackKey` 与 `background` 守护模式。
- `write-lock.ts` 新增运行时动态写锁 `acquireChildWrite`（配合 `RunningTask.activeWriteLocks` 释放），子任务在执行写入操作时按实际目标路径动态加锁互斥，保留「独占写入」语义并兼容既有静态批次预检。
- `task-board.ts`、`task-scheduler.ts`、`workflow-engine.ts` 与 `plan-compiler.ts` 精简为支持 `dispatch: "all" | "async"`、DAG `dependsOn`、目录/文件级 `writeScope`/`readScope`、内联 `context` 与 `modelTier`（`default` / `fast` / `strong` / `maintenance`）。
- `makeSubagentResolver`（`packages/llm/src/index.ts`）按 `resolveSubagentModel` 解析结果透传 `reasoningEffort: resolved.effort`，支持主/子异构模型与思考强度组合。
