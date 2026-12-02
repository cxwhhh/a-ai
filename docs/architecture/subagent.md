# Subagent 架构总览

> 源码基线：`feat/subagent-recovery` · `f1b2dd3851311171dab35f1ef6bb667ade3ba3c4` · 2026-12-02（JST）。静态源码阅读，未执行项目测试。


![模块总览](../diagrams/subagent/00-overview.svg)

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
| Host | SubagentOrchestrator | bootstrap 创建，持有 running/pendingApprovals/writeLocks，关闭时 abort+等待 |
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
 H -->|依赖验收通过| G
 H -->|失败或取消| I[settleTask]
 G --> J[runSubagentTask / runSteps]
 J --> K[model stream / scoped tools]
 K --> J
 J --> I
 I --> L[collectSettlements]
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
