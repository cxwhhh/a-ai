# 05 · 单子 Agent 执行引擎

> 2026-12-24（日本） · `feat/subagent-recovery` · `adfd6e1` 加本轮工作区修改。异步协作见[图 09](../diagrams/subagent/09-async-delegation.svg)。历史行号与外链保留原提交基线。

![执行循环](../diagrams/subagent/05-child.svg)

## 5.1 runSubagentTask 初始化

从 RunSubagentTaskInput 解构 record/ctx/scope/inherited/rolePrompt/signal/watchdog/lookups/chat/pendingApprovals/prior/followup/verifiedWrites。拷贝继承 evidence/excerpts；历史工具证据重新检查当前 scope.find/readPath/checkUrl，只复用仍可读取的事实及引文。新证据的 E 步编号从历史最大 step 偏移。初始化 TokenBudget、进度、重复检测、allowedTools、文件写入哈希映射、writtenPaths、verification、changes、lastCheckedChange、以及跨尝试继承的 `verificationPending`（保留未完成/失败/未复测的验证欠账，并随 `needsVerification()` 写入检查点）。`buildInitialMessages` 构建模型消息；`chat.save = checkpoint` 安装持久化入口（长消息/长文本产物仅存预览与已核验引文）。

`checkpoint` 保存 progress/evidence/messages/pending/unanswered/candidate/references/carried/writes。`advance` 仅在未取消时更新 watchdog 和时间，首次进展即时保存，随后至少约1秒节流并在模型/工具边界保存。检查点不是完整事务日志或文件回滚。

## 5.2 runSteps

每步以 limits.steps、TokenBudget、上下文窗口为边界；在适当条件下调用 compactChildHistory（最多3次成功压缩步骤），boundedContext 压缩请求副本，必要时开放 read_evidence。将 pending 用户补充纳入下一次模型请求，更新 chat，并记录模型 trace。`ctx.provider.stream(request)`（或观测包装 stream）作为 async iterator，逐片处理 text/reasoning/tool call/usage/end，防重复、截断和取消；未完整读取时尝试 stream.return()，在清理宽限内等待。

模型没有工具调用时，检查候选、验收和可修复问题；必要时触发补证或 reviewCandidate。模型产生工具调用时，检查重复 call ID，保留 assistant 工具消息，再执行工具。结构化结果解析失败、refusal、length 或预算不足均有降级路径。

## 5.3 runCall

每个调用先判断剩余额度；推进 toolCalls、检查点；read_evidence 为内部能力，须本步已开放。其余调用解析 factKey，构造 executeScopedTool 需要的回调（confirm、onLookup、checkpointFileWrite、fileCommitted、onOutput）。工具执行前后 trace、取消检查、结果状态及耗时；成功工具回执生成 Evidence 和 excerpts。read_document 可按结构化页片段截取；普通内容最多24000字符。结果 SHA256 结合签名、factKey、status、isError、changes、正文；重复时引用旧证据或提示重复错误。

同一步含任何 write_file/edit_file/write_document/run_python/run_command 时，所有调用按声明顺序逐个 await；纯读取用 Promise.allSettled(calls.map(runCall))。实时完成的工具回执先进入持久聊天，供中途恢复；模型消息最终按 calls 顺序整理，保持工具消息协议。waitForCleanup 与取消信号协同。连续两轮无新结果停止。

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
