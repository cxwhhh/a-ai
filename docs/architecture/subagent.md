# Subagent 架构总览

> 2026-12-24（日本） · `feat/subagent-recovery` · `adfd6e1` 加本轮工作区修改。异步协作见[图 09](../diagrams/subagent/09-async-delegation.svg)。历史行号与外链保留原提交基线。


![模块总览](../diagrams/subagent/00-overview.svg)

2026-12-24 起，旧图中的批量收齐路径对应默认 `dispatch=all`。`async` 先登记，父模型通过管理工具收取结果。`background` 独立计时，跨轮写入需要显式声明并通过既有审批。具体执行与限制见[编排分章](subagent-02-orchestration.md)。

2026-12-25 · `7b764b5` 加本地修改。新任务经过 [WorkflowEngine](subagent-11-core.md#runtime)、[TaskMachine](subagent-12-state.md) 和 [PlanCompiler](subagent-13-planning.md)。[图 14](../diagrams/subagent/14-runtime.svg) 展示已接入路径，图 11 至 13 仍为目标设计。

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
| [01 入口和协议](subagent-01-entry.md) | [SVG](../diagrams/subagent/01-entry.svg) |
| [02 编排和并发](subagent-02-orchestration.md) | [SVG](../diagrams/subagent/02-orchestration.svg) |
| [03 契约与结果](subagent-03-contract.md) | [SVG](../diagrams/subagent/03-contract.svg) |
| [04 权限和上下文](subagent-04-guardrails.md) | [SVG](../diagrams/subagent/04-guardrails.svg) |
| [05 执行引擎](subagent-05-child.md) | [SVG](../diagrams/subagent/05-child.svg) |
| [06 存储与恢复](subagent-06-recovery.md) | [SVG](../diagrams/subagent/06-recovery.svg) |
| [数据字典](../reference/subagent.md) | [对象关系 SVG](../diagrams/subagent/07-data-model.svg) |
| [函数索引](../reference/subagent-functions.md) | — |
| [设计决策记录](../adr/subagent-design-notes.md) | — |
