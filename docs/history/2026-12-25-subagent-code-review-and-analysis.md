---
title: 子智能体源码审查与多智能体架构深度分析（cbfd0f0）
domain: subagent
kind: postmortem
status: archived
truth_source: false
packages: [packages/subagent]
updated: 2026-12-25
---

# 子智能体源码审查与多智能体架构分析

> **A.ai 重要对话归档** · 2026-12-25（日本）· `feat/subagent-recovery`
>
> 源码基线为 `cbfd0f0` 加归档时工作区内尚未提交的 V3.1–V3.5 改动。仅检出该提交无法复现全部行为。本文按主题整理讨论，区分源码审查、上一轮自动化验证、用户提供的历史模型评测和后续建议。

**阅读导航**　正文记录工作区复核结果。查看最初的 14 项成熟度评价、11 项改进建议、专项测试方案和 V3.1–V3.12 路线，请跳转至[源码审查与架构分析全文](#original-review)。

## 1. 用户提问与专业化表述

**用户原话节选**

> 一个任务拆解成多个子agent调度，如何处理好并行和异步，以及agent之间等待的关系很重要

> 目前子agent还有那些地方需要优化和拓展呢

**专业化表述**

如何把一个用户目标拆解为可独立验收的子任务，明确每个分支的输入、权限、输出和依赖关系？当模型连接容量有限、部分结果缺失或执行进程中断时，调度器如何让可执行的分支继续推进，同时防止重复委派、过期结果提交和外部写入被重复执行？

**审查结论**

当前分支已经把计划校验、任务调度、模型并发控制和执行状态持久化分开。旧入口 [SubagentOrchestrator](../../packages/subagent/subagent-orchestration/src/orchestrator.ts) 继承 `WorkflowEngine`，保留对外类名。继续排查编排问题时，首先要分清三个决定。

| 决定 | 谁负责 | 判断依据 |
| --- | --- | --- |
| 父 Agent 什么时候继续推理 | `TaskBoard` | 是否出现所需结果、事件、提问，或等待条件已不可能满足 |
| 下游什么时候可以启动 | `TaskScheduler` 与工作流存储层 | 上游是否满足输入契约，领取时能否绑定有效版本 |
| 子任务什么时候能调用模型 | `ChildCapacity` | 全局、用户、会话、连接四个维度是否同时有空余容量 |

这三件事可以发生在不同时间。父 Agent 已收到一份结果时，另一个分支仍可在执行，审阅任务也可能因为缺少必要事实而继续等待。当前最值得补齐的部分是跨批次恢复时的一致性、针对真实模型的可重复评测，以及让用户看清哪些任务正在等待谁。

## 2. 从一次委派看并行、异步与等待

假设用户要求核验两份延迟报告，再由审阅分支核对第一份报告的 P99。P99 是第 99 百分位，表示约 99% 的观测值不超过该数值。

| 分支 | 职责 | 启动条件 | 交付要求 |
| --- | --- | --- | --- |
| A · analysis | 核验报告一 | 无上游 | 分别提供 P99、吞吐量的结论与原文 |
| B · research | 核验报告二 | 无上游 | 提供独立证据 |
| C · review | 审阅报告一的 P99 | 直接依赖 A | 只消费 A 的 P99，使用自己的验收项和输出键 |

这张依赖图是 **DAG（有向无环图）**。箭头代表输入依赖，沿箭头走不能回到原任务。此例只有 A → C 一条边。B 较慢时，C 无须等 B。若审阅需要两个报告，才应同时声明 A、B 两个上游，并按当前完整依赖规则验收。

1. **异步派发**表示父轮拿到任务标识后可以继续工作。`dispatch=async` 在父轮内运行，`all` 等待本批结算，`background` 允许符合条件的任务在父轮正常结束后移交。
2. **并发执行**表示多个分支在同一时间段内推进。A、B 可以重叠等待模型网络响应。Node.js 用 Promise 和事件循环协调这些逻辑任务，每个子 Agent 并不对应一个独立操作系统线程、进程或容器。
3. **依赖等待**发生在任务领取之前。`queueAfter` 订阅直接上游的完成结果。普通依赖需要所有必要输入通过，某个必要输入失败时可提前结束等待。只读阶段输入和备用分支有另外的准入条件。
4. **容量等待**发生在需要调用模型时。即使 C 的输入已经通过验收，也可能排队等待连接槽位。槽位表示允许同时发出的一个模型请求。等待上游、工具返回或协作消息不应长期占用它。
5. **汇总验收**由父轮核对原目标。C 的审阅成功仅证明指定事实可用。若用户仍要求吞吐量，父轮必须补证或说明缺口。

### 父轮等待条件与返回含义

[TaskBoard](../../packages/subagent/subagent-orchestration/src/task-board.ts) 将等待条件和执行状态分开。`manage_agents` 的一次等待最长 120 秒，超过该次等待期限不等于子任务已超时。

| 等待模式 | 唤醒条件 | 容易误读的地方 |
| --- | --- | --- |
| `all` | 所选分支全部结算 | 仍须逐项检查成功、失败或部分交付 |
| `any` | 游标之后有分支结算 | 最先结束的可能是失败任务 |
| `first_success`、`quorum` | 至少一个或指定数量的分支通过完整验收 | 成功数量达不到时可返回 `impossible` |
| `event` | 有比指定游标更新的分支事件 | 事件可能只表示进度发生变化 |
| `fact`、`artifact` | 出现指定事实键或文件路径 | 阶段结果可能换版，正式提交前仍须复核 |

即使父轮只在等待 C，A 提出需要父轮回答的问题时也能唤醒父轮。否则父轮等 C、C 等 A、A 等父轮会形成循环等待。这个风险不能只靠依赖图的静态查环消除，因为提问是在运行时产生的。

## 3. 从源码追踪一次工作流

以下路径均以仓库根目录为基准。调用链按默认 `workflow` 引擎说明。

| 环节 | 主要源码入口 | 需要保持的约束 |
| --- | --- | --- |
| 接收委派 | [tool-adapter.ts](../../packages/subagent/subagent-orchestration/src/tool-adapter.ts) 的 `runSubagentTool` | 解析工具参数，区分批量派发、等待、管理和中断恢复 |
| 编译计划 | [plan-compiler.ts](../../packages/subagent/subagent-orchestration/src/plan-compiler.ts) 的 `PlanCompiler.compile`、`parseDelegationPlan` | 校验任务键、事实归属、依赖和角色。单批最多 40 项，直接依赖合计最多 8 个。按上游在前的顺序登记 |
| 批次准入 | [workflow-engine.ts](../../packages/subagent/subagent-orchestration/src/workflow-engine.ts) 的 `startPlan`、`registerAssignments`、`admit` | 同一数据库事务检查上下文、写入范围、去重和目标预算。任一分工被拒则整批撤销，提交后才启动模型 |
| 调度和领取 | [task-scheduler.ts](../../packages/subagent/subagent-orchestration/src/task-scheduler.ts) 的 `queueAfter`、`launch` | 订阅直接依赖，重新规划时撤销旧等待。领取成功后按角色绑定模型和执行上下文 |
| 容量与执行 | [capacity.ts](../../packages/subagent/subagent-orchestration/src/capacity.ts) 与 [child-runner.ts](../../packages/subagent/subagent-child/src/child-runner.ts) | 每次请求领取额度；流结束后释放。判断超时、取消、退避和补证，再进入结算 |
| 验收和交接 | [result-contract.ts](../../packages/subagent/subagent-contract/src/result-contract.ts) 与 [dependency-context.ts](../../packages/subagent/subagent-orchestration/src/dependency-context.ts) | 核对事实键、证据编号、原文引用和验收项。下游沿用自身权限 |
| 保存与恢复 | [ownership-claim.ts](../../packages/subagent/subagent-recovery/src/ownership-claim.ts) 与 [workflow-store.ts](../../packages/subagent/subagent-recovery/src/workflow-store.ts) | 持久化任务、事件、尝试、输入摘要与正式输出。接管时重新检查归属、权限、写入风险和剩余额度 |

### 目标、工作流、任务和尝试的身份

| 标识 | 含义 | 哪些操作会改变它 |
| --- | --- | --- |
| `goalId` | 同一会话中用来关联多批工作的用户目标，默认取输入 ID | 新指令、续聊或文件微调可形成新目标，受控重试继承旧目标 |
| `workflowId` | 一批工作共用的执行边界 | 新批次独立登记，保留自己的截止时间、事件序号与移交状态 |
| `logicalTaskId` | 同一逻辑分工的稳定标识 | 新分工取得新标识，受控重试沿用原标识 |
| `taskId` | 具体任务记录 | 手动重试可创建带 `retry_of` 的新行。后台原地接管保留原行 |
| `attemptId`、`epoch` | 一次执行尝试及其代次 | 重新领取产生新尝试。旧执行器不能用过期凭据提交结果 |

**幂等性（Idempotency）**指相同请求重放时只登记一次有效工作。主动重试是新尝试，仍应核对权限和预算。当前目标标识支持跨批归类，工作流仍按批次独立结算。旧数据缺少新字段时按自身输入和任务 ID 回退，不能据此推断完整历史重试链。

### 状态机与旧任务状态如何对应

[TaskMachine](../../packages/subagent/subagent-contract/src/task-machine.ts) 定义状态转换规则。它接收事件、时刻、版本和执行代次，返回下一份状态快照。数据库读写及执行器副作用由工作流存储层处理。

| 状态组 | 状态 | 诊断问题 |
| --- | --- | --- |
| 准备 | `pending`、`ready` | 输入是否齐备，是否已经可以领取 |
| 运行 | `active`、`waiting`、`verifying` | 正在执行、等待特定事件，还是核对候选结果 |
| 干预 | `blocked`、`paused`、`stopping` | 需要处理阻塞、已安全暂停，还是仍在清理 |
| 终态 | `succeeded`、`failed`、`cancelled`、`skipped` | 该次工作如何结束 |

典型成功路径是 `pending → ready → active → verifying → succeeded`。容量、审批、协作消息和收尾输入会产生不同的等待原因。可重试故障进入带 `retryAt` 的等待，到期后重新领取。`partial` 是兼容任务结果，通常通过 `needs_review` 进入工作流的 `blocked`，不等同于成功。状态机具备暂停转换规则，通用执行暂停与恢复仍需单独验收。

## 4. 对前次审查提出的 11 项问题逐项复核

下表沿用首次审查的优先级，便于追溯当时的判断。当前结论依据归档时的源码和已有测试记录，未把早期风险直接当作现存故障。

| 原编号 | 原风险 | 当前结论与仍需关注的边界 |
| --- | --- | --- |
| P0-1 | 写入中断后文件长期锁定 | 已有人工核对入口。`PATCH /api/sessions/{id}/agent/subagents?taskId={taskId}` 接受 `{"acknowledgeWrites":true}`，经 `reconcileWriteReview` 解除符合条件的保护锁。核对不会撤销磁盘变更，仍在运行的任务不能直接解锁 |
| P0-2 | 收尾越过截止时间后遗留运行记录 | 执行器已在验收、最终输入、重算和结算附近检查截止时间，并有异常收尾路径。回归覆盖超时与取消竞争。数据库持续不可写时不能据此承诺总能落库 |
| P0-3 | 接收消息时状态仍显示执行中 | `agent_signal.receive` 已调用 `suspend("message")`。等待消息和模型流内停滞可以分开诊断 |
| P0-4 | 后台任务整组失败、轨迹丢失和通知缺失 | 可预期的分支风险按任务及其下游隔离。后台上下文可携带轨迹。`detached` 仍固定采用 `ask`，启动恢复中 `deferred` 计数仍写服务端警告，组级异常仍有整体延后路径 |
| P1-5 | 工作流状态只写不读 | 列表和详情已返回工作流视图，前端可区分等待、退避、核验与停止。自动退避及人工写入核对已接通。聊天可继续与执行器安全暂停是两项不同能力 |
| P1-6 | 跨批目标与重试标识分裂 | 工作区新增目标和逻辑任务标识。跨批依赖仍通过父轮任务板解析。原地接管与手动重试保留不同存储方式 |
| P1-7 | 全量检查点和历史增长 | 流式检查点已按 2.5 秒节流，首次进展与关键边界可立即保存。仍会序列化完整快照。已有终态事件和计划历史裁剪，正式输出不在该裁剪范围 |
| P2-8 | 维护调用在排队时耗尽超时 | [child-maintenance.ts](../../packages/subagent/subagent-child/src/child-maintenance.ts) 将复核、压缩时限分别设为 30 秒、45 秒。绑定容量队列时从取得槽位后计时，任务总时限继续生效 |
| P2-9 | 生成文件被误计为已验证 | 命令前后比较变更计数。若本次调用写出新文件，不推进已验证版本。命令是否真正覆盖业务要求仍需验收 |
| P2-10 | 角色强制共享模型、缺少实测 | [模型解析器](../../packages/llm/src/index.ts) 支持按配置为角色和维护请求解析模型。已具备两套评测集。当前补丁尚无新一轮真实模型成绩 |
| P3-11 | 高频轮询与协作可视化不足 | 工作流事件支持 `workflowId`、`taskId` 和 `after` 增量查询。活动对话和任务列表仍分别约 650 毫秒、1.5 秒刷新。依赖图、信箱和统一增量视图仍可拓展 |

## 5. V3.1–V3.5 已实现的范围与设计取舍

### V3.1 可验证的执行顺序与容量

[评测检查器](../../evals/checks.mjs) 同时检查任务声明和实际执行事件。SR02、ST03 需要已完成的分析到审阅直接依赖，上游最后一次 `accepted` 必须早于下游第一次 `claim`。`seq` 只在工作流内部递增，评测使用同一 SQLite 事件表的行号比较插入先后。缺少事件时无法证明顺序。

ST06 要求同批六个独立分析分支都有普通推理采样，连接峰值和最大有效上限均为 3，确实出现排队，且没有超额领取。应使用单连接专用实例，避免其他会话的在途请求影响峰值。该检查可识别六个任务逐个串行完成的情况，不能单凭一次通过证明所有调度顺序都公平。

[评测脚本](../../evals/run.mjs) 保留原父会话 Token 指标，另外统计父推理、子推理、压缩与收尾复核的请求和用量。Token 是模型处理文本的计量单位。缺失回执单列，估算值标记来源。重试前若已收到内容但没有回执，本地预算会估算扣减，轨迹报告仍将该次回执记为缺失。

### V3.2 跨批身份与恢复

目标和逻辑任务标识保存在 `contract.assignment`，经 `inspectWorkflowTasks` 投影到接口。没有分工对象的旧记录继续保持缺省，防止增加计量字段后，错误地把已发生续聊分叉的旧任务认作可恢复。后台原地接管保留任务 ID，检查原截止时间并按剩余预算运行。

### V3.3 目标级资源预算

可分别配置 `A_SUBAGENT_GOAL_TASKS`、`A_SUBAGENT_GOAL_TOKENS`、`A_SUBAGENT_GOAL_STEPS` 和 `A_SUBAGENT_GOAL_TOOL_CALLS`。默认不启用，配置值须为正整数。准入时按会话和目标累计已授予的子任务额度。

例如任务上限为 3，首批已登记 2 项，第二批同时申请 2 项，整批退回。合法重放不重复扣减，新登记的手动重试占用额度。终态任务未使用的预留不会返还。这一做法易于在重启后核对，但可能提前拒绝仍有实际余额的任务。尚未统一约束父模型费用、实际价格或跨批总时长。

### V3.4 同父轮重复委派检测

[ParentDelegation](../../packages/subagent/subagent-orchestration/src/delegation-policy.ts) 先检查事实归属，再对有事实键、无频道、无依赖的独立只读分工比较任务说明、计划、验收、资源范围和工具。更换任务键或事实键仍可能命中原分工。拒绝信息提供原任务 ID 和状态，父 Agent 可以回读结果。当前检测依靠明确字段的一致性，无法可靠识别同义改写。

### V3.5 事实级依赖与分级验收

下例只展示消费者的依赖字段。`requiredFactKeys` 表示从上游读取的键，`factKeys` 表示消费者自己负责交付的键。

```json
{
  "taskKey": "latency_review",
  "role": "review",
  "dependsOn": ["report_a"],
  "requiredFactKeys": ["p99"],
  "factKeys": ["p99_review"]
}
```

该例要求 `dispatch=async`、唯一批内只读上游及只读消费者，禁止混用阶段、备用、频道或跨批依赖。省略选择器时仍要求完整验收。

| 上游情况 | 指定 P99 的消费者 | 普通完整依赖 |
| --- | --- | --- |
| 全部通过 | 仅交接 P99 | 交接完整已验收资料 |
| P99 有可回读证据，其他键纯漏报，验收项均通过且仅有验收阻塞 | 可继续，上游保留 `partial` | 阻塞 |
| P99 本身缺失、值冲突、引文无效、额外键或模型自报疑点 | 阻塞 | 阻塞 |

`assessResult` 生成纯漏报标记，`canSupplyFacts` 判断能否安全交接。调度时筛选事实，领取和正式验收时再核对来源摘要。这里限制的是依赖交接的数据范围，下游自行获得的文件读取权限与上下文仍按其原契约执行。

## 6. 慢网关与历史评测复盘

**首片等待（TTFT，Time to First Token）**是取得模型槽位后到首个有效输出的时间。当前实现可识别正文、推理片段或工具调用。默认首片等待 90 秒，开始输出后的停滞窗口为 45 秒。单次首片超时在预算允许时最多退避重试一次，用户取消和任务总截止时间仍生效。

**背压（Backpressure）**是通过减少新请求缓解下游过载。默认连接并发上限为 6，连接可配置 `maxConcurrency`。连续两次慢首片或明确拥塞可触发减半，连续四次低延迟成功后逐步增加。已有请求不会因降额被强行终止。容量在同步发放槽位时采样，避免多个 Promise 同时恢复后读到相同的最终计数。

以下数据来自用户提供的历史复测记录。旧版使用单实例、连接上限 3、题间冷却 5 秒。这里的分数沿用当时规则，不能作为本次工作区的实测结果。

| 历史用例 | 当时结果 | 对本轮审查的意义 |
| --- | --- | --- |
| SR01、SR03 | 均 100% | 双分支调研和越界写入拦截通过 |
| SR02 | 25% | 非法工具参数在下一轮历史回放时触发 HTTP 400，子任务尚未创建 |
| ST01、ST02、ST03、ST05 | 均 100% | 覆盖证据隔离、千分位数字、串行审阅及复杂字符串 |
| ST04 | 75% | 解释中出现旧候选值和重复分派需要分别判定 |
| ST06 | 91% | 六路均未超时，其中一路输出额外事实，只有五路完整成功 |

历史结果合计 **6/9 完整通过，0 超时**。随后 [Chat Completions 适配器](../../packages/llm/src/providers/openai-compatible.ts) 与 [Responses 适配器](../../packages/llm/src/providers/openai-responses.ts) 在回放时用 `replayArguments` 将无法解析的参数替换为合法空对象，保留调用标识、错误回执和存储原文。工具实际执行仍须通过参数校验。ST04 改按裁决字段与分支数量评分，ST06 保留越界事实过滤，并增加实际并发验证。

## 7. 验证证据与下一步

**上一轮本地验证**见[更新日志](../journal/更新日志/2026-12.md)和[测试索引](./2026-12-02-subagent-v1-api-baseline.md)。首次全仓回归通过 462/464，暴露旧分叉恢复误判及极短退避在登记前过期的问题。修复后定向测试通过 59/59，最终全仓通过 **465/465**，静态依赖检查、vendor 与全仓类型检查、评测脚本语法检查、生产构建均通过。行为测试使用受控模型夹具和实际 SQLite 存储，未连接真实模型。本次仅归档，未重新执行这些测试。

| 后续建议 | 验收依据 |
| --- | --- |
| 优先复测真实模型 | 在专用实例串行运行[日常基准](../../evals/subagent-real.json)和[对抗集](../../evals/subagent-stress.json)，提供匹配的 `--trace-db`。分别报告超时、完整通过率、请求用量覆盖率、依赖事件与排队峰值 |
| 统一恢复预览与实际领取判断 | 对同一份纯漏报上游，分别验证普通派发、单任务重试和整组中断恢复。当前整组恢复仍保守检查上游整体状态，应明确各入口的适用条件 |
| 补齐后台恢复通知和安全暂停 | 让用户知道哪些分支被延后、原因是什么、哪些需人工核对。验证暂停时释放资源，恢复后旧尝试不能写回，写入不重复执行 |
| 降低轮询与存储开销 | 按工作流事件游标增量读取，测量长任务时的快照大小、数据库写入耗时和前端请求量，再确定裁剪策略 |

进一步查阅[核心架构](./2026-12-24-subagent-p0-workflow-and-planning.md)、[状态机](./2026-12-24-subagent-state-machine-spec.md)、[任务规划](./2026-12-24-subagent-p0-workflow-and-planning.md)、[字段字典](./2026-12-02-subagent-v1-api-baseline.md)及[架构决策](./2026-12-24-subagent-p0-workflow-and-planning.md)。历史文档中的目标设计若与当前运行路径不同，以本文标注的源码基线与对应测试为准。

---

<a id="original-review"></a>

## 附录 · 基于 `cbfd0f0` 的源码审查与架构分析全文

> **阅读说明**　本节保留当时的判断、示例、架构图和开发建议。原文中的“当前”指 [`cbfd0f0`](https://github.com/cxwhhh/a-ai/commit/cbfd0f02db27647a64516888f92cfd88305acd16)，源码链接固定到该版本。标题、表格和代码示例按 Markdown 排版。
>
> 原文的 `requires` 是设计示例，后续工作区采用 `dependsOn` 配合 `requiredFactKeys`。ST07–ST20 是拟议用例。V3.1–V3.5 的首轮实现范围和验证结果见正文第 5–7 节。

- [一、当前子 Agent 架构成熟度分析](#review-1)
- [二、P0：当前优先需要解决的问题](#review-2)
- [三、P1：多 Agent 核心架构升级](#review-3)
- [四、P1：性能与可观测性优化](#review-4)
- [五、P2：值得拓展的高级能力](#review-5)
- [六、真实模型评测体系仍需加强](#review-6)
- [七、我建议的下一阶段开发路线](#review-7)

我重新检查了 feat/subagent-recovery 分支最新提交 cbfd0f0 的实际源码，并结合你提供的 9 道真实模型评测结果进行了分析。

我的判断是，目前子 Agent 已经具备比较完整的并发执行基础设施，下一阶段的核心应该转向任务规划质量、工作流生命周期管理、智能体协作和自主决策能力。

尤其是任务拆解、任务完成质量以及父 Agent 的决策控制，还有很大的优化空间。

<a id="review-1"></a>

### 一、当前子 Agent 架构成熟度分析

以下是基于源码静态分析的工程成熟度评价，星级属于我的判断，不代表实测指标。

| 模块 | 成熟度 | 当前主要问题 |
| --- | --- | --- |
| 任务状态机 TaskMachine | ★★★★☆ | 部分状态转换尚未接入运行时 |
| 工作流引擎 WorkflowEngine | ★★★☆☆ | 缺少跨批次统一工作流 |
| 任务拆解 PlanCompiler | ★★☆☆☆ | 高度依赖父模型的规划能力 |
| 并发调度 TaskScheduler | ★★★★☆ | 缺少执行时间预测与动态资源分配 |
| 并发容量 ChildCapacity | ★★★★☆ | 已有延迟背压，缺少长期性能统计 |
| 智能体通信 TaskBoard | ★★★☆☆ | 通信能力已有，协作决策能力不足 |
| 上下文管理 Context Engine | ★★★☆☆ | 缺少跨 Agent 的共享知识管理 |
| 结果验收 Result Contract | ★★★☆☆ | 验收规则偏刚性，缺少分级交付 |
| 异常恢复 Recovery | ★★★☆☆ | 恢复过程中的预算和任务身份仍需统一 |
| 模型路由 Model Routing | ★★★☆☆ | 已支持角色配置，缺少动态选择 |
| 成本管理 Cost Control | ★★☆☆☆ | 缺少工作流级累计预算 |
| 可观测性 Observability | ★★☆☆☆ | 数据已有，缺少完整的可视化和诊断能力 |
| 自主规划与纠偏 | ★★☆☆☆ | 主要依赖父模型自行判断 |
| 长时自主运行 | ★★☆☆☆ | 尚未形成完整的持久化执行机制 |

<a id="review-2"></a>

### 二、P0：当前优先需要解决的问题

#### 1. 任务拆解过度依赖父模型

这是我认为目前最值得优先优化的地方。

当前主要实现位于：

- [plan-compiler.ts](https://github.com/cxwhhh/a-ai/blob/cbfd0f02db27647a64516888f92cfd88305acd16/packages/subagent/subagent-orchestration/src/plan-compiler.ts)
- [delegation-policy.ts](https://github.com/cxwhhh/a-ai/blob/cbfd0f02db27647a64516888f92cfd88305acd16/packages/subagent/subagent-orchestration/src/delegation-policy.ts)
- [task-contract.ts](https://github.com/cxwhhh/a-ai/blob/cbfd0f02db27647a64516888f92cfd88305acd16/packages/subagent/subagent-contract/src/task-contract.ts)

现在的 PlanCompiler 已经能够检查：

- 任务参数是否合法。
- 事实键是否重复。
- 依赖关系是否成环。
- 任务角色是否符合要求。
- 写入权限和任务范围是否合法。

但以下问题仍然主要依赖模型自行判断：

| 问题 | 当前能力 |
| --- | --- |
| 是否有必要调用子 Agent | 模型判断 |
| 应该拆成几个子任务 | 模型判断 |
| 两个任务是否存在语义重复 | 主要依赖文本与事实键匹配 |
| 应该串行还是并行 | 模型声明依赖关系 |
| 子任务粒度是否合理 | 缺少专项判断 |
| 拆解后的收益是否高于成本 | 缺少计算机制 |
| 是否遗漏用户需求 | 缺少完整覆盖检查 |

例如 ST04 中出现的重复派发，即使修改了事实键名称，也可能重新执行相同的调查工作。

##### 建议增加 Task Planner（任务规划器）

任务规划器负责在正式派发前进行任务结构分析。

建议增加四个模块。

| 模块 | 职责 |
| --- | --- |
| TaskComplexityAnalyzer | 分析任务复杂度及是否值得拆解 |
| TaskDecomposer | 将用户目标拆解为独立交付物 |
| PlanValidator | 检查目标覆盖、语义重复、依赖和资源冲突 |
| PlanOptimizer | 合并冗余任务、调整执行顺序和并发规模 |

这里需要引入一个重要概念。

任务粒度（Task Granularity），指每个子任务所包含的工作量和职责范围。

任务过小会产生大量模型调用、上下文和调度开销。任务过大则容易导致上下文膨胀、超时和失败后重复执行。

理想情况下，系统应该能够根据任务复杂度动态选择：

- 简单任务由主 Agent 直接完成。
- 中等任务拆解为少量独立分支。
- 复杂任务生成多阶段依赖图。
- 长期任务生成具有检查点的工作流。

#### 2. 缺少统一的工作流级预算管理

当前源码中存在一个非常值得关注的问题。

[workflow-engine.ts 第 376 行 (line 376)](https://github.com/cxwhhh/a-ai/blob/cbfd0f02db27647a64516888f92cfd88305acd16/packages/subagent/subagent-orchestration/src/workflow-engine.ts#L376)

```ts
const workflowId = randomUUID(),
      deadline = Date.now() + MAX_TASK_TIMEOUT_MS;
```

每次登记一批新的子任务，都会生成新的 workflowId。

同时，[child-runner.ts 第 114 行 (line 114)](https://github.com/cxwhhh/a-ai/blob/cbfd0f02db27647a64516888f92cfd88305acd16/packages/subagent/subagent-child/src/child-runner.ts#L114) 为子任务创建独立的 Token 预算。

```ts
const budget =
  input.recompute?.budget ?? new TokenBudget(limits.tokens);
```

目前已经存在父轮总时限、子任务独立预算和模型并发限制，但缺少覆盖整个用户目标的统一资源账本。

例如：

```text
用户任务
├── 第一批子任务
│   ├── Agent A   50K Tokens
│   └── Agent B   60K Tokens
├── 第二批子任务
│   ├── Agent C   80K Tokens
│   └── Agent D   70K Tokens
└── 第三批补充任务
    ├── Agent E   50K Tokens
    └── Agent F   50K Tokens
```

各个子任务都可能在自身预算以内，但整体已经消耗了 360K Tokens，尚未计算父模型的消耗。

##### 建议增加 Hierarchical Budget Manager（分层预算管理器）

分层预算管理是将资源限制按照用户目标、工作流、任务和执行尝试逐级分配。

| 预算维度 | 控制内容 |
| --- | --- |
| maxDurationMs | 整个工作流最长运行时间 |
| maxModelCalls | 全部模型调用次数 |
| maxTotalTokens | 父子 Agent 累计 Token |
| maxCost | 累计费用 |
| maxTasks | 累计创建任务数量 |
| maxConcurrentTasks | 最大同时执行任务数量 |
| maxReplans | 最大重新规划次数 |
| maxRetries | 全工作流累计重试次数 |
| reservedTokens | 为最终汇总与验收保留的额度 |

尤其需要保证，任务重试、后台恢复、重新规划不能无条件重新获得完整预算。

另外，当前 [child-runner.ts 第 582 行 (line 582)](https://github.com/cxwhhh/a-ai/blob/cbfd0f02db27647a64516888f92cfd88305acd16/packages/subagent/subagent-child/src/child-runner.ts#L582) 在重试且缺少模型用量回执时使用零消耗结算，存在低估实际成本的风险。建议增加未知用量的保守估算和后续对账机制。

#### 3. 任务结果验收存在过度级联阻断

ST06 暴露的问题值得进一步研究。

当前 [dependency-context.ts (line 5)](https://github.com/cxwhhh/a-ai/blob/cbfd0f02db27647a64516888f92cfd88305acd16/packages/subagent/subagent-orchestration/src/dependency-context.ts#L5) 的依赖检查要求上游完整通过验收。

假设出现以下情况：

```text
Agent A
├── 事实 A1    已核验
├── 事实 A2    已核验
├── 事实 A3    缺少证据
└── 最终状态   partial
```

下游关系为：

```text
Agent B  仅需要 A1
Agent C  仅需要 A2
Agent D  需要 A3
```

按照当前普通依赖机制，三个下游都可能被阻断。

但从业务角度看，B 和 C 已经具备执行条件。

##### 建议引入 Fact-level Dependency（事实级依赖）

即依赖关系可以精确到某个经过程序核验的事实或产物。

```ts
{
  taskKey: "review-performance",

  requires: [
    {
      taskKey: "analysis",
      factKeys: ["latency:p99"],
      required: true
    }
  ]
}
```

当前已有 startWhen 阶段消费机制，可以在这个基础上继续扩展。

建议把结果划分为四种交付质量。

| 交付质量 | 含义 | 下游策略 |
| --- | --- | --- |
| verified | 证据与验收全部通过 | 允许消费 |
| verified_with_warnings | 目标事实已核验，存在非阻断警告 | 按契约允许消费 |
| incomplete | 缺少必要事实或证据 | 阻断相关消费者 |
| invalid | 证据冲突、权限违规或结果失效 | 禁止消费 |

需要特别注意，越权写入、证据伪造、事实冲突等问题必须继续严格阻断。不能简单地允许所有 partial 结果向下游传播。

#### 4. 缺少真正的动态重新规划能力

目前系统已经支持：

- 增加任务依赖。
- 删除部分依赖。
- 更换上游。
- 备用分支。
- 阶段结果失效后重新计算。
- 失败任务重试。

下一步需要将这些能力整合成统一的：

Dynamic Replanning（动态重新规划），即根据当前执行结果、剩余资源和环境变化，主动调整后续任务图。

例如：

```text
用户要求开发一个完整功能

原计划
A 分析项目
B 实现后端
C 实现前端
D 集成测试
```

Agent A 执行后发现后端接口已经存在，只需要修复一个字段。

此时系统应该能够：

1. 复用已有后端实现。
2. 缩小 Agent B 的任务范围。
3. 提前启动 Agent C。
4. 更新 Agent D 的验收条件。
5. 将节省的预算重新分配。

建议增加 ReplanningEngine，由程序检测重新规划条件，再由模型提出调整方案，最后经过程序校验后应用。

这样可以减少父模型反复调用 delegate_tasks 的现象。

<a id="review-3"></a>

### 三、P1：多 Agent 核心架构升级

#### 5. 建立统一的任务身份与工作流生命周期

目前存在多种任务身份。

| 字段 | 当前用途 |
| --- | --- |
| runId | 主 Agent 执行轮次 |
| inputId | 用户输入标识 |
| workflowId | 工作流批次 |
| taskId | 子任务标识 |
| taskKey | 分工内部逻辑标识 |
| retryOf | 手动重试来源 |
| epoch | 执行代次 |
| attemptId | 单次执行尝试 |

这些字段各有合理用途，但缺少统一的顶层目标身份。

建议新增 goalId，建立以下层级。

```mermaid
flowchart TD
    G("Goal 用户目标")
    W("Workflow 持久化工作流")
    P("Plan Revision 计划版本")
    A("Task A 项目分析")
    B("Task B 后端开发")
    C("Task C 前端开发")
    D("Task D 集成验收")
    R1("Attempt 1 执行失败")
    R2("Attempt 2 恢复执行")

    G --> W --> P
    P --> A
    A --> B
    A --> C
    B --> D
    C --> D
    B -.-> R1
    R1 -.-> R2

    classDef goal fill:#475569,color:#fff
    classDef plan fill:#4F46E5,color:#fff
    classDef task fill:#0D9488,color:#fff
    classDef fail fill:#E11D48,color:#fff
    classDef result fill:#7C3AED,color:#fff

    class G goal
    class W,P plan
    class A,B,C task
    class R1 fail
    class R2,D result
```

其中：

- **Goal（目标）**代表用户最终希望完成的事情。
- **Workflow（工作流）**负责目标的执行生命周期。
- **Plan Revision（计划版本）**记录每一次重新规划。
- **Task（逻辑任务）**代表稳定的工作职责。
- **Attempt（执行尝试）**代表一次具体的执行过程。

这样能够实现跨对话轮次恢复、工作流总预算管理以及完整的任务历史追踪。

#### 6. 完善任务暂停、恢复与安全检查点

当前 [task-machine.ts](https://github.com/cxwhhh/a-ai/blob/cbfd0f02db27647a64516888f92cfd88305acd16/packages/subagent/subagent-contract/src/task-machine.ts) 已经定义了暂停相关状态转换。

但运行时尚未完整开放：

- pause_idle
- paused_safe
- resume
- reconciled_pause

目前前端的子线程对话暂停与正在执行的工作流暂停属于不同机制。

建议实现 Cooperative Suspension（协作式暂停）。

它意味着执行器收到暂停请求后，在安全位置主动保存状态并释放资源。

不同执行阶段采用不同策略。

| 当前执行阶段 | 暂停处理 |
| --- | --- |
| 等待模型额度 | 退出等待队列 |
| 等待上游 | 保存依赖等待条件 |
| 模型推理中 | 中止当前请求，保存有效上下文 |
| 读取文件 | 完成读取或安全取消 |
| 写入文件 | 等待提交边界并保存文件指纹 |
| 执行终端命令 | 根据命令副作用决定是否允许中断 |
| 等待用户审批 | 持久化审批意图，恢复后重新核验 |
| 验收中 | 保存已完成的核验结果 |

这是未来支持连续工作 1～2 小时的重要基础。

#### 7. 建立 Agent 共享知识库

目前已有事实、证据、引用、依赖上下文和协作消息。

建议进一步建立：

Shared Blackboard（共享黑板架构），由多个智能体读取和发布经过权限控制、版本管理的共享信息。

例如：

| 共享信息 | 来源 | 消费者 |
| --- | --- | --- |
| 项目技术栈 | 调研 Agent | 所有开发分支 |
| 数据库结构 | 后端 Agent | API、测试 Agent |
| API 契约 | 后端 Agent | 前端 Agent |
| UI 设计规范 | 前端 Agent | UI 审查 Agent |
| 测试失败记录 | 测试 Agent | 修复 Agent |
| 已确认架构决策 | 主 Agent | 所有相关分支 |

当前多个 Agent 分别读取相同文件、重复理解项目背景的情况，可以通过共享知识减少。

共享条目至少应包含：

```ts
interface SharedFact {
  key: string;
  value: unknown;
  ownerTaskId: string;
  evidenceIds: string[];
  version: number;
  verified: boolean;
  expiresAt?: number;
}
```

还需要补充访问权限、来源可信度、版本失效传播和并发更新校验。

不建议直接共享所有 Agent 的完整对话历史，否则会造成上下文污染和 Token 消耗膨胀。

#### 8. 升级智能体之间的协作通信

当前 [task-board.ts](https://github.com/cxwhhh/a-ai/blob/cbfd0f02db27647a64516888f92cfd88305acd16/packages/subagent/subagent-orchestration/src/task-board.ts) 已经具备通信、等待、频道隔离和部分循环等待检测能力。

可以继续扩展为结构化协作协议。

| 消息类型 | 用途 |
| --- | --- |
| request | 请求其他 Agent 提供信息 |
| response | 回复具体请求 |
| progress | 发布执行进度 |
| fact_published | 通知新事实已核验 |
| artifact_ready | 通知文件或产物已就绪 |
| dependency_changed | 通知上游版本变化 |
| conflict | 报告事实或方案冲突 |
| review_request | 请求独立复核 |
| handoff | 移交任务 |
| intervention_required | 请求父 Agent 或用户介入 |

进一步建议建立统一的 Wait-for Graph（等待关系图）。

目前任务依赖、协作消息、文件占用和模型容量分别由不同模块管理。

未来需要统一分析以下跨资源等待关系。

```text
Agent A 持有文件写入权，等待 Agent B 回复
Agent B 等待 Agent C 完成
Agent C 等待 Agent A 释放写入权
```

即使任务依赖图本身不存在环路，跨资源等待仍可能产生循环。

这是值得提前防范的架构风险，目前尚未通过实际压测确认这条具体路径能够触发死锁。

<a id="review-4"></a>

### 四、P1：性能与可观测性优化

#### 9. 优化模型调用与动态路由

目前已经支持按角色配置模型。

下一步可以增加 Adaptive Model Routing（自适应模型路由），根据任务难度、实时负载和历史成功率动态选择模型。

| 工作类型 | 推荐模型策略 |
| --- | --- |
| 文件信息提取 | 低延迟、低成本模型 |
| JSON 格式修复 | 轻量模型或确定性程序 |
| 项目架构分析 | 强推理模型 |
| 复杂代码实现 | 编程能力强的模型 |
| 独立代码复核 | 与实现模型相互独立的模型 |
| 上下文压缩 | 长上下文、低成本模型 |
| 复杂冲突裁决 | 高可靠推理模型 |

同时引入：

- Circuit Breaker（熔断器），连接连续失败时暂时停止分配新请求。
- Failover（故障转移），在权限与兼容性允许时切换备用模型。
- Retry Budget（重试预算），防止大量失败请求同时重试造成网关进一步拥塞。

当前 AIMD 自适应并发控制可以继续作为底层容量调节机制。

#### 10. 建立完整的多 Agent 成本与性能统计

这里发现了一个实际的评测统计缺口。

当前 [evals/run.mjs (line 188)](https://github.com/cxwhhh/a-ai/blob/cbfd0f02db27647a64516888f92cfd88305acd16/evals/run.mjs#L188) 的 measure() 主要根据主会话消息计算 Token 与调用次数。

因此你提供的真实模型评测报告中，66.5k、119.9k 等数字不能直接视为整个多 Agent 工作流的完整消耗。

建议增加以下统计维度。

| 指标 | 含义 |
| --- | --- |
| parentTokens | 父模型消耗 |
| childTokens | 全部子模型消耗 |
| maintenanceTokens | 压缩与复核消耗 |
| retryTokens | 重试消耗 |
| queueWaitMs | 本地队列等待时间 |
| firstTokenMs | 取得槽位后的首片等待时间 |
| activeExecutionMs | 实际执行耗时 |
| dependencyWaitMs | 上游依赖等待时间 |
| approvalWaitMs | 用户审批等待时间 |
| criticalPathMs | 决定工作流总时长的最长依赖路径 |
| totalCost | 整个目标的累计费用 |

其中，**Critical Path（关键路径）**是影响整个任务完成时间的最长依赖链。

优化关键路径通常比单纯增加并发数量更有价值。

#### 11. 前端增加多 Agent 工作流可视化面板

目前前端仍存在多处高频轮询。

- [SubagentConversation.tsx (line 77)](https://github.com/cxwhhh/a-ai/blob/cbfd0f02db27647a64516888f92cfd88305acd16/packages/ui/src/components/subagent/SubagentConversation.tsx#L77) 约 650ms。
- [SubagentTasks.tsx (line 74)](https://github.com/cxwhhh/a-ai/blob/cbfd0f02db27647a64516888f92cfd88305acd16/packages/ui/src/components/subagent/SubagentTasks.tsx#L74) 约 1500ms。
- [SubagentThreads.tsx (line 36)](https://github.com/cxwhhh/a-ai/blob/cbfd0f02db27647a64516888f92cfd88305acd16/packages/ui/src/components/subagent/SubagentThreads.tsx#L36) 约 1250～2200ms。

虽然已经实现工作流增量事件接口，但目前尚未形成完整的前端事件消费机制。

建议增加五个视图。

| 视图 | 展示内容 |
| --- | --- |
| DAG 依赖图 | 谁依赖谁、哪些任务可以并行 |
| Timeline 时间线 | 每个 Agent 的执行、排队和等待区间 |
| Agent Inspector | 单个智能体的任务、上下文、证据和预算 |
| Collaboration Mailbox | 智能体之间的通信记录 |
| Resource Monitor | 并发槽位、Token、成本、延迟与错误率 |

底层使用已有的 workflow_events.seq，结合 SSE（Server-Sent Events，服务器主动向客户端推送事件的通信机制），逐步降低全量轮询频率。

<a id="review-5"></a>

### 五、P2：值得拓展的高级能力

这些属于后续产品能力扩展。

| 能力 | 专业名称 | 主要价值 |
| --- | --- | --- |
| 多级智能体委派 | Hierarchical Multi-Agent | 允许主管理 Agent 将复杂子目标交给专门的协调 Agent |
| 专业化智能体 | Specialized Agents | 建立前端、后端、测试、架构、审计等专属角色 |
| 独立交叉复核 | Independent Verification | 实现者和验收者相互独立 |
| 多方案并行探索 | Parallel Hypothesis Exploration | 同时尝试不同技术方案，再根据结果选择 |
| 推测式执行 | Speculative Execution | 上游尚未完全结束时提前执行可安全开展的下游任务 |
| 工作区隔离 | Workspace Isolation | 使用 Git Worktree 等机制隔离不同代码实现分支 |
| 自动集成与冲突处理 | Automated Integration | 多分支完成后统一进行差异检查、合并与回归 |
| 长期记忆 | Persistent Memory | 复用项目知识、用户偏好和历史决策 |
| 自主失败复盘 | Failure Reflection | 总结失败原因并调整后续策略 |
| 多目标持续执行 | Persistent Goal Execution | 支持跨轮次、跨重启的长时自主工作 |

其中我尤其看好独立交叉复核、工作区隔离和自动集成。

这三项能力对 AI Coding Agent 的实际开发价值非常高。

目前多个子 Agent 虽然可以负责不同文件，但即使两个 Agent 没有写入相同文件，也可能产生接口不兼容、类型冲突、数据库字段不一致等语义冲突。

后续需要增加工作流级集成验收。

<a id="review-6"></a>

### 六、真实模型评测体系仍需加强

目前的 SR01–SR03、ST01–ST06 已经能够发现部分真实问题，但还缺少针对核心运行机制的专项评测。

例如当前 SR02 只要求至少两个子任务，尚未严格断言两个任务之间确实建立了依赖关系。ST06 也没有直接断言实际并发峰值是否遵循连接额度。

建议增加以下专项测试集。

| 编号 | 测试场景 | 验收目标 |
| --- | --- | --- |
| ST07 | 跨批次依赖 | 多次委派仍能正确复用上游 |
| ST08 | 上游部分成功 | 不相关的下游能够继续 |
| ST09 | 多 Agent 循环等待 | 正确检测并解除等待 |
| ST10 | 用户中途修改目标 | 安全取消或重新规划 |
| ST11 | 同文件竞争写入 | 不产生覆盖或丢失修改 |
| ST12 | 后台服务突然退出 | 检查点恢复且不重复写入 |
| ST13 | 模型连续超时 | 降额、熔断和受控恢复 |
| ST14 | 工作流预算耗尽 | 停止新增任务并保留已完成成果 |
| ST15 | 重复语义委派 | 识别换键、换措辞的重复任务 |
| ST16 | 多模型路由 | 验证不同角色实际使用的模型 |
| ST17 | 上游结果换版 | 正确失效和重算下游结果 |
| ST18 | 长时间自主运行 | 连续运行 60～120 分钟并完成阶段验收 |
| ST19 | 跨模块代码开发 | 前后端接口一致并通过集成测试 |
| ST20 | 大规模扇出与汇聚 | 20～40 个任务在低配额下正确调度 |

每个真实模型场景建议重复执行至少 3～5 次，统计任务成功率、延迟分布和累计消耗。

单次通过只能证明该次运行成功，无法充分反映模型行为的稳定性。

<a id="review-7"></a>

### 七、我建议的下一阶段开发路线

建议将下一阶段定义为 Multi-Agent Orchestration V3（多智能体编排架构第三阶段），作为后续设计目标。

| 阶段 | 核心工作 | 优先级 |
| --- | --- | --- |
| V3.1 | 修复评测统计缺口，完成真实模型复验 | P0 |
| V3.2 | 统一 Goal、Workflow、Task、Attempt 身份 | P0 |
| V3.3 | 实现工作流级分层预算管理 | P0 |
| V3.4 | 重构任务拆解、规划与语义去重 | P0 |
| V3.5 | 实现事实级依赖与分级验收 | P0 |
| V3.6 | 实现动态重新规划和统一等待关系检测 | P1 |
| V3.7 | 实现安全暂停、持久化恢复与后台调度 | P1 |
| V3.8 | 建立共享知识库和结构化协作协议 | P1 |
| V3.9 | 实现动态模型路由、熔断与故障转移 | P1 |
| V3.10 | 完善工作流可视化和资源监控 | P1 |
| V3.11 | 实现隔离开发、独立复核和自动集成 | P2 |
| V3.12 | 实现长时自主智能体与多级委派 | P2 |

如果让我决定下一阶段的技术重点，我会先做 V3.1～V3.5。

目前你已经解决了相当一部分执行层的稳定性问题。接下来最值得投入的是让系统具备判断任务是否值得拆解、如何分配资源、什么时候需要重新规划，以及哪些成果能够安全复用的能力。

这次仅进行了源码审查和架构分析，没有修改代码或文档，也没有重新执行测试。
