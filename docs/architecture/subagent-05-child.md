# 05 · 单子 Agent 执行引擎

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

scope.find → parseToolArgs → factKey 校验 → checkedToolArgs（去掉任务专属 factKey，按 ToolMeta 决定严格校验和未知参数策略，见[工具运行时](tool-runtime.md)）→ readPath/writePath/checkUrl → 规范查询 signature → 父轮 lookups.claim（implementation 共享读取例外）→ signal 检查 → 写前文件哈希及审批 → tool.run(args, ctx)。写入回调必须比较审批时版本与实际 beforeHash；不符拒绝。脚本通过 isolatedCommand/isolatedPython 传入授权输入与可写/输出目标；emitArtifact 明确拒绝。工具返回结构化状态或 inferStatus，错误/取消转换为 TraceToolResult。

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

## 2026-12-26 · 运行期额度与恢复

`703728f` 工作区。默认不指定普通生成、维护复核和历史压缩的固定输出 Token 上限。单步工具参数、工具批次、上下文容量、显式额度、提供方协议和超时仍独立生效。推理与正文不再共用固定字符截断阈值。正文存储、摘要校验与重复输出检测保留。模型以 length 结束时不执行任何不完整调用，未交付且具备可用工具、步数和预算时最多两次恢复；已有只读证据的结构化收尾仍可无工具补证。

联调等待通过 suspend("message") 挂起看门狗并记录等待，finally 唤醒。发布和通过分别记录 changes 版本号。代码再次修改后旧 PASS 失效。测试若尚在等待修复、没有成功执行回执或修改后未验证则不能提交。详见[调度](subagent-02-orchestration.md)。

## 2026-12-28 · V2 同步说明（`c286e8f` 工作区）

- `child-prompt.ts` 移除旧强制 JSON/取证样例与 `SIGNAL_SPEC` 提示，加入真实交付物（HTML/代码/网页产物而非强制 `.md`）与 `todo_write` 步骤规划引导。
- `child-runner.ts` 与 `scoped-tool-executor.ts` 接入真实 `emitArtifact` 与 `projectId`（支持 `create_artifact` / `deploy_app`），取消 `workspace` 下 `write_file`/`edit_file` 的额外 `confirm` 确认，移除 `reviewCandidate`、`DelegatedLookups`、`agent_signal` 与 2.5s 流式同步写 SQLite 节流刷库。
- `child-maintenance.ts` 同步简化压缩校验逻辑，保留预算与取消信号护栏。

## 2026-12-28 · 读取回执（aeed17d 工作区）

`executeScopedTool` 通过当前子任务的 ctx.contextWindow 向读取工具提供窗口。权限和路径核验先于实际读取。`child-runner.ts` 对成功的 read_file 保留整页 JSON，给模型的消息前加证据编号。read_document 由 documentExcerpt 取出整页正文，按原始 offset 和正文 UTF-16 长度计算续读提示。其它普通工具或错误回执最多保留 64000 个 UTF-16 单元。去重和总预算检查仍生效。证据压缩后可从本任务 excerpts 按编号读取，调用链见[工具运行时第 05 节](tool-runtime.md)。
