---
title: Subagent 与项目工作线程工程规范
domain: subagent
kind: spec
status: current
truth_source: true
packages: [packages/subagent, packages/runtime]
updated: 2026-12-30
---

# Subagent 与项目工作线程工程规范

## 1. 职责边界、非目标与现状/目标区分

- **核心职责**：
  1. 多 Agent 统一门面与父工具适配器（`delegate_tasks`、`manage_agents`、`recover_subagent_tasks`）。
  2. 模型驱动极简权限（`access: "readonly" | "workspace"`）、项目内「总控台 + 一等公民独立工作线程 + 二级受限派生」双轨运行隔离。
  3. 工作流纯状态机、DAG 计划编译、静态批次与运行期动态双向写锁、AIMD 连接级容量限流。
  4. 单子 Agent 执行循环、维护压缩、检查点节流、SQLite 所有权与安全恢复（含 `external_effect` 人工核对）。
  5. Host 启动装配、兼容钩子与显式中断恢复（`packages/runtime/src/`）。
- **进程与线程边界**：每个 Subagent 与「工作线程」均是同一 Node.js Host 进程内的逻辑异步对象（Promise + 事件循环交错），**不是 OS 线程或 Worker Thread**；只有沙箱命令/Python 会派生独立子进程或容器。
- **非目标 / 未实现目标态**：`packages/subagent` 物理拆分为独立 Subagent 包与独立项目线程包、以及普通对话彻底移除线程相关共享底层逻辑仍处目标设计态，权威定义见 [RFC-0004](../../rfcs/RFC-0004-subagent-vs-project-thread-split.md)；多 Host 进程分布式锁与跨进程恢复不在当前支持范围内。

## 2. 文件级源码地图

| 源码路径 | 所属层 | 核心导出 / 职责 |
| --- | --- | --- |
| `packages/subagent/src/subagent.ts` | 门面 | 统一导出 3 个父工具规格、`SubagentOrchestrator`、`delegationService`、`runSubagentTool` 与公共类型 |
| `packages/subagent/subagent-contract/src/task-machine.ts` | 契约 | `transitions`、`transitionNotes`（转换守卫说明，驱动 `_generated/subagent-transitions.md`）、`TaskMachine`、`compareProjection` |
| `packages/subagent/subagent-contract/src/task-contract.ts` | 契约 | `DELEGATE_SPEC`、`parseTaskContract()`（`allowCommandApproval` 仅对控制台开放，不暴露给 LLM）、`TaskContract` |
| `packages/subagent/subagent-contract/src/role-budget.ts` | 契约 | `SubagentAccess`（`readonly`/`workspace`）、`budgetLimits()`、`TokenBudget` |
| `packages/subagent/subagent-contract/src/progress-blockers.ts` | 契约 | 9 态兼容枚举 `TaskStatus`、`TaskWatchdog`（`firstTokenTimeoutMs` / `idleTimeoutMs`）、`emptyProgress()`、`waitForCleanup()` |
| `packages/subagent/subagent-contract/src/result-contract.ts` | 契约 | `TaskResult`（最高 16,000 字符自由摘要 + `artifactIds`）、`cleanSubagentSummary()`、`formatTaskResult()` |
| `packages/subagent/subagent-orchestration/src/orchestrator.ts` | 编排 | `SubagentOrchestrator extends WorkflowEngine` 对外兼容类 |
| `packages/subagent/subagent-orchestration/src/workflow-engine.ts` | 编排 | `running`、`pendingApprovals`、`writeLocks`、`accepting`；`prepare`（含 `parentScope` 子集校验与项目可写续聊）、`registerAssignments`、`admit`、`recoverTasks`、`reconcileWriteReview` |
| `packages/subagent/subagent-orchestration/src/task-scheduler.ts` | 编排 | `launch()`（绑定 `Lease`、定时器、容量、角色路由、一级工作线程局部 `childParent` 与 `drainDelegations`）、`queueAfter()` |
| `packages/subagent/subagent-orchestration/src/plan-compiler.ts` | 编排 | `parseDelegationPlan()`、`PlanCompiler.compile()`（DAG 拓扑校验、环与未知依赖拒绝） |
| `packages/subagent/subagent-orchestration/src/delegation-policy.ts` | 编排 | `ParentDelegation`（父轮生命周期、看板绑定、截止与关闭）、`admitDelegation()` |
| `packages/subagent/subagent-orchestration/src/delegation-inbox.ts` | 编排 | `collectSettlements()`（实时完成通知与按输入顺序稳定收齐） |
| `packages/subagent/subagent-orchestration/src/dependency-context.ts` | 编排 | `dependencyIssue()`、`withDependencyContext()` 上游验收与输入投影 |
| `packages/subagent/subagent-orchestration/src/write-lock.ts` | 编排 | `WriteLockCoordinator`（`pathKey`、`trackParentWrite`、`checkBatchWrites`、`acquireChildWrite` 动态锁 + 沿 `parentTaskId` 豁免祖先静态锁） |
| `packages/subagent/subagent-orchestration/src/capacity.ts` | 编排 | `ChildCapacity`（全局/用户/会话/连接四维限流、公平轮转、AIMD 动态降额/恢复、`withStreamTimeout`） |
| `packages/subagent/subagent-orchestration/src/task-board.ts` | 编排 | `TaskBoard`（父轮异步句柄、等待订阅 `until`/`inspect`/`drain`、游标） |
| `packages/subagent/subagent-orchestration/src/tool-adapter.ts` | 编排 | `delegationService()`、`runSubagentTool()`（分发 `delegate_tasks`/`manage_agents`/`recover_subagent_tasks`） |
| `packages/subagent/subagent-orchestration/src/shadow.ts` | 编排 | `observeShadow()` 旁路投影对比诊断 |
| `packages/subagent/subagent-guardrails/src/capability-scope.ts` | 护栏 | `capabilityScope()`（按 `ToolMeta.effect` 自动继承、放行 `todo_write`、项目工作线程放通终端与 `load_tools`、`depth` 限制） |
| `packages/subagent/subagent-guardrails/src/context-boundary.ts` | 护栏 | `selectContext()`、`boundedContext()`、`readEvidence()`（按任务 `excerpts` 码点回读） |
| `packages/subagent/subagent-guardrails/src/loop-guard.ts` | 护栏 | `StreamRepetition` 尾部重复检测、`ToolRepetition` 连续重复工具拦截 |
| `packages/subagent/subagent-child/src/child-runner.ts` | 执行 | `runSubagentTask()`、`runSteps()`、`runCall()`、`drainPendingDelegations()`、单次异步思考摘要、指数退避重试与结算 |
| `packages/subagent/subagent-child/src/child-prompt.ts` | 执行 | 构建初始消息与真实产物引导（含项目工作线程可写续聊提示） |
| `packages/subagent/subagent-child/src/scoped-tool-executor.ts` | 执行 | `executeScopedTool()`（参数校验、读写范围/敏感路径、`isolatedCommand`/`isolatedPython`、动态写锁、`documentExcerpt`） |
| `packages/subagent/subagent-child/src/child-maintenance.ts` | 执行 | `compactChildHistory()`（有界历史压缩） |
| `packages/subagent/subagent-recovery/src/ownership-claim.ts` | 恢复 | 模块级 worker UUID、`registerTask`、`startQueuedTask`、`checkpointTask`、`settleTask`、`listSubagentThreads`、`getSubagentCommandApproval`/`setSubagentCommandApproval`、`checkGoalBudget`、`pendingWriteReviews` |
| `packages/subagent/subagent-recovery/src/workflow-store.ts` | 恢复 | `enroll`、`claimQueued`、`revisePlan`、`finishWorkflow`、`interruptWorkflow`、`reclaimWorkflow`、`beginRetryBackoff`、`pruneWorkflowHistory`、`inspectWorkflowTasks`、`readWorkflowEvents` |
| `packages/subagent/subagent-recovery/src/write-verification.ts` | 恢复 | `verifyTaskWrites()`、`canSafelyRecoverWrites()` 磁盘哈希基线核验 |
| `packages/subagent/subagent-recovery/src/mail.ts` | 恢复 | `postLetter()`、`receiveLetter()`、`mailHistory()` 持久信件表 |
| `packages/subagent/subagent-recovery/src/runtime-types.ts` | 恢复 | `ResearchContext`、`RunningTask`、`MAX_TOOL_RECEIPT_CHARS` |
| `packages/runtime/src/bootstrap.ts` | 宿主 | Cordis `Context` 装配 服务并调用兼容钩子 `restoreBackground` |
| `packages/runtime/src/background.ts` | 宿主 | `backgroundContext()` 兼容上下文工厂，当前启动钩子不调用它 |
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
    TM["subagent-contract\nTaskMachine"]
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
  participant TS as TaskScheduler
  participant CAP as ChildCapacity
  participant W1 as 一级工作线程 (depth=0)
  participant S2 as 二级 Subagent (depth=1)

  P->>WE: delegate_tasks(tasks, dispatch="all"|"async")
  WE->>WE: board.bind → PlanCompiler.compile → parent.assertOpen
  WE->>DB: tx 开始，settleInterrupted
  loop 按拓扑序逐项 prepare
    WE->>WE: 路由模型、admitDelegation、capabilityScope、指纹
    WE->>DB: registerTask 登记或复用
  end
  WE->>WL: checkBatchWrites 校验同批与活跃写入
  WE->>DB: checkGoalBudget 后按引擎模式决定是否 enroll
  alt 任一事务内检查失败
    DB-->>WE: 回滚整批
    WE-->>P: 返回错误，不启动调度
  else 提交成功
    DB-->>WE: 返回已登记任务
    WE->>TS: 有依赖的新任务 queueAfter，其他交给 launch
    opt 异步派发
      WE-->>P: 返回编号和初始状态，后续经看板管理
    end
  TS->>TS: 为 W1 注入 childParent、parentTaskId、parentScope、drainDelegations
  TS->>CAP: acquire() 等待四维容量槽位 (拿到槽位后才起算请求超时!)
  CAP-->>W1: 分配模型流额度
  opt W1 执行写入工具
    W1->>WL: acquireChildWrite(path) (运行期动态互斥)
  end
  opt W1 遇到复杂子问题按需二级派生
    W1->>WE: runDelegation (携带 parentTaskId + parentScope)
    WE->>WE: 严禁 readonly 派生 workspace，writeScope/readScope/hosts 严格子集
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
  TS->>TS: 清理计时器和看门狗，等待 childParent.close 后移除 running
  TS-->>P: collectSettlements 收齐或看板通知
  end
```

### 图 3 · TaskMachine 核心流转与异常恢复图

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

### 批量委派与事务边界

1. 主轮 `packages/agent-loop/src/run.ts` 根据多 Agent 开关、可恢复输入和禁用项选择工具。`executeDelegation()` 进入 `runSubagentTool()`。项目一级任务派生时，调度器通过局部 `runDelegation` 回到同一适配器，附带父任务 ID、范围和递增深度。
2. `delegate_tasks` 进入 `WorkflowEngine.startPlan()`。同步绑定看板，选择默认访问级别，调用 `PlanCompiler.compile()` 解析计划、拒绝环和禁用的异步管理、解析外部依赖。编译失败时尚未开始登记事务。
3. `registerAssignments()` 在事务前调用 `parent.assertOpen()`。进入 `tx()` 后先 `settleInterrupted()`，按拓扑序调用 `prepare()`。每项核验历史任务与父授权范围、解析模型路由，依次调用 `admitDelegation()`、`capabilityScope()`，组装继承上下文、依赖 ID、去重键和指纹，经 `registerTask()` 写兼容记录或复用旧记录。
4. `checkBatchWrites()` 核对整批写路径。`admit()` 对新记录执行 `checkGoalBudget()`，workflow 模式或 readonly 模式下 readOnly 参数为真时才调用 `enroll()`。批计划传编译所得 readOnly，单项和恢复入口沿用 admit 形参默认值。任一事务内错误回滚本批数据库写入。提交后才逐项调度，后续异步失败走各自结算。
5. 有上游且新建的任务经 `queueAfter()` 等待依赖，其余交给 `launch()`。重复记录复用运行中的 finished 或返回已有结果。异步派发绑定看板并先返回回执，默认模式由 `collectSettlements()` 收齐并按输入顺序汇总。

### 控制台单项、续聊与恢复

- 项目 HTTP POST 新建或重试走无父轮的 `start()`，续聊走 `continueTask()`。两者先在单项事务外处理遗留中断，再由 `single()` 在事务内准备、检查写冲突与准入，提交后直接启动。携带父轮的 start 走批登记入口。消息投递及 PATCH 核对走各自分支。
- 启动时 `bootstrap()` 等待 `restoreBackground()`，当前实现只返回空 resumed 和 deferred。父轮的 `recover_subagent_tasks` 可先列举中断记录，再按 ID 发起 `recoverTasks()`。实际执行前对候选写入在事务外异步核验，随后再次检查取消与父轮开放状态。
- 恢复事务按依赖递归访问，复用有效结果和本轮活跃记录。记录不在可恢复输入内返回 404，重复失败、分叉或不安全写入可返回 409。为重试项重映射依赖 ID，批检写冲突和预算。提交后复用、排队或启动，最后等待结算。恢复基于已保存记录，不能重建中断的请求流。

### 写锁与路径冲突

`packages/subagent/subagent-orchestration/src/write-lock.ts` 中的 `WriteLockCoordinator` 按用户和会话划分冲突范围。`trackParentWrite()` 记录主轮的精确路径或子树引用。`acquireChildWrite()` 依次检查主轮占位、其他任务的静态路径、动态锁和待核验路径。祖先的静态声明允许后代使用，祖先已经持有的动态锁仍会阻止重叠写入。冲突返回 409，成功时返回幂等释放函数。例如父任务声明 a.txt 后，子任务可以申请写入；父任务正在实际写入时则须等释放后重试。

### 启动与结算

- **启动与排队（异步微任务）**：提交后 `TaskScheduler.launch` 同步创建 `stop`、`AbortSignal.any`、总超时 `Timer`（`unref`）、`TaskWatchdog`、`ChildChat`，再异步调用 `runSubagentTask`；有上游依赖的节点经 `queueAfter` 订阅 `finished` Promise，待上游满足后校验 `revision` 并领取。
- **模型流与动态审批（异步 I/O）**：`ChildCapacity.bind` 通过 `WeakSet` 标记防重复包装，仅在 `acquire` 拿到配额槽位后才启动 `AbortSignal.timeout`；审批等待期间暂停空闲看门狗（`TaskWatchdog`），总期限持续计时。
- **结算与释放（同步 SQLite + 异步清理）**：`settleTask` 强制核对当前 `executor`、`Lease`（`attemptId` + `epoch`）与 `queued/running` 状态，防迟到回调覆盖终态；一级工作线程 `finally` 先 `await childParent.close()` 再移出 `running` Map。动态锁由 `scoped-tool-executor.ts` 在获取失败和执行结束时逆序释放。

## 5. 运行期内存对象、并发锁、取消信号与定时器生命周期

| 运行对象 | 持有者 | 生命周期与并发控制 |
| --- | --- | --- |
| `running: Map<string, RunningTask>` | `WorkflowEngine` | 启动写入，排队结束时比对 finished 防误删接替的运行句柄。执行结束时由 launch 的 finally 按 ID 删除 |
| `activeWriteLocks` | `RunningTask` | 记录锁 ID，实际释放函数由工具执行器持有并在 finally 调用 |
| `parentWrites`（exact/tree 引用计数） | `WriteLockCoordinator` | 主轮写前占位，同会话双向互斥；按 `pathKey` 规范化比较 |
| `ChildCapacity.used / queue / pressure` | 编排器单例 | 默认 `global=24, user=16, session=10, provider=6, commands=2`；AIMD 收到 2 次连续慢首片（>30s）/429/503/504/中断折半（最低 1），连续 4 次正常快流加 1 |
| `TaskWatchdog` | `launch()` 局部变量 | 跟踪 `firstTokenTimeoutMs`（默认 `90s`）与 `idleTimeoutMs`（默认 `45s`）；审批/等待容量时暂停空闲时钟 |
| `childParent`（`ParentDelegation`） | 仅项目一级工作线程 | `finally` 中 `close()` 中止并等待全部二级派生收敛 |

## 6. 失败路径、崩溃恢复、幂等性与安全边界

- **幂等冲突（409）**：`registerTask` 使用 `ON CONFLICT(session_id, dedupe_key) DO NOTHING`；命中旧记录后比对 `fingerprint`、`assignment.objective` 与 `assignment.key`，不一致直接返 409。
- **瞬时故障指数退避**：`child-runner.ts` 对 `429/500/502/503/504`、`ModelStreamInterrupted` 及断连错误在尚无工具调用且未超时前最多退避重试 2 次（`500ms` 起步、封顶 `4000ms`）；先 `checkpoint()` 再 `beginRetryBackoff` 迁入 `waiting(retryAt)`，睡醒后 `resumeAfterBackoff` 递增 `epoch` 领取新 `Lease`。
- **外部副作用隔离与人工核对**：`external_effect` 中断且磁盘内容与预期/写前哈希不符时，保留写锁禁止覆盖；项目会话经用户核对后通过 `PATCH /api/sessions/:id/agent/subagents?taskId=... { acknowledgeWrites: true }` 调用 `reconcileWriteReview` 走 `reconciled_cancel` 或 `abandoned` 解锁。
- **权限防自我提权**：`TaskContract.commandApproval` 仅在 `parseTaskContract(..., { allowCommandApproval: true })`（用户控制台/HTTP 路由）下允许写入，**不暴露于 LLM ToolSpec**；运行期通过 `resolveCommandApproval` 按「线程覆盖 → 会话覆盖 → 全局设置」动态生效。

## 7. 关键配置、环境变量、默认值与设计取舍

- `A_SUBAGENT_ENGINE`：默认 `workflow`（可选 `readonly` / `shadow` / `legacy`）；切回 `legacy` 跳过新工作流登记，兼容任务仍可执行，禁止新旧二进制同时操作同一业务库。
- `A_SUBAGENT_GOAL_{TASKS,TOKENS,STEPS,TOOL_CALLS}`：可选正整数，按 `goalId` 在同一 SQLite 事务内整笔预留与超额 409 回滚。
- **设计取舍**：V2 放弃强制 JSON 事实核对与静态 4 角色白名单，换取 0 分类 403、自由自然摘要（16,000 字符）与真实 HTML/应用产物交付；代价是不再程序化强校每条引用字面。

## 8. 已知坑、验证命令与关联文档

- **已知坑**：`WriteLockCoordinator` 仅协调单 Host 进程、同会话内的并发写；无法阻挡跨会话或外部程序直接改盘，实际写入依赖写前哈希二次校验。
- **已知坑**：`database` 的 `running` 行包含「正在等待模型配额槽位」的尝试，不能用 SQL 行数推算实际在途 LLM HTTP 连接数。
- **验证命令**：
  - `node --experimental-strip-types --test packages/subagent/subagent-contract/test/*.test.mjs`
  - `node --experimental-strip-types --test packages/subagent/test/*.test.mjs`
  - `node --experimental-strip-types --test packages/subagent/subagent-guardrails/test/*.test.mjs`
- **关联文档**：[subagent-transitions.md](../../_generated/subagent-transitions.md) · [ADR-0002](../../adr/ADR-0002-workflow-state-machine.md) · [ADR-0003](../../adr/ADR-0003-model-driven-v2.md) · [RFC-0004 双轨物理拆分](../../rfcs/RFC-0004-subagent-vs-project-thread-split.md) · [T01–T07 验收标准](../../evals/multi-agent-acceptance-t01-t07.md) · [28 道暴力测试复盘](../../history/2026-12-02-subagent-brute-force-28-bugs.md) · [历史里程碑 SVG/PNG](../../diagrams/subagent/)
