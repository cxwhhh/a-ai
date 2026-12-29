---
title: Subagent 与项目工作线程工程规范
domain: subagent
kind: spec
status: current
truth_source: true
packages: [packages/subagent, packages/runtime]
updated: 2026-12-29
---

# Subagent 与项目工作线程工程规范

## 1. 职责边界、非目标与现状/目标区分

- **核心职责**：
  1. 多 Agent 统一门面与父工具适配器（`delegate_tasks`、`manage_agents`、`recover_subagent_tasks`）。
  2. 模型驱动极简权限（`access: "readonly" | "workspace"`）、项目内「总控台 + 一等公民独立工作线程 + 二级受限派生」双轨运行隔离。
  3. 12 态工作流纯状态机、DAG 计划编译、静态批次与运行期动态双向写锁、AIMD 连接级容量限流。
  4. 单子 Agent 执行循环、维护压缩、检查点节流、SQLite 所有权与安全恢复（含 `external_effect` 人工核对）。
  5. Host 启动装配与重启后后台任务安全移交（`packages/runtime/src/`）。
- **进程与线程边界**：每个 Subagent 与「工作线程」均是同一 Node.js Host 进程内的逻辑异步对象（Promise + 事件循环交错），**不是 OS 线程或 Worker Thread**；只有沙箱命令/Python 会派生独立子进程或容器。
- **非目标 / 未实现目标态**：`packages/subagent` 物理拆分为独立 Subagent 包与独立项目线程包、以及普通对话彻底移除线程相关共享底层逻辑仍处目标设计态，权威定义见 [RFC-0004](../../rfcs/RFC-0004-subagent-vs-project-thread-split.md)；多 Host 进程分布式锁与跨进程恢复不在当前支持范围内。

## 2. 文件级源码地图（完整 30 + 3 个源文件）

| 源码路径 | 所属层 | 核心导出 / 职责 |
| --- | --- | --- |
| `packages/subagent/src/subagent.ts` | 门面 | 统一导出 3 个父工具规格、`SubagentOrchestrator`、`delegationService`、`runSubagentTool` 与公共类型 |
| `packages/subagent/subagent-contract/src/task-machine.ts` | 契约 | `transitions`、`transitionNotes`（36 规则说明，驱动 `_generated/subagent-transitions.md`）、`TaskMachine`、`compareProjection` |
| `packages/subagent/subagent-contract/src/task-contract.ts` | 契约 | `DELEGATE_SPEC`、`parseTaskContract()`（`allowCommandApproval` 仅对控制台开放，不暴露给 LLM）、`TaskContract` |
| `packages/subagent/subagent-contract/src/role-budget.ts` | 契约 | `SubagentAccess`（`readonly`/`workspace`）、`budgetLimits()`、`TokenBudget` |
| `packages/subagent/subagent-contract/src/progress-blockers.ts` | 契约 | 9 态兼容枚举 `TaskStatus`、`TaskWatchdog`（`firstTokenTimeoutMs` / `idleTimeoutMs`）、`emptyProgress()`、`waitForCleanup()` |
| `packages/subagent/subagent-contract/src/result-contract.ts` | 契约 | `TaskResult`（最高 16,000 字符自由摘要 + `artifactIds`）、`assessResult()` |
| `packages/subagent/subagent-orchestration/src/orchestrator.ts` | 编排 | `SubagentOrchestrator extends WorkflowEngine` 对外兼容类 |
| `packages/subagent/subagent-orchestration/src/workflow-engine.ts` | 编排 | `running`、`pendingApprovals`、`writeLocks`、`accepting`；`prepare`（含 `parentScope` 子集校验与项目可写续聊）、`registerAssignments`、`admit`、`recoverTasks`、`reconcileWriteReview` |
| `packages/subagent/subagent-orchestration/src/task-scheduler.ts` | 编排 | `launch()`（绑定 `Lease`、定时器、容量、角色路由、一级工作线程局部 `childParent` 与 `drainDelegations`）、`queueAfter()` |
| `packages/subagent/subagent-orchestration/src/plan-compiler.ts` | 编排 | `parseDelegationPlan()`、`PlanCompiler.compile()`（DAG 拓扑校验、环与未知依赖拒绝） |
| `packages/subagent/subagent-orchestration/src/delegation-policy.ts` | 编排 | `ParentDelegation`（父轮生命周期、看板绑定、关闭/移交）、`workSignature()` |
| `packages/subagent/subagent-orchestration/src/delegation-inbox.ts` | 编排 | `collectSettlements()`（实时完成通知与按输入顺序稳定收齐） |
| `packages/subagent/subagent-orchestration/src/dependency-context.ts` | 编排 | `dependencyIssue()`、`withDependencyContext()` 上游验收与输入投影 |
| `packages/subagent/subagent-orchestration/src/write-lock.ts` | 编排 | `WriteLockCoordinator`（`pathKey`、`trackParentWrite`、`checkBatchWrites`、`acquireChildWrite` 动态锁 + 沿 `parentTaskId` 豁免祖先静态锁） |
| `packages/subagent/subagent-orchestration/src/capacity.ts` | 编排 | `ChildCapacity`（全球/用户/会话/连接四维限流、公平轮转、AIMD 动态降额/恢复、`withStreamTimeout`） |
| `packages/subagent/subagent-orchestration/src/task-board.ts` | 编排 | `TaskBoard`（父轮异步句柄、等待订阅 `until`/`inspect`/`drain`、游标） |
| `packages/subagent/subagent-orchestration/src/tool-adapter.ts` | 编排 | `delegationService()`、`runSubagentTool()`（分发 `delegate_tasks`/`manage_agents`/`recover_subagent_tasks`） |
| `packages/subagent/subagent-orchestration/src/shadow.ts` | 编排 | `observeShadow()` 旁路投影对比诊断 |
| `packages/subagent/subagent-guardrails/src/capability-scope.ts` | 护栏 | `capabilityScope()`（按 `ToolMeta.effect` 自动继承、放行 `todo_write`、项目工作线程放通终端与 `load_tools`、`depth` 限制） |
| `packages/subagent/subagent-guardrails/src/context-boundary.ts` | 护栏 | `selectContext()`、`boundedContext()`、`readEvidence()`（按任务 `excerpts` 码点回读） |
| `packages/subagent/subagent-guardrails/src/loop-guard.ts` | 护栏 | `StreamRepetition` 尾部重复检测、`ToolRepetition` 连续重复工具拦截 |
| `packages/subagent/subagent-child/src/child-runner.ts` | 执行 | `runSubagentTask()`、`runSteps()`、`runCall()`、`drainDelegations()`、单次异步思考摘要、指数退避重试与结算 |
| `packages/subagent/subagent-child/src/child-prompt.ts` | 执行 | 构建初始消息与真实产物引导（含项目工作线程可写续聊提示） |
| `packages/subagent/subagent-child/src/scoped-tool-executor.ts` | 执行 | `executeScopedTool()`（参数校验、读写范围/敏感路径、`isolatedCommand`/`isolatedPython`、动态写锁、`documentExcerpt`） |
| `packages/subagent/subagent-child/src/child-maintenance.ts` | 执行 | `compactChildHistory()`（有界历史压缩） |
| `packages/subagent/subagent-recovery/src/ownership-claim.ts` | 恢复 | 模块级 worker UUID、`registerTask`、`startQueuedTask`、`checkpointTask`、`settleTask`、`listSubagentThreads`、`getSubagentCommandApproval`/`setSubagentCommandApproval`、`checkGoalBudget`、`pendingWriteReviews` |
| `packages/subagent/subagent-recovery/src/workflow-store.ts` | 恢复 | `enroll`、`claimQueued`、`revisePlan`、`finishWorkflow`、`interruptWorkflow`、`reclaimWorkflow`、`beginRetryBackoff`、`pruneWorkflowHistory`、`inspectWorkflowTasks`、`readWorkflowEvents` |
| `packages/subagent/subagent-recovery/src/write-verification.ts` | 恢复 | `verifyTaskWrites()`、`canSafelyRecoverWrites()` 磁盘哈希基线核验 |
| `packages/subagent/subagent-recovery/src/mail.ts` | 恢复 | `postLetter()`、`receiveLetter()`、`mailHistory()` 持久信件表 |
| `packages/subagent/subagent-recovery/src/runtime-types.ts` | 恢复 | `ResearchContext`、`RunningTask`、`MAX_TOOL_RECEIPT_CHARS` |
| `packages/runtime/src/bootstrap.ts` | 宿主 | Cordis `Context` 装配 7 大服务插件并执行 `restoreBackground` |
| `packages/runtime/src/background.ts` | 宿主 | `backgroundContext()` 重启后台任务重装配（保留独立 `trace`，审批收紧为 `"ask"`） |
| `packages/runtime/src/agent-plugins.ts` | 宿主 | 内置 Agent 插件注册表 |

## 3. 架构拓扑与端到端流程图

### 图 1 · 双轨隔离与 5 子模块分层架构总图

```mermaid
flowchart TB
  subgraph Entry["Stage I · 双轨业务入口"]
    NORM["普通对话 (!projectId)\nSubagent (默认 readonly · depth=0)"]
    PROJ["项目总控台 (Boolean(projectId))\n纯调度 · 零直写 · 默认 workspace"]
    T_API["HTTP /api/sessions/:id/agent/subagents\n(非项目 POST/PATCH/DELETE → 403)"]
  end

  subgraph Facade["Stage II · 门面与编排层 (subagent-orchestration)"]
    TA["tool-adapter.ts\n(delegate_tasks / manage_agents / recover)"]
    WE["WorkflowEngine\n(prepare · parentScope 子集校验 · admit)"]
    PC["PlanCompiler\n(DAG 拓扑 / 判环)"]
    TS["TaskScheduler\n(launch · queueAfter · childParent)"]
    WL["WriteLockCoordinator\n(静态批次 + 动态锁 + 祖先豁免)"]
    CAP["ChildCapacity\n(4 维限流 · AIMD 降额/恢复)"]
  end

  subgraph Core["Stage III · 契约、护栏与单子执行"]
    TM["subagent-contract\nTaskMachine (12 态 · 36 规则)"]
    GR["subagent-guardrails\ncapabilityScope · contextBoundary · loopGuard"]
    CR["subagent-child\nchild-runner · scoped-tool-executor"]
  end

  subgraph Store["Stage IV · 持久化与恢复 (subagent-recovery)"]
    OC["ownership-claim.ts\n(subagent_tasks 兼容投影)"]
    WS["workflow-store.ts\n(workflow_* 新表 · 同事务提交)"]
    WV["write-verification.ts\n(写前/期望 SHA-256 核验)"]
  end

  NORM --> TA
  PROJ --> TA
  T_API -->|项目会话 POST 注入 projectWorker=true| WE
  TA --> WE
  WE --> PC
  WE --> WL
  WE --> WS
  WE --> OC
  WE --> TS
  TS --> CAP
  TS --> CR
  CR --> GR
  CR -.一级线程 (depth=0) 按需二级派生.-> TA
  CR --> WV
  WS --> TM
  CR --> OC
  CR --> WS

  classDef src fill:#475569,color:#fff
  classDef core fill:#4F46E5,color:#fff
  classDef gate fill:#D97706,color:#fff
  classDef run fill:#0D9488,color:#fff
  classDef data fill:#7C3AED,color:#fff
  class NORM,PROJ,T_API src
  class TA,WE,PC,TS core
  class WL,CAP,TM,GR gate
  class CR run
  class OC,WS,WV data
  style Entry stroke-dasharray:5 3
  style Facade stroke-dasharray:5 3
  style Core stroke-dasharray:5 3
  style Store stroke-dasharray:5 3
```

### 图 2 · 项目工作线程派发、写锁、限流、二级派生与结算时序图

```mermaid
sequenceDiagram
  autonumber
  participant P as 项目总控台 (agent-loop)
  participant WE as WorkflowEngine
  participant WL as WriteLockCoordinator
  participant DB as SQLite (同库同步事务)
  participant TS as TaskScheduler & Capacity
  participant W1 as 一级工作线程 (depth=0)
  participant S2 as 二级 Subagent (depth=1)

  P->>WE: delegate_tasks(tasks, dispatch="all"|"async")
  WE->>WE: PlanCompiler 判环 + prepare() 指纹/权限/预算校验
  WE->>WL: checkBatchWrites() (核对父写占位/活跃任务/同批DAG序)
  WE->>DB: 单事务提交 subagent_tasks + workflow_* (失败整批回滚)
  DB-->>WE: created=true / 409 指纹或预算冲突
  WE->>TS: 按拓扑顺序 launch() / queueAfter()
  TS->>TS: 为 W1 注入 childParent、parentTaskId、parentScope、drainDelegations
  TS->>CAP: acquire() 等待四维容量槽位 (拿到槽位后才起算请求超时!)
  CAP-->>W1: 分配模型流额度
  opt W1 执行写入工具
    W1->>WL: acquireChildWrite(path) (运行期动态互斥)
  end
  opt W1 遇到复杂子问题按需二级派生
    W1->>WE: runDelegation (携带 parentTaskId + parentScope)
    WE->>WE: 严禁 readonly 派生 workspace; writeScope/readScope/hosts 严格子集
    WE->>WL: 豁免直系祖先静态 writePaths (防自死锁，保留动态锁与平级互斥)
    WE->>S2: 执行 (maxDepth=1，禁止再向下派生!)
    S2-->>W1: 返回结果 + writtenPaths + artifactIds
  end
  W1->>W1: 完成前幂等执行 drainDelegations() 补收未等待的二级异步任务
  alt 二级异步存在未完成项
    W1->>DB: 记录 unresolved 并降级为 partial
  else 全部完成
    W1->>DB: settleTask() + finishWorkflow() (携带 Lease 与 epoch 校验)
  end
  TS->>TS: finally: 先 await childParent.close() 再释放 running & 动态写锁
  TS-->>P: collectSettlements / TaskBoard 通知 (含汇总 artifactIds)
```

### 图 3 · TaskMachine 12 态核心流转与异常恢复图

```mermaid
stateDiagram-v2
  [*] --> pending: enroll
  pending --> ready: inputs_ready
  ready --> pending: inputs_lost
  pending --> blocked: impossible
  ready --> blocked: impossible
  ready --> active: claim (epoch++)
  active --> waiting: park (capacity/approval/message)
  waiting --> active: resume_step
  active --> verifying: candidate
  verifying --> waiting: park (final_input)
  waiting --> verifying: resume_check
  verifying --> active: repair
  verifying --> succeeded: accepted
  active --> waiting: retryable (退避无尝试)
  waiting --> pending: retry_due
  active --> stopping: stop (pause/cancel/timeout/replan)
  waiting --> stopping: stop
  verifying --> stopping: stop
  stopping --> paused: paused_safe
  stopping --> cancelled: cancelled_safe
  stopping --> failed: timed_out_safe
  stopping --> skipped: replaced_safe
  stopping --> blocked: cleanup_uncertain (external_effect)
  blocked --> cancelled: reconciled_cancel (人工核对)
  blocked --> paused: reconciled_pause (人工核对)
  blocked --> failed: abandoned (人工核对)
  blocked --> pending: resolved (无 stopIntent)
  active --> pending: owner_lost_safe
  active --> blocked: owner_lost_risky
  succeeded --> [*]
  failed --> [*]
  cancelled --> [*]
  skipped --> [*]
```

## 4. 端到端调用链逐阶段拆解

- **准入与登记（同步事务）**：`admitDelegation` → `PlanCompiler.compile` → 在**同一同步 SQLite 事务**内依次执行 `settleInterrupted`、拓扑序 `prepare`、`parent.validate`、`checkBatchWrites`、`checkGoalBudget`、`enroll`；任一分支失败整批回滚，绝不启动前半批。
- **启动与排队（异步微任务）**：提交后 `TaskScheduler.launch` 同步创建 `stop`、`AbortSignal.any`、总超时 `Timer`（`unref`）、`TaskWatchdog`、`ChildChat`，再异步调用 `runSubagentTask`；有上游依赖的节点经 `queueAfter` 订阅 `finished` Promise，待上游满足后校验 `revision` 并领取。
- **模型流与动态审批（异步 I/O）**：`ChildCapacity.bind` 通过 `WeakSet` 标记防重复包装，仅在 `acquire` 拿到配额槽位后才启动 `AbortSignal.timeout`；审批等待期间暂停空闲看门狗（`TaskWatchdog`），总期限持续计时。
- **结算与释放（同步 SQLite + 异步清理）**：`settleTask` 强制核对当前 `executor`、`Lease`（`attemptId` + `epoch`）与 `queued/running` 状态，防迟到回调覆盖终态；一级工作线程 `finally` 先 `await childParent.close()` 再移出 `running` Map 并释放所有动态写锁。

## 5. 运行期内存对象、并发锁、取消信号与定时器生命周期

| 运行对象 | 持有者 | 生命周期与并发控制 |
| --- | --- | --- |
| `running: Map<string, RunningTask>` | `WorkflowEngine` | 启动写入，结算/异常 `finally` 中仅当值仍是自身句柄时删除（防误删新代次） |
| `activeWriteLocks` | `RunningTask` | 保存 `acquireChildWrite` 返回的幂等释放函数，任务结束/取消统一释放 |
| `parentWrites`（exact/tree 引用计数） | `WriteLockCoordinator` | 主轮写前占位，同会话双向互斥；按 `pathKey` 规范化比较 |
| `ChildCapacity.used / queue / pressure` | 编排器单例 | 默认 `global=24, user=16, session=10, provider=6, commands=2`；AIMD 收到 2 次连续慢首片（>30s）/429/503/504/中断折半（最低 1），连续 4 次正常快流加 1 |
| `TaskWatchdog` | `launch()` 局部变量 | 跟踪 `firstTokenTimeoutMs`（默认 `90s`）与 `idleTimeoutMs`（默认 `45s`）；审批/等待容量时暂停空闲时钟 |
| `childParent`（`ParentDelegation`） | 仅项目一级工作线程 | `finally` 中 `close()` 中止并等待全部二级派生收敛 |

## 6. 失败路径、崩溃恢复、幂等性与安全边界

- **幂等冲突（409）**：`registerTask` 使用 `ON CONFLICT(session_id, dedupe_key) DO NOTHING`；命中旧记录后比对 `fingerprint`、`assignment.objective` 与 `assignment.key`，不一致直接返 409。
- **瞬时故障指数退避**：`child-runner.ts` 对 `429/500/502/503/504`、`ModelStreamInterrupted` 及断连错误在尚无工具调用且未超时前最多退避重试 2 次（`500ms` 起步、封顶 `4000ms`）；先 `checkpoint()` 再 `beginRetryBackoff` 迁入 `waiting(retryAt)`，睡醒后 `resumeAfterBackoff` 递增 `epoch` 领取新 `Lease`。
- **外部副作用隔离与人工核对**：`external_effect` 中断且磁盘内容与预期/写前哈希不符时，保留写锁禁止覆盖；用户核对后经 `PATCH /api/sessions/:id/agent/subagents?taskId=... { acknowledgeWrites: true }` 调用 `reconcileWriteReview` 走 `reconciled_cancel` 或 `abandoned` 解锁。
- **权限防自我提权**：`TaskContract.commandApproval` 仅在 `parseTaskContract(..., { allowCommandApproval: true })`（用户控制台/HTTP 路由）下允许写入，**不暴露于 LLM ToolSpec**；运行期通过 `resolveCommandApproval` 按「线程覆盖 → 会话覆盖 → 全局设置」动态生效。

## 7. 关键环境变量、默认值与设计取舍

- `A_SUBAGENT_ENGINE`：默认 `workflow`（可选 `readonly` / `shadow` / `legacy`）；切回 `legacy` 只关闭新准入，禁止新旧二进制同时操作同一业务库。
- `A_SUBAGENT_GOAL_{TASKS,TOKENS,STEPS,TOOL_CALLS}`：可选正整数，按 `goalId` 在同一 SQLite 事务内整笔预留与超额 409 回滚。
- **设计取舍**：V2 放弃强制 JSON 事实核对与静态 4 角色白名单，换取 0 分类 403、自由自然摘要（16,000 字符）与真实 HTML/应用产物交付；代价是不再程序化强校每条引用字面。

## 8. 已知坑、验证命令与关联文档

- **已知坑**：`WriteLockCoordinator` 仅协调单 Host 进程、同会话内的并发写；无法阻挡跨会话或外部程序直接改盘，实际写入依赖写前哈希二次校验。
- **已知坑**：`database` 的 `running` 行包含「正在等待模型配额槽位」的尝试，不能用 SQL 行数推算实际在途 LLM HTTP 连接数。
- **验证命令**：
  - `node --experimental-strip-types --test packages/subagent/subagent-contract/test/*.test.mjs`
  - `node --experimental-strip-types --test packages/subagent/test/*.test.mjs`
  - `node --experimental-strip-types --test packages/subagent/subagent-guardrails/test/*.test.mjs`
- **关联文档**：[subagent-transitions.md](../../_generated/subagent-transitions.md) · [ADR-0002](../../adr/ADR-0002-workflow-state-machine.md) · [ADR-0003](../../adr/ADR-0003-model-driven-v2.md) · [RFC-0004 双轨物理拆分](../../rfcs/RFC-0004-subagent-vs-project-thread-split.md) · [T01–T07 验收标准](../../evals/multi-agent-acceptance-t01-t07.md) · [28 道暴力测试复盘](../../history/2026-12-02-subagent-brute-force-28-bugs.md) · [15 组里程碑 SVG/PNG](../../diagrams/subagent/)
