# 03 · 任务契约、预算、进度与验收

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

关键类型、完整字段及可选性参见 [数据字典](../reference/subagent.md)。

## 2026-12-25 首片预算与证据验收（`243ccba` 工作区）

`budgetLimits` 为新任务生成独立的首片和流中阈值。工作流从历史 JSON 读取时仅补齐不存在的字段。显式的 `idleTimeoutMs` 控制流中和工具阶段，首片由 `firstTokenTimeoutMs` 单独设置。

`assessResult` 先校验每条事实的值、引文和来源，再把验收证据与已通过的事实证据取交集。仅在所有要求满足且无其他校验错误时，才对 `unresolved` 和 `review.reason` 忽略整项否定词。`emptyFinding` 使用 NFKC（统一全角等兼容字符）、去首尾空白、忽略大小写和有限的句末标点。真实冲突、“待下游补充”和“暂无证据”仍保留。执行和中断恢复都向 `readReviewConcern` 传入当前验收结果。

## 2026-12-28 · V2 同步说明（`c286e8f` 工作区）

- `role-budget.ts`、`task-contract.ts`、`result-contract.ts` 切换至 V2 极简契约：以 `access: "readonly" | "workspace"` 替代 4 角色工具白名单分类，移除 `RESEARCH_SPEC` 与 `SIGNAL_SPEC`；保留旧枚举取值仅用于兼容读取历史数据与 trace 投影。
- 移除强制结构化取证 JSON（`factKeys` / `quote` / `reviewCandidate`）及 `requiredFactKeys` 验收门槛；改为允许最多 16,000 字符的自由自然文本摘要并记录 `artifactIds`，支持真实 HTML/网页/代码交付物。
- `delegate_tasks` 精简为 `dispatch: "all" | "async"`、`dependsOn`、`writeScope`/`readScope`（支持文件与目录）、内联 `context` 与 `modelTier`。
