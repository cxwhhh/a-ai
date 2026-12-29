---
title: Subagent V1 架构总览与 S-001~S-010 决策（历史档案）
domain: subagent
kind: history
status: superseded
truth_source: false
superseded_by: docs/domains/subagent/SPEC.md
packages: [packages/subagent]
updated: 2026-12-02
---

# Subagent 架构总览与基础核心决策（S-001 至 S-010）

> 日期：2026-12-02（源码基线 `f1b2dd3` 及后续 2026-12-24/25/28 总览演进摘要） · 所属分支：`a-ai-feat-subagent-recovery`
> 本篇由原 `docs/architecture/subagent.md`、`docs/adr/subagent-design-notes.md`（S-001~S-010 与验证建议）与 `docs/guides/subagent-guide.md`（基础导读）重构整合。
> 关联高清图件：[00-overview.svg](../diagrams/subagent/00-overview.svg) · [00-overview.png](../diagrams/subagent/00-overview.png)（3600 × 4324）。

## 一、架构总览与模块分层

> 2026-12-24（日本） · `feat/subagent-recovery` · `adfd6e1` 加本轮工作区修改。异步协作见[图 09](../diagrams/subagent/09-async-delegation.svg)。历史行号与外链保留原提交基线。


![模块总览](../diagrams/subagent/00-overview.svg)

2026-12-24 起，旧图中的批量收齐路径对应默认 `dispatch=all`。`async` 先登记，父模型通过管理工具收取结果。`background` 独立计时，跨轮写入需要显式声明并通过既有审批。具体执行与限制见[编排分章](./2026-12-24-subagent-async-delegation-and-recovery.md)。

2026-12-25 · `7b764b5` 加本地修改。新任务经过 [WorkflowEngine](./2026-12-25-subagent-workflow-rollout-and-slow-gateway.md)、[TaskMachine](./2026-12-24-subagent-state-machine-spec.md) 和 [PlanCompiler](./2026-12-24-subagent-p0-workflow-and-planning.md)。[图 14](../diagrams/subagent/14-runtime.svg) 展示已接入路径，图 11 至 13 仍为目标设计。

> 2026-12-28（日本） · `feat/subagent-recovery` · `c286e8f` 加工作区修改（V2 模型驱动重构已实施）。以下历史章节保留演进记录，现行实现以本说明及各分章末尾「2026-12-28 · V2 同步说明」为准：
> - 静态 4 角色分类器、`research` 重复入口、`agent_signal`、`channel`、`feedbackTo`、`startWhen`、`fallbackKey`、`requiredFactKeys`、`background` 守护模式及 `DelegatedLookups` 已移除。
> - 权限收敛为 `access: "readonly" | "workspace"`，按 `ToolMeta.effect` 自动继承父工具（并显式开放 `todo_write`）。
> - 父工具面收敛为 3 个正交工具：`delegate_tasks`（`dispatch: "all" | "async"`）、`manage_agents`（`status` / `wait` / `cancel` / `send`）、`recover_subagent_tasks`。
> - 支持真实非 `.md` 交付（`create_artifact` / `deploy_app` 接入真实 `emitArtifact` 与 `projectId`）与 16,000 字符自由摘要。
> - 全局默认自动开启多智能体协同，移除前端开关与服务端 409 门控；主/子面板共用 `ModelPicker.tsx` 实现 1:1 模型+思考强度路由；主/子对话 `Trace` 均支持「思考展开按钮 → 任务规划清单卡 → 详细思考过程」三层布局。

## 1. 模块分层与边界

| 模块 | 核心责任 | 不承担的职责 |
|---|---|---|
| `src/subagent.ts` | 统一导出 | 不启动任务 |
| orchestration | 准入、计划、登记、运行项、依赖、写锁、回执 | 不实现模型 token stream 的逐片处理 |
| contract | 契约、预算、进度、验收 | 不决定工作区路径的真实授权 |
| guardrails | 能力交集、上下文边界、循环防护 | 不是操作系统隔离机制 |
| child | 单任务 Prompt、执行循环、工具、维护、结算 | 不负责整批任务准入 |
| recovery | 所有权、数据库投影、检查点、恢复核验 | 不恢复原进程的 Promise 或 V8 栈 |

概念上的依赖方向：编排器调用契约、护栏、child、recovery；child 消费契约、护栏和 recovery 提供的接口，借助 `DelegatedLookupClaimer`/`PendingApprovalStore` 不反向依赖编排器。recovery 使用 contract 的状态/验收规则。图中的流程箭头不等同完整 TypeScript import DAG。

## 2. 四层对象生命周期

| 层级 | 对象 | 边界 |
|---|---|---|
| Host | SubagentOrchestrator 继承 WorkflowEngine | bootstrap 创建，引擎持有 running/pendingApprovals/writeLocks，关闭时 abort+等待 |
| 父轮 | ParentDelegation | 父轮 runAgent 创建；共享 deadline、查询和事实归属 |
| 子尝试 | TaskRecord / RunningTask | TaskRecord 可持久化；RunningTask 仅进程内 |
| 子步骤 | ChatMessage / ToolCall / Evidence | 模型请求、工具回执及证据 ID；预算逐步消耗 |

独立子任务可以没有 ParentDelegation。逻辑线程不是 OS thread；续聊/恢复创建新尝试，不能继续旧 Promise。

## 3. 主路径

```mermaid
flowchart TD
 A[父 Agent ToolCall] --> B[runSubagentTool]
 B --> C[start / startPlan / recoverTasks]
 C --> D[registerAssignments / prepare]
 D --> E[registerTask + write lock precheck]
 E --> F{有未完成的上游?}
 F -->|无| G[launch]
 F -->|有| H[queueAfter]
 H -->|依赖验收通过或阶段输入可用| G
 H -->|主来源失败且允许替代| V[切换备用来源]
 V --> H
 P -->|调整排队计划| H
 T[Host 启动] --> R[restoreBackground]
 R -->|重新准入及领取| F
 H -->|失败或取消| I[settleTask]
 G --> J[runSubagentTask / runSteps]
 J --> K[model stream / scoped tools]
 K --> J
 J --> S{阶段版本核对}
 S -->|有新版本且预算足够| J
 S -->|常规结算或标记阻塞| I
 I -->|默认 all 或同步恢复| L[collectSettlements]
 C -->|async / background| N[返回初始任务 ID]
 N --> O[父模型继续工作]
 O --> P[manage_agents]
 P --> Q[TaskBoard.inspect]
 I -->|异步句柄| Q
 Q -->|状态与条件结果| O
 L --> M[delegationReceipt / formatTaskResult]
```

图中 `start` 无 parent 时直接事务登记，`recoverTasks` 有自己的事务及复用逻辑；不能把三个入口都理解成必经 registerAssignments。

## 4. 文档导航

| 文档 | 图 |
|---|---|
| [01 入口和协议](./2026-12-24-subagent-async-delegation-and-recovery.md) | [SVG](../diagrams/subagent/01-entry.svg) |
| [02 编排和并发](./2026-12-24-subagent-async-delegation-and-recovery.md) | [SVG](../diagrams/subagent/02-orchestration.svg) |
| [03 契约与结果](./2026-12-24-subagent-async-delegation-and-recovery.md) | [SVG](../diagrams/subagent/03-contract.svg) |
| [04 权限和上下文](./2026-12-13-subagent-guardrails-v1.md) | [SVG](../diagrams/subagent/04-guardrails.svg) |
| [05 执行引擎](./2026-12-24-subagent-async-delegation-and-recovery.md) | [SVG](../diagrams/subagent/05-child.svg) |
| [06 存储与恢复](./2026-12-24-subagent-async-delegation-and-recovery.md) | [SVG](../diagrams/subagent/06-recovery.svg) |
| [数据字典](./2026-12-02-subagent-v1-api-baseline.md) | [对象关系 SVG](../diagrams/subagent/07-data-model.svg) |
| [函数索引](./2026-12-02-subagent-v1-api-baseline.md) | — |
| [设计决策记录](./2026-12-02-subagent-v1-overview.md) | — |

---

## 二、基础核心架构决策（S-001 至 S-010，源码反向整理）

> 源码基线：`feat/subagent-recovery` · `f1b2dd3851311171dab35f1ef6bb667ade3ba3c4` · 2026-12-02（JST）。静态源码阅读，未执行项目测试。

这些 ADR 风格条目根据当前实现归纳，不宣称是作者当时的原始决策记录。每项列出可观察行为、合理推断的理由及需要验证的边界；未修改源码。

| ID | 当前实现 / 依据 | 设计收益（分析） | 代价 / 需验证 |
|---|---|---|---|
| S-001 | 门面导出，5 个子模块；src/subagent.ts | 稳定公共入口、内部职责拆分 | 非安全边界，需检查跨模块依赖 |
| S-002 | Host 编排器 + 每任务 Promise；orchestrator.ts, runtime-types.ts | 复用服务、低成本 I/O 并发 | 共享内存、同步阻塞、模型限流 |
| S-003 | 登记事务 + fingerprint/dedupe_key；prepare/registerTask | 整批同成同败、避免重复执行 | 兼容默认值与权限变化；不等同外部副作用 exactly-once |
| S-004 | DAG 验收后释放依赖；delegation-policy/dependency-context | 明确分工输入，避免错误级联 | 阻塞传播；排队保留写目标 |
| S-005 | 精确文件能力、同会话双向写锁；capability-scope/write-lock | 降低并发覆写和权限扩大 | 跨会话/跨进程/外部修改不由内存锁覆盖 |
| S-006 | 明确引用 + 原文回读；context-boundary | 降低无关上下文、证据可追溯 | 节选不完整、token 估算和复核并非绝对正确 |
| S-007 | 独立预算、idle 与总时限；role-budget/progress-blockers | 约束消耗、避免长时间无进展 | 取消协作式；不能抢占同步计算 |
| S-008 | 写入前指纹 + 当前磁盘核验 + 新尝试；ownership-claim/write-verification | 崩溃后保留已做工作，拒绝不确定覆盖 | 不是真正文件回滚；哈希核验有 TOCTOU 边界 |
| S-009 | 实时完成通知、最终顺序稳定；delegation-inbox | UI 及时、工具协议顺序一致 | 回调异常和未结算任务可能影响整批等待 |
| S-010 | batchStatus 与工具 status 分离；tool-adapter | 部分结果不丢失 | 父模型需理解 partial/缺失事实，不把 ok 等同全部完成 |

## 后续验证建议（非已确认缺陷）

检查大批量 DAG 的并发上限与模型限流；测试 callback 抛错与 finished 拒绝；测试多会话共享文件、外部修改、不同 executor 同时活跃的部署场景；检查预算默认值与显式上限一致性；检查恢复核验到写入的时序窗口；验证取消后沙箱子进程和网络连接清理。先读对应测试再提出修改，不把静态推测标记为已复现 Bug。

---

## 三、开发者导读与文档维护原则

> 当前实现基线为 `feat/subagent-recovery@7b764b5` 加 2026-12-25 工作区改动。旧版外链指向对应历史源码。

## 多 Agent 工作流

从[运行路径图 14](../diagrams/subagent/14-runtime.svg)和[实施边界](./2026-12-25-subagent-workflow-rollout-and-slow-gateway.md)开始。新建任务默认使用工作流状态机，已有任务保留原登记方式。下列章节同时保留 12 月 24 日的设计目标，尚未开放的接口以实施边界为准。

1. [核心架构与迁移](./2026-12-24-subagent-p0-workflow-and-planning.md) 分开工作流、任务、尝试和执行实例。
2. [任务状态机](./2026-12-24-subagent-state-machine-spec.md) 规定何时可运行、由谁唤醒、暂停与取消何时生效。
3. [任务拆解](./2026-12-24-subagent-p0-workflow-and-planning.md) 从一项订单导出需求推导六个任务和八条依赖。
4. [契约与验收矩阵](./2026-12-24-subagent-p0-workflow-and-planning.md) 和 [S-013 设计取舍](./2026-12-24-subagent-p0-workflow-and-planning.md) 给出落地边界。

## 当前实现

最新异步派发、容量管理、通信与后台执行见[编排分章](./2026-12-24-subagent-async-delegation-and-recovery.md)和[图 09](../diagrams/subagent/09-async-delegation.svg)、[图 10](../diagrams/subagent/10-workflow.svg)。

## 阅读与使用

- [架构总览与分章导航](./2026-12-02-subagent-v1-overview.md)：先理解边界，再逐模块读源码。
- [字段数据字典](./2026-12-02-subagent-v1-api-baseline.md)：查询接口、类型、必填性、来源、消费、状态生命周期。
- [函数索引](./2026-12-02-subagent-v1-api-baseline.md)覆盖 24 个实现文件及新增入口。
- [测试文件导航](./2026-12-02-subagent-v1-api-baseline.md)覆盖 18 个文件及本次受控回归。
- [设计决策记录](./2026-12-02-subagent-v1-overview.md)：记录当前实现、设计收益与待验证边界。
- [高清架构图目录](../diagrams/subagent/)：SVG 矢量与 PNG 高清图。

## 文档维护

以源码 TypeScript interface/type 和测试为事实源。类型或状态变化时，检查字段文档、图、消费方及持久化兼容性。不要将 Markdown 作为另一套独立 Schema；可在后续明确授权后接入 TypeDoc 自动生成 API 文档。本次没有安装工具或新增 CI。

范围：`packages/subagent/` 5 个功能子模块及统一门面；外部 Agent Loop/Runtime/SQLite/Sandbox/LLM 只作为必要接口与运行边界。静态阅读不是运行验证。设计动机为根据当前实现归纳的分析，不冒充历史 ADR。
