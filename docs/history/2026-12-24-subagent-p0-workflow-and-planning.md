---
title: 多 Agent 工作流 P0 规划与 S-013 设计决策（历史档案）
domain: subagent
kind: history
status: superseded
truth_source: false
superseded_by: docs/domains/subagent/SPEC.md
packages: [packages/subagent]
updated: 2026-12-24
---

# 多 Agent 工作流核心架构规划（P0）与 S-013 设计决策

> 日期：2026-12-24（基线 `feat/subagent-recovery@b7a2098`） · 所属分支：`a-ai-feat-subagent-recovery`
> 本篇由原 `subagent-11-core.md`（P0 设计部分）、`subagent-13-planning.md`（1–5 节与订单导出示例）、`reference/subagent-design.md`（目标契约与验收矩阵）及 `adr/subagent-core-v2.md`（S-013 背景、备选与约束）重构整合。
> 关联高清图件：[11-core.svg](../diagrams/subagent/11-core.svg) · [PNG](../diagrams/subagent/11-core.png)（3600 × 2520） | [13-planning.svg](../diagrams/subagent/13-planning.svg) · [PNG](../diagrams/subagent/13-planning.png)（3600 × 2520）。

![目标架构及写入边界](../diagrams/subagent/11-core.svg)

## 第一部分：核心架构设计与迁移路线（11）

## 1. 为什么需要分开

下表来自 2026-12-24 基线静态阅读。最后一列是提案。

| 当前入口 | 目前的边界 | 目标调整 |
|---|---|---|
| `packages/agent-registry/src/index.ts`、`packages/agent-core/agent/src/runtime-types.ts` | AgentRegistry 以会话 ID 缓存主实例，Agent.openRun 独占当前会话运行权 | 保留主实例。子执行器按执行尝试绑定，不得再次申请同一会话的主运行权 |
| `packages/scheduler/src/index.ts` | Scheduler.acquire 取得 AgentRun，ScheduledRun 持有取消、SSE 回放和订阅 | 保留现有 Scheduler。新增 TaskScheduler 负责工作流节点，浏览器断连不释放执行权 |
| `subagent-orchestration/src/orchestrator.ts` | registerAssignments 每批生成 workflowId，跨批依赖通过父轮 TaskBoard 引用。queueAfter 等 finished，launch 负责信号和运行表 | 目标 ID 跨批稳定，batchId 仅关联一次提交。工作流接受显式附加，调度仅消费提交后的图 |
| `subagent-recovery/src/ownership-claim.ts` | 手动重试创建新行，后台接管沿用原行。subagent_tasks.id 承载多重语义 | 用稳定 taskId 关联交付物，独立 attemptId 标识一次执行。恢复不重写既有尝试 |
| `subagent-child/src/child-runner.ts` | 执行器处理模型、审批和验收，还会直接 settleTask | 执行器报告事件、证据和候选，状态转换由同一处提交 |
| `subagent-orchestration/src/task-board.ts` | 父轮持有等待条件、消息、阶段快照和事件游标，进程结束后内存索引失效 | 降为父轮查询与订阅视图。可恢复条件、输入版本及决策记录归工作流 |

表内省略的路径前缀为 `packages/subagent/`。第一阶段保持单 Host、SQLite、现有工具权限和主会话模型。所有新名称均为目标接口。

## 2. 组件如何协作

| 目标组件 | 唯一职责和入口 | 不能做的事 |
|---|---|---|
| SubagentOrchestrator | 保留兼容门面。把 startPlan、replan、cancel、recoverTasks 和查询转换成命令或读取投影 | 不再保存等待链、决定重试或直接修改终态 |
| Planner 与 PlanCompiler | 主模型提出交付物、输入和验收，编译器解析真实 ID、权限及预算，给出计划或带位置的拒绝原因 | 不启动执行器，不依据模型文本扩大授权 |
| WorkflowEngine | 接受有版本的计划及补丁，计算依赖、输出归属、失效范围、最终交付条件 | 不占用模型额度等待终态 |
| TaskMachine 与 WorkflowStore | 纯函数判定合法转换，Store 在一个事务内提交快照、尝试、预算和事件 | 不在事务中调用模型、文件、网络或用户审批 |
| TaskScheduler | 监听已提交事件，索引就绪节点，公平选择下一次工作并请求条件领取 | 不自行解释业务验收，不持久化 Promise |
| AgentRuntime | 创建或唤醒子实例，绑定尝试和作用域，驱动现有 child-runner，完成后释放 | 不改变图，不给自己创建无限子任务 |
| ResultVerifier | 复用 assessResult、dependencyIssue、文件哈希和验证回执，返回带版本的核验结论 | 不允许模型自行宣告通过 |
| TaskBoard 与事件投影 | 订阅工作流事件，提供父轮等待、问题打断、兼容回执和界面快照 | 订阅消失不影响持久任务状态 |

### 主 Agent 和子 Agent 的生命周期

主实例继续沿用 `idle → running → idle` 及 `closing → disposed`。一条 AgentRun 可接续多轮。主会话是否空闲与工作流是否完成分别判断。子 Agent 的逻辑身份属于工作流中的角色绑定，复用角色配置或同一任务已授权的检查点。禁止跨任务复用可变聊天记录、信箱、审批或写锁。

| 子实例阶段 | 进入 | 离开 |
|---|---|---|
| allocating | TaskScheduler 成功领取一次尝试，按当前身份、角色和工具交集创建作用域 | 成功进入 executing，初始化失败上报失败并清理 |
| executing | 获取可运行步骤，按需请求模型或调用既有工具 | 可等待、提交候选或响应停止 |
| parked | 释放模型槽并记录明确唤醒条件。能保存安全检查点时释放执行上下文，保留逻辑绑定 | 唤醒时复核 attemptId 与权限。同一进程续步不新增尝试。丢失进程时关闭原尝试 |
| closing → disposed | 终态、暂停确认、失效、取消或宿主关闭 | 撤销监听和计时器，归还持有的资源，移除该实例自己的映射。逻辑任务及历史仍可查询 |

执行器是 Node.js 中的异步工作。同一事件循环的 Promise 回调可交错运行，CPU 密集同步逻辑仍会阻塞。模型流和文件 I/O 分别借助网络与系统 I/O。只有现有工具自身需要时才会使用子进程或容器。保留 tools、CLI、沙箱及其审批实现。

## 3. 一次运行的完整路径

1. 父轮给出目标和交付约束。首次提交由服务端分配 workflowId，返回图版本、稳定 taskId 和原工具回执。后续轮次必须明确引用同一工作流并通过归属校验。仅相同用户和会话不足以自动合并两个目标。
2. PlanCompiler 在事务外展开引用、核对权限与文件范围。事务内复查目标版本和去重键，整体保存图、依赖和预算。根节点成为 ready，其他节点 pending。事务回滚时无节点启动。
3. TaskScheduler 从 ready 中挑选资源可满足的节点。先按用户和会话公平轮转，再按关键路径、优先级和等待提升排序，同分按入队顺序。不得为等模型的下一步预占另一个模型槽。写目标按规范路径一次全取，失败时释放本次预留并改选其他就绪项。
4. 条件领取提交后创建实例。读取当前输入版本，调用模型时复用 ChildCapacity 的请求额度，流结束在 finally 归还。主模型和子模型额度继续分开。工具等待、审批、消息和重试退避不持有模型槽。原有工具配额保持现状。
5. 子实例写检查点，上报问题、阶段输出或候选。父轮可以订阅任意终态、首次成功、数量阈值或事件。事件仅触发重读，验收成功的已提交输出才能满足正式依赖。父轮提出临时等待不会改动任务图。
6. 核验结果连同输入版本交给 TaskMachine。事务内确认版本仍相同后提交输出、推进相关后继并结算消耗。后继较多时将待评估工作写入事务事件，调度领取前仍复查全部依赖。最终目标的验收者只读取当前计划中正式接受的输出。
7. 只有交付条件成立才能把工作流标记完成。普通 async 在原父轮收尾前处理未交付分支。background 需显式授权和独立期限，移交后由 Host 驱动。等待用户的后台工作只形成可领取通知，不自行开新主模型轮次。

### 谁负责唤醒

| 事件 | 唤醒对象 | 必须再检查 |
|---|---|---|
| 输出发布、验收、撤销或换版 | 引用该输出的下游节点和订阅者 | 正式或临时、生产者、输出版本、计划版本 |
| 请求配额归还、写锁释放 | 同一资源队列中可满足条件的节点或续步 | 全部额度、任务版本、路径归属和截止时间 |
| 问题、答复、用户审批 | 当前父轮或指定等待签名 | 会话、目标、原问题或审批 ID、当前尝试、是否已被消费 |
| 到达退避时间、超时、取消 | 精确的任务和当前尝试 | 等待版本、停止意图、已确认副作用 |
| Host 重启 | 有恢复资格的后台工作流 | 当前身份、授权、输入版本、剩余预算和历史写入 |

TaskScheduler 只在提交、资源释放、信箱通知、最近到期时间和启动恢复时工作。每轮把到达的相同任务 ID 合并，批量重读后让出事件循环。没有可运行工作时不调用模型、也不空转。就绪索引与计时器均可从数据库重建。

## 4. 一致性与故障恢复

**写入顺序**  先查命令去重记录，再按所有者和操作范围做条件更新。改图检查计划版本，领取检查计划与任务版本，续步及终态检查当前任务版本、活动尝试、执行代次和受影响的输入绑定。把任务、尝试、输出引用、预算和事件一起提交，提交后才通知。重复命令取回原回执。不同内容复用同一去重键返回冲突。迟到事件只留诊断信息，不能覆盖新尝试或重复扣款。

- **读写竞争**  保留现有 WriteLockCoordinator 与主轮共用的路径规范化、文件与目录互斥。先在计划内验证同路径写者有全序，跨工作流由 Host 统一排队。首次实施仍保留现有排队写保护，切换到领取时加锁前必须证明父轮及其他计划不能绕过预留。对已修改文件的等待保留保护，无法确认清理时隔离路径并要求核验。
- **外部副作用**  事务无法覆盖外部命令。执行前持久记录意图，结束后记录已有检查点和验证结果。落盘后、回执前崩溃时冻结相关任务与写路径，交给已有核验路径。无可靠完成证据时不可自动再执行。保留所有已知写入记录，取消不会撤销实际文件。
- **消息与等待**  先读快照及序号，登记订阅后补读更高序号并重算条件。事件可重复，消费效果幂等。保留 subagent_mail 的端点和问题唯一性。将任务依赖、必要的消息等待、写锁占用放在同一等待图检查，审批与用户等待有截止时间。父轮只等下游时，上游问题仍能打断等待。具体规则见状态机。
- **崩溃恢复**  先收回旧执行代次，标记未结束尝试 interrupted。还原写保护和待核验范围后才开放新写入。重读项目规则、模型及权限。只有已移交、仍在期限内、无外部不确定性且允许续跑的任务可进入新尝试。接管上限沿用当前三次，计入原预算。旧审批作废，重新审批。聊天历史和普通 async 中断只提供显式恢复，不自动发起新轮。
- **可观测性**  每次决策保留工作流、节点、尝试、执行者、版本、等待原因和触发事件。分别统计就绪排队、模型流、审批、协作和核验耗时。运行数、模型请求数和未完成交付数分别展示。事件只含必要引用，沿用当前会话权限、删除与保留策略。

## 5. 迁移顺序及停止条件

| 阶段 | 交付范围 | 切换前必须证明 |
|---|---|---|
| P0 设计 | 本文、状态表、任务编译示例、[设计决策](./2026-12-24-subagent-p0-workflow-and-planning.md) | 主路径可达、终态不可回流，示例依赖、写入、验收覆盖可复查。验证范围见下文 |
| P1 旁路推演 | 新建纯转换函数及事件映射，旧路径仍是唯一执行者 | 用同一批事件对比状态，记录无法推断的细分阶段，绝不启动第二个执行器 |
| P2 单工作流试点 | 新建表和兼容投影，只允许新建只读流程选择新引擎 | 原有工具配对、取消、重启、降额和单槽事件唤醒回归。未通过则关闭新建入口 |
| P3 受控写入与后台 | 迁移锁、独立审批、写入核验、恢复和版本依赖 | 强制退出、审批丢失、外部改文件、重复事件、删边破坏写序均有反例测试 |
| P4 收敛 | 旧工作流排空后移除门面中的业务状态写入，保留历史读取 | 每个 workflowId 有且只有一个引擎。新旧 HTTP、会话与工具回执契约验证一致 |

回退时只关闭新流程准入。已启动的流程由原引擎安全收尾或进入受控中断，不把未确认写入交给另一引擎执行。旧数据保留原 ID，不推测缺失的等待原因。大范围数据库迁移、多 Host 租约、业务工具改写和 UI 重做不属于本次设计变更。

## 6. 本次设计校验的范围

从 Markdown 中提取目标 TypeScript 声明、状态白名单和订单导出样例，使用临时脚本校验。结果仅适用于 2026-12-24 的提案，未接入业务运行时。

| 项目 | 检查结果 |
|---|---|
| 类型片段 | TypeScript 严格模式检查通过，仅包含提案的类型声明 |
| 转换关系 | 12 个状态，36 条规则展开为 63 个来源与事件组合。起点可达所有状态，四个终态无出边，非终态存在通往终态的路径 |
| 事件序列 | 12 条合法轨迹、7 个非法转换断言通过，涵盖退避暂停、换版、停止竞争和执行器丢失等路径 |
| 六任务样例 | 8 条边，7 组输入可用性判断通过。环、同文件并行写、阶段写入、重复输出、未知来源、缺少交付共 6 个错误样例被识别 |

以上只检查图结构和示例事件次序。守卫条件、竞态、审批、磁盘一致性和真实模型质量仍需实施后按[验收矩阵](./2026-12-24-subagent-p0-workflow-and-planning.md)验证。

---

## 第二部分：S-013 架构决策记录

## 决策背景

当前编排器已经能异步派发、等待部分结果和接管后台分支。一个 running 值仍可能对应模型排队、等待审批、工具执行或等待最终输入。当前任务记录中的重试和接管也使用了不同的身份策略。跨批增补时，目标的完整交付清单不在单个持久对象上，难以统一回答哪些任务还能继续、谁负责唤醒以及何时可以交付。

## 备选与建议

| 选择 | 预期收益 | 代价与判断 |
|---|---|---|
| 在原 status 里继续加入所有等待、资源及错误组合 | 早期变动小 | 客户端、数据库 CHECK、恢复和调度共享同一组合枚举，难以表达任务仍可继续但本次尝试已结束 |
| **工作流持有版本图，任务与执行尝试分离，状态机统一写入** | 交付责任稳定，重试可追踪。复用现有工具执行与单 Host 资源控制 | 需要新持久结构、兼容投影和迁移期验证。建议优先采用 |
| 每个子 Agent 独立进程并引入外部队列 | 有助于分离故障域与横向扩展 | 需要跨进程租约、资源计量、文件锁和权限委派。当前先解决任务语义，保留未来替换执行器的接口 |

## 拟采用的约束

1. **一个工作流追踪一个明确目标**。允许多批提交，跨轮附加要求显式 ID 与授权。主模型仅提出分工，编译器核对交付覆盖、权限、预算和图约束。
2. **任务有稳定 ID，每次执行有独立代次**。模型返回结束不是验收事件。只读阶段推导可以丢弃，外部效果必须核验。暂停需要安全点，停止请求与停止确认分别记录。
3. **调度与观察分开**。保留现有会话 Scheduler 和 AgentRegistry。TaskScheduler 按受影响的节点增量调度。父模型等待策略独立于下游准入策略。任务和消息均可唤醒父轮，不允许占用模型额度空等。
4. **同一工作流只有一个写入引擎**。先旁路检查，随后对新只读流程试点，再验证写入与后台恢复。新表保存快照、版本和事件，恢复以可核对的记录为准。回退时停止新准入，保留原引擎收尾。

## 评审时优先确认

- 允许部分交付应当由目标显式声明，默认所有必需项通过。单个任务的部分结果只作为证据保留。
- 子 Agent 可提出追加工作请求，第一版只由主规划入口提交图补丁，避免递归委派绕开预算和权限。
- 没有明确后台授权时，父轮结束仍是交付边界。已移交的后台流程在需要人决策时保存待办，等待用户回到会话。

[架构与迁移](./2026-12-24-subagent-p0-workflow-and-planning.md) · [状态与守卫](./2026-12-24-subagent-state-machine-spec.md) · [规划示例](./2026-12-24-subagent-p0-workflow-and-planning.md) · [验收矩阵](./2026-12-24-subagent-p0-workflow-and-planning.md)

---

## 第三部分：从用户目标到任务图（13）

> P0 目标设计。基线 `b7a2098`，2026-12-24（日本）。[核心架构](./2026-12-24-subagent-p0-workflow-and-planning.md) · [状态机](./2026-12-24-subagent-state-machine-spec.md) · [契约与验收](./2026-12-24-subagent-p0-workflow-and-planning.md)

2026-12-25 · `7b764b5` 加本地修改。实际 PlanCompiler 解析现有 assignments、dependsOn、dependsOnIds、startWhen、fallbackKey 和写入声明，保留原协议上限与校验。工作流引擎在登记时检查具体授权和预算。下文六节点示例供规划讨论。任意输入分组、自动从自然语言生成任务图和跨批统一版本补丁没有作为新工具字段接入。first_success 和 quorum 仍是父轮等待方式。

**先从最终验收倒推需要的输出，再根据缺少的输入连边，最后分配执行能力。** 任务数、同时能运行的任务数和当前在线 Agent 数是三个不同的量。一个目标可以有六项交付，只开两个模型槽，某些时刻一个槽都不占。

![订单导出示例的正式依赖和阶段依赖](../diagrams/subagent/13-planning.svg)

## 1. 是否拆分

| 看到的工作 | 规划决定 | 原因 |
|---|---|---|
| 回答一个问题、读取单份材料、同一文件内修复并复测 | 主 Agent 直接完成 | 不产生额外分工和汇合成本 |
| 修改、运行验证、按失败日志修正同一交付物 | 一项任务中的多个 step | 共用上下文、写入责任和验收，不拆成反复互等的 Agent |
| 分析不同来源、独立可核验、权限不同的材料 | 独立只读任务 | 只向下游传所需的证据引用，可同时推进 |
| 两项改动共享同一文件或不可隔离的工作区 | 合并责任，确需接力时增加正式先后关系 | 写入不能依赖碰巧的完成顺序 |
| 同一结论需要交叉复核 | 两项独立证据和一项裁决 | 两个来源各有证据键，最终结论只有一个负责人 |
| 已有正式上游产物，另一个分支只需其阶段信息做准备 | 明确阶段输入，只读提前计算 | 暂缓提交，避免把临时推导写入文件或传播给后继 |
| 缺少必要授权、无法定义验收或不存在合规工具 | 返回明确缺口 | 不派发无法执行的分支，不让模型猜权限 |

任务必须能回答四个问题。它单独交付什么，最少需要哪些材料，谁可以验收，失败后哪项用户要求会受影响。答不清楚时先澄清目标或合并任务。分工数量随输出变化，不预设一个需求必须配置规划、开发、测试等固定人数。

## 2. 编译计划

主模型提供可修改的提案。服务端编译器根据项目实际权限、模型预算和已提交输出生成可执行图。模型不能填写内部执行器 ID、实际路径授权、数据库状态或审批结论。

| 顺序 | 编译动作 | 失败时反馈 |
|---|---|---|
| 1 | 将用户要求分为必需、可选、禁止三类。为每项必需要求定义验收证据和最终负责人。决定直接处理或委派 | 缺少验收条件时返回未覆盖的要求 |
| 2 | 从最终交付反向展开输入。已有且可读的材料作为外部引用。缺失输入由唯一生产任务补足。删除无法通向任何目标、备用或验证项的任务 | 报告重复责任、缺失生产者、无效材料或孤立节点 |
| 3 | 合并同一写集合和验证循环。将只因叙述顺序而存在的依赖列为候选删除项。正式输入、审核独立性和写入顺序不可自动放松 | 无法确定共享写入先后时拒绝并列出相关路径 |
| 4 | 按目标选择 research、analysis、implementation、review 等角色。核实角色能力、授权工具、材料指纹和最小读写范围。同级需共同频道和相同可见范围 | 能力缺失返回字段位置，不提升权限，不自动切换成高权限角色 |
| 5 | 把必需输入、阶段订阅、替代来源和写序编成有向图。先做拓扑检查，再对每个合法替代方案检查写序、输出类型、环和权限 | 返回具体冲突边、闭环或不兼容的输出 |
| 6 | 预留最终验收与合成预算，按交付成本分配各任务上限。保留可用并发维度，给阻塞较多必要后继的工作较高优先级 | 预算不足先裁撤可选项，再申请调整范围，禁止静默删掉必需项 |
| 7 | 在单事务中按 owner、workflowId、planRevision、commandId 复查并提交。返回 taskKey 到 taskId 的映射和初始状态 | 同一命令重复提交返回原映射。版本冲突返回现行版本和差异，不启动半批任务 |

**预算约束**  对 token、工具次数和尝试次数分别记账。工作流可分配额等于总额减已结算消耗、在途预留和最终合成预留。领取前预留，完成按实际消耗结算并返还未用部分。重试和阶段重算只使用剩余额度。崩溃后尚不能核对的预留先冻结。父轮原有预算继续生效，取可用额度的较小者。工作流期限采用绝对时间，暂停、改图和恢复均不延长。

## 3. 输入、汇合和等待的区别

| 条件 | 可以开始工作 | 可以发布正式结论 |
|---|---|---|
| all | 所有指定输出通过验收 | 每个引用仍是本计划允许的正式版本 |
| first_success | 候选中首个通过验收的等价输出 | 事务固定获选版本，其余来源不可覆盖。完成先后按提交序号裁决 |
| quorum(k) | 至少 k 个不同合格来源，并满足指定的独立来源规则 | 固定所选来源和证据，结果冲突时按明确裁决规则处理，不凭数量自动认定事实 |
| stage | 单一上游声明的阶段事实或文件已核验，消费者只读 | 上游通过正式验收且版本一致，或按正式版本重算成功 |
| order | 前序写者已结算、清理并释放写保护 | 当前写者重新验证基线和结果，前序失败需先核对磁盘 |

同一节点的不同输入组必须全部满足。一个组若“已成功数 + 剩余可行来源数”小于要求，立即进入备用、重规划或阻塞。阶段边参与判环，不能再串联第二条临时边。first_success 与 quorum 仅对可以独立替代的只读输入开放，不能用于跳过强制验收或写入先后。

**父模型的 wait(any) 只决定何时把控制权交回父轮。** 失败也能唤醒它。图里的 first_success 才能决定下游能否启动。一次快速失败不能把未验收数据送给后继。选中赢家后，只有没有其他消费者、没有副作用且策略允许的剩余分支才能取消。

## 4. 贯穿示例

用户要求给订单页增加 CSV 导出，遵循已有字段权限，提供接口、页面入口和验证依据。示例路径是虚构的业务项目路径，不指向本仓库实际文件。下面是设计输入样本，不是当前 delegate_tasks 的参数。展示目标、任务与依赖的最小切片，实际准入还需应用宿主授权、角色预算和材料解析。

<!-- plan:start -->
```json
{
  "goal": "订单页可按现有权限导出 CSV，并可核对交付",
  "requirements": ["contract", "privacy", "cases", "server", "page", "review"],
  "external": ["orders-api", "access-policy", "orders-page"],
  "tasks": [
    {"key":"A","role":"analysis","materials":["orders-api"],"inputs":[],"output":"contract","check":"列出参数、返回列和失败响应，注明来源","writes":[]},
    {"key":"B","role":"review","materials":["access-policy"],"inputs":[],"output":"privacy","check":"列出必排除的敏感列及权限依据","writes":[]},
    {"key":"C","role":"analysis","materials":[],"inputs":[{"kind":"stage","from":"A","output":"contract"}],"output":"cases","check":"覆盖空数据、异常响应和特殊字符，绑定最终契约版本","writes":[]},
    {"key":"D","role":"implementation","materials":["orders-api"],"inputs":[{"kind":"all","from":"A","output":"contract"},{"kind":"all","from":"B","output":"privacy"}],"output":"server","check":"交付后端变更与越权列排除的验证回执","writes":["server/orders-export.ts"]},
    {"key":"E","role":"implementation","materials":["orders-page"],"inputs":[{"kind":"all","from":"A","output":"contract"}],"output":"page","check":"交付入口、下载和失败反馈，附页面验证回执","writes":["web/orders-page.ts"]},
    {"key":"F","role":"review","materials":[],"inputs":[{"kind":"all","from":"B","output":"privacy"},{"kind":"all","from":"C","output":"cases"},{"kind":"all","from":"D","output":"server"},{"kind":"all","from":"E","output":"page"}],"output":"review","check":"逐项核对权限、契约、产物版本及既有测试回执，对缺项拒绝通过","writes":[]}
  ],
  "delivery": ["contract", "privacy", "cases", "server", "page", "review"]
}
```
<!-- plan:end -->

B 负责服务端字段过滤策略，页面只发请求和下载文件，不解析或展示导出列，所以 E 无需等 B。若用户新增字段选择界面，必须补上 B → E。C 提前准备只读用例，D 和 E 在各自权限下执行修改及验证。F 只读复核证据，若必须运行集成测试，另设具备既有执行权限的验证节点或交由主轮执行，禁止擅自提升 review 权限。

### 同一张图在不同时刻的决策

| 发生的事实 | 调度动作 | 向父轮展示 |
|---|---|---|
| 已提交，假设有两个模型槽 | A、B 并发，C、D、E、F 为 pending | 2 项可执行，4 项等输入 |
| A 发布阶段契约 v1 并释放模型槽，B 仍在运行 | C 可开始。D、E 都不能写 | C 按 v1 计算，暂不可交付 |
| C 给出候选，A 未验收 | C 等 final_input，模型槽可归还 A | 1 项候选待核验 |
| A 最终接受 v2，B 未结束 | C 旧尝试 superseded，按 v2 重算。E 可领取。D 仍等 B | 变更只影响引用 v1 的消费者 |
| B 正式通过，E 仍在进行 | D 输入齐备，若模型槽满则 ready 排队。B 释放额度后参与公平调度 | 既可继续询问某一项，也可等首个结果 |
| D 在审批处挂起，E 完成 | 独立审批只唤醒 D。审批期间不占模型槽，写入目标仍受保护 | 父轮获知具体审批与责任方 |
| C、D、E 全部通过，B 的证据仍有效 | F 开始独立复核 | 仅交接正式版本及必要证据 |
| F 通过且无遗留执行者 | 主轮用已预留预算汇总，工作流完成 | 每个需求都能追到产物和验收回执 |

### 并行关系的反例

- **B 失败**  D 无法执行。已通过的 A 和无关的 E 不重跑。可追加只读证据来源 B2，让新计划把 D、F 的 privacy 输入统一改绑到已准入的 B2。禁止直接删除权限检查。若没有替代来源，列出受阻交付。
- **E 已经写入后新增字段选择**  不能给运行中或已完成的 E 直接补边。先核验真实写入，保留旧版 E，创建 E2 依赖 B 和 E 的正式结果，按同路径串行接力。F 若尚未领取则重绑到 E2，已通过的复核另建 F2。已写文件不自动回滚。
- **只有一个模型槽**  A 已发布阶段结果但尚未最终验收时，C 可在 A 的模型请求结束后计算。C 等最终版本必须释放模型槽。若 A 持锁且等待 C 提供必须写同一文件才能生成的答复，等待图会拒绝该闭环。
- **重复提交或迟到回执**  同一 commandId 不能产生第二组写入任务。调度器处理已过期 planRevision 的 ready 通知时必须重新读取当前图，旧执行代次的完成事件不能覆盖新版本。

## 5. 动态重规划

补丁绑定 baseRevision 与 commandId，允许增加任务、调整未领取节点的输入、替换未领取说明、选择预先准入的备用来源、明确舍弃可选分支。保持相同交付与权限的文案调整可以沿用 taskId。改变交付含义、授权范围或已开始执行的契约必须创建新节点，保留 replaces 关系。

提交前对整张候选图重查覆盖、引用、写序、预算和环。通过后只有反向索引命中的消费者才重新求值。无关执行中的任务继续使用原有绑定，按 taskVersion 和输入版本核对结果，不因另一个节点的 planRevision 变化而全图作废。若连续补丁没有改变缺口或无法提供新增证据，停止自动规划并向用户展示可决策的冲突。

---

## 第四部分：多 Agent 目标契约与验收矩阵

> 设计提案，2026-12-24（日本），基线 `b7a2098`。下列结构用于评审，2026-12-25 已接入其中的运行路径，实际字段见当前数据字典，客户端仍用原投影。[当前数据字典](./2026-12-02-subagent-v1-api-baseline.md) · [目标状态表](./2026-12-24-subagent-state-machine-spec.md) · [目标任务图](./2026-12-24-subagent-p0-workflow-and-planning.md)

## 身份和持久化

| 名称 | 分配者与范围 | 何时改变 |
|---|---|---|
| sessionId、runId、inputId | 当前会话与父轮，继续由主服务生成 | 新轮或新输入产生新来源记录，不能作为后台工作流主键 |
| workflowId | WorkflowStore 为获准的目标分配 | 同目标追加、换执行者、重试不变，另开目标才新建 |
| batchId、parentCallId | 一次提交和配对的父工具调用 | 新调用产生新值，幂等重放复用原映射 |
| planRevision | 工作流内单调递增，从 1 开始 | 整批补丁提交成功才增加 |
| taskId、taskKey | 服务端稳定 ID 与工作流内可读键 | 重试保留，改变交付责任新建 ID 与键，保留 replaces |
| taskVersion | 单任务的并发版本，从 1 开始 | 接受状态或调度条件变化后递增，用于抵挡过期领取 |
| attemptId、epoch | 领取时创建新尝试及单调增加的任务执行代次 | 重试或进程接管增加，正常等待唤醒保持 |
| outputId、version | 工作流内唯一输出槽及其单调版本 | 内容或证据绑定改变发布新版本，旧版本只读 |
| waitId、seq | 一次等待的唯一令牌，工作流事件的连续提交序号 | 重新等待生成新令牌。工作流序号与 SSE 帧和 TaskBoard 游标独立 |

### 拟议 TypeScript 结构

所有对象为普通结构，无继承。字段默认必填，带问号的字段缺省表示尚无该值。绝对时间均为毫秒。示例使用字符串 ID，跨模块传入时由运行时校验归属和类型。

```ts
type WorkflowState = "draft" | "active" | "pausing" | "paused" | "stopping"
  | "succeeded" | "partial" | "failed" | "cancelled"
type TaskState = "pending" | "ready" | "active" | "waiting" | "verifying"
  | "blocked" | "paused" | "stopping" | "succeeded" | "failed" | "cancelled" | "skipped"
type AttemptState = "leased" | "executing" | "waiting" | "verifying" | "stopping"
  | "succeeded" | "partial" | "failed" | "timed-out" | "cancelled" | "interrupted"
  | "superseded" | "paused"
type StopIntent = "pause" | "cancel" | "timeout" | "replan"
type Budget = { tokens: number, toolCalls: number, attempts: number }
type Owner = { userId: string, sessionId: string }
type Workflow = {
  id: string, owner: Owner, state: WorkflowState, goal: string, planRevision: number, stopIntent?: "cancel" | "timeout",
  lifetime: "turn" | "background", handedOffAt?: number, deadline: number,
  limit: Budget, used: Budget, reserved: Budget, synthesisReserve: Budget,
  required: string[], allowPartial: boolean, seq: number
}
type OutputRef = { taskId: string, outputId: string, version: number, digest: string }
type InputGroup =
  | { kind: "all" | "first_success", outputs: string[] }
  | { kind: "quorum", outputs: string[], count: number, independenceKey: string }
  | { kind: "stage", output: string, mode: "fact" | "artifact" }
  | { kind: "order", predecessor: string }
type TaskSpec = {
  key: string, purpose: string, role: "research" | "analysis" | "implementation" | "review",
  materials: string[], inputs: InputGroup[], outputs: string[], acceptance: string[],
  tools: string[], writePaths: string[], priority: 0 | 1 | 2 | 3, limit: Budget,
  scopeFingerprint: string, replaces?: string
}
type Wait =
  | { id: string, kind: "retry_backoff", retryAt: number, expiresAt: number }
  | { id: string, kind: "capacity" | "write_lock" | "approval" | "message" | "user_input" | "final_input",
      target: string, attemptId: string, resume: "active" | "verifying", expiresAt: number }
type Task = {
  id: string, workflowId: string, spec: TaskSpec, state: TaskState, taskVersion: number,
  epoch: number, activeAttemptId?: string, wait?: Wait, blocker?: string, stopIntent?: StopIntent,
  queuedAt?: number, retryAt?: number, used: Budget, deadline: number
}
type Attempt = {
  id: string, taskId: string, epoch: number, executor: string, state: AttemptState,
  planRevision: number, claimedTaskVersion: number, inputs: OutputRef[], checkpointRef?: string, startedAt: number,
  endedAt?: number, phase?: "initializing" | "model" | "tool" | "verify", used: Budget
}
type Output = OutputRef & {
  attemptId: string, state: "provisional" | "accepted" | "invalidated",
  evidenceRefs: string[], contentRef: string
}
type Command = {
  id: string, owner: Owner, workflowId: string, expectedRevision: number, fingerprint: string
}
type TaskEvent = {
  workflowId: string, taskId: string, taskVersion: number, seq: number,
  attemptId?: string, epoch?: number, waitId?: string, commandId: string,
  kind: string, at: number, detailRef?: string
}
```

- **Workflow**  服务端从已授权提交生成，draft 尚无正式 revision，使用 0。used、reserved、seq 初始为零，allowPartial 默认 false。只有背景授权生效才写 handedOffAt。required 引用必需输出。WorkflowStore 独占持久写入。
- **TaskSpec**  编译器把示例中的 key、output、check、writes 和具名输入转换为实际引用和数组。输出 ID 必须能解析到当前版本的唯一生产者。stage 的 mode 由已验证的输出类型确定。priority 缺省 0，写范围和工具缺省空，不能依赖空列表扩大权限。角色预算取授权上限、工作流余量和显式上限的交集。工作说明、必要材料、验收及允许的工具描述才进入子模型。
- **Task**  pending 初始 epoch 为 0。TaskMachine 管理状态、阻塞、停止意图和重试时间。wait 只在 waiting 存在，退避时不允许 activeAttemptId。ready 的资源短缺由运行时索引推导。结束时清空活动引用，保留历史、来源和已耗预算。
- **Attempt、Output**  claim 时冻结任务版本对应的输入和授权。claimedTaskVersion 仅作领取审计，每次续步使用最新 taskVersion，按尝试累积实际消耗。旧尝试关闭后只读。候选引用不进入正式消费者。阶段内容与最终内容相同才可沿用版本，变更须重新核对内容与证据。外部文件在交接时再核对磁盘，digest 不替代读权限。
- **事件**  kind 在状态表白名单内，观测事件使用独立类别，不得触发状态变更。at 使用服务端时钟。commandId 与请求指纹联合检查。执行器事件要求 attemptId 与 epoch，唤醒还要求 waitId。客户端只拿授权展示字段和回放游标，不拿可伪造身份的内部令牌。

### 存储和所有权

| 目标表或索引 | 键及约束 | 消费方式 |
|---|---|---|
| workflows、workflow_plans | workflowId 主键，计划唯一键 (workflowId, planRevision)，持有 owner、预算、来源批次和交付要求 | 计划快照不可修改，工作流指向当前版本 |
| workflow_tasks、workflow_inputs | taskId 主键，(workflowId, taskKey) 唯一。按生产者和输出建立反向索引 | 保存当前快照。输入随计划版本切换，不能引用其他会话 |
| workflow_attempts | attemptId 主键，(taskId, epoch) 唯一，按 endedAt 为空建活动尝试唯一索引 | claim 与关闭尝试均和 Task 同一事务，检查点只归当前代次 |
| workflow_outputs | (workflowId, outputId, version) 唯一，记录生产者和尝试 | 模型得到允许读取的正文、引用和证据，不能按路径跨域读取 |
| workflow_events、workflow_commands | (workflowId, seq) 和 (workflowId, commandId) 各自唯一 | 事务内登记变更和去重回执，提交后通知。事件缺口回读快照 |
| 旧 subagent_tasks、subagent_mail | 历史行和外键保持。由 workflow_legacy_ids 记录稳定 taskId 和兼容行 ID 的关联 | 现有信件外键指向 subagent_tasks。新引擎为每个任务建立稳定兼容行，在同一事务内更新兼容投影，后续尝试记录在 workflow_attempts。旧扫描器须排除由新引擎托管的兼容行 |

新表以工作流为归属根，访问时关联 sessions.user_id。删除会话时按现有规则级联，长期事件压缩必须保留快照基线、有效去重键与未确认写入。数据库只存可重建信息。Promise、AbortController、Timer、模型流、审批回调和订阅集合由当前进程创建，在成功、取消和异常路径释放。不可把网络连接、密钥或系统路径放进事件载荷。

## 接口与交付顺序

以下路径是候选模块位置，均相对 `packages/subagent/`。先在现有功能目录内拆分职责，独立模块另建时配套直属 src 和 test。

| 候选文件 | 输入 → 输出 | 调用与失败行为 |
|---|---|---|
| subagent-contract/src/task-machine.ts | reduce(task, event, facts) → 下一快照及待提交效果或拒绝原因 | 同步纯函数。传入事实含当前时刻和资源核验结果，不读数据库、不启动计时器 |
| subagent-orchestration/src/plan-compiler.ts | compile(goal, draft, grants, previous) → 已解析图或带字段位置的错误集合 | 材料读取异步，图检查同步。拒绝整批时不启动子任务 |
| subagent-orchestration/src/workflow-engine.ts | submit、patch、evaluate → 计划版本、任务映射、就绪变化和缺口 | 校验归属并调用 Store，冲突要求重读。只通知受影响后继 |
| subagent-orchestration/src/task-scheduler.ts | wake(event)、pump() → 可领取候选和续步 | 同步选取，异步运行。冲突释放预留，资源不足登记下一唤醒源 |
| subagent-recovery/src/workflow-store.ts | commit(command, expected, change) → 回执和事件序号 | 同步事务，版本比较、预算和去重一起更新。返回后才能触发外部动作 |
| subagent-child/src/agent-runtime.ts | execute(attempt, scope, signal) → 异步阶段事件、证据和候选 | 复用原模型和业务工具。异常、终止时撤销监听并清理当前代次 |
| subagent-orchestration/src/result-verifier.ts | verify(candidate, bindings, checks) → 接受、补证、换版或拒绝 | 文件读取在事务外。提交时复查绑定版本，对不确定外部写入要求人工核验 |

## 实施验收矩阵

下表保留原验收标准。2026-12-25，基于 `7b764b5` 加工作区变更，已用自动化用例覆盖重复派发、唯一活动尝试与旧版本拒绝、取消竞争、并发容量、阶段换版、审批重建、写后中断、进程重启、旧投影修复和跨用户隔离。暂停退避目前仅作纯状态机测试。未验证多 Host 竞争、任意等待条件混合成图或全量生产迁移。验证入口见[测试索引](./2026-12-02-subagent-v1-api-baseline.md)。

| 场景 | 必须观察到的结果 |
|---|---|
| 相同输入重复派发、同键异参 | 前者读原 ID，后者拒绝，预算和写入均不重复 |
| 两个调度者同时领取 | 唯一活动尝试，输方释放全部预留 |
| 取消和成功先后交错、暂停升级取消 | 第一个有效提交决定终态，过期事件不能回流 |
| 单模型槽、父等 C、C 等 A、A 提问 | 释放模型槽，打断父等待，答复只消费一次 |
| A 持锁等 B，B 必须写 A 的路径 | 拒绝闭环，返回具体等待链，不靠超时碰运气 |
| first_success 与 quorum 出现快失败 | 快失败可唤醒观察者，不满足成功条件。无解立即报告 |
| 临时事实换版或文件被外部替换 | 只读消费者重算或阻塞，正式后继拿不到旧候选 |
| 计划变化而无关节点仍运行 | 未受影响的有效尝试可以结算，旧图中的过期领取失败 |
| 暂停退避、恢复、超期、预算不足 | 退避与期限均保留，重试不刷新额度 |
| 事务提交后通知前崩溃 | 重建索引并补读事件，同一输出只提交一次 |
| 写入后回执前崩溃、丢失审批 | 隔离目标、复核磁盘、审批重新发起，无盲目重放 |
| 旧任务、旧信件、跨用户引用、新旧引擎回退 | 历史可读，拒绝越权，每个工作流只有一个执行引擎 |
