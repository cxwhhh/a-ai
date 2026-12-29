---
title: Subagent 与项目线程双轨隔离、权限覆盖与产出物库治理（历史档案）
domain: subagent
kind: history
status: superseded
truth_source: false
superseded_by: docs/domains/subagent/SPEC.md
packages: [packages/subagent, packages/agent-loop, packages/storage, packages/ui]
updated: 2026-12-29
---

# Subagent 与项目线程双轨隔离、权限覆盖与产出物库治理

> 日期：2026-12-29 · 所属分支：`a-ai-feat-subagent-recovery`
> 本篇完整整合了 2026-12-29 的权威目标概念拆分（`subagent-01-entry.md`）、已实施的项目内「总控台 + 一等公民独立工作线程」双轨隔离与 4 项深度补充（`subagent-02-orchestration.md`），以及全部 6 段数据字典增量（`reference/subagent.md`，含对话与线程级命令权限覆盖）。

## 一、双轨体系全景图

```mermaid
flowchart LR
  subgraph Normal["普通对话 (!session.projectId)"]
    N_Main["单流程主对话"] --> N_Sub["体系 A：Subagent (工具型子代理)"]
    N_Sub -.-> N_Fold["对话流内轻量折叠收口"]
  end
  subgraph Project["项目会话 (Boolean(session.projectId))"]
    P_Orch["项目总控台 (纯调度·零直写)"] --> P_T1["体系 B：独立工作线程 1 (workspace)"]
    P_Orch --> P_T2["体系 B：独立工作线程 2 (workspace)"]
    P_T1 -.按需二级派生 (depth=1).-> P_S2["二级 Subagent (权限只收窄)"]
    P_T1 -.-> P_Art["产出物库 / 行内线程芯片"]
    P_T2 -.-> P_Art
  end
  classDef input fill:#475569,color:#fff
  classDef plan fill:#4F46E5,color:#fff
  classDef run fill:#0D9488,color:#fff
  classDef store fill:#7C3AED,color:#fff
  class N_Main,P_Orch plan
  class N_Sub,P_S2 run
  class P_T1,P_T2 run
  class N_Fold,P_Art store
  style Normal stroke-dasharray:5 3
  style Project stroke-dasharray:5 3
```

---

## 二、核心概念拆分定义：Subagent vs 线程（目标定义权威口径）

## 核心概念拆分定义：Subagent vs 线程（2026-12-29 · 目标定义）

### 1. 两套体系边界总表

| 维度 | 体系 A：Subagent（子智能体） | 体系 B：线程（Project Thread / 工作线程） |
| --- | --- | --- |
| **可用范围** | **普通对话**（及极端复杂时，项目线程内部按需进行的二级调用） | **仅限「项目」内调用**（普通对话不可调用） |
| **主会话角色** | 普通对话仍以单流程思考与亲自执行为主（直接读写、推理、回答），按需委派局部任务 | 项目主会话是**纯总控主进程**，不写代码、不生产具体内容、不亲自合并文档 |
| **触发策略** | 按需轻触发（防上下文污染、局部大范围只读探索或独立子查询），不默认拆解 | 项目任务由主进程分析后，直接按模块拆分派发多个（如 4–5 个）并行工作线程 |
| **生命周期** | 依附于当前父轮 / 当前普通对话，**用完即收敛回主对话** | **独立生命周期**：异步持续运行、独立状态机、支持暂停 / 取消 / 断点恢复、跨轮次存活 |
| **工具与权限** | 轻量、局部委派，服务于当前对话的局部目标 | 与**新建独立对话平权**，享有全部工具与完整权限，产出物可独立打开 |
| **思考能力控制** | **由用户显式设置与控制**，框架不得越权覆写或擅自降档 | **由用户显式设置与控制**，框架不得越权覆写或擅自降档 |
| **嵌套调用** | 原则上不继续嵌套派生 | 每个线程默认按单流程闭环执行；仅在极其复杂的子问题下，才可按需二级调用独立 Subagent |
| **UI 位置与呈现** | 归属普通对话流内轻量折叠 / 结果回流，**不占用右侧独立线程面板** | 展示在**右侧工作台独立方框**内；主对话仅保留详细分工说明与最终可点击预览的产出物入口，思维链与过程细节需点进右侧线程查看 |

### 2. 体系 A：Subagent（普通对话按需子智能体）

- **定位与触发**：专用于普通对话中单流程遇到局部瓶颈时（例如大范围检索避免污染主上下文、独立子问题并行查阅），以及项目线程遇到极其复杂的子问题时按需发起的二级辅助调用。
- **主对话单流程优先**：普通对话保持“单流程思考 + 直接执行”的默认模式，不因接入 Subagent 而把常规读写和简单推理强行拆成多轮派单。
- **附属生命周期**：Subagent 绑定在当前父轮或当前普通对话上，完成局部任务后将结果收敛回调用方对话，不作为独立常驻任务长期存活在项目工作台里。
- **轻量化 UI 收口**：过程与结果在当前对话流内以轻量折叠块或结果回流方式呈现，**不进入右侧工作台的独立线程方框与独立线程管理页**。
- **思考强度归属用户**：模型选择与思考能力档位完全遵循用户显式配置，系统不擅自改变用户的思考强度设定。

### 3. 体系 B：线程（项目专属独立工作线程）

- **项目专属边界**：只有「项目」会话才能创建和调度线程；普通对话不暴露线程创建入口，也不挂载右侧独立线程方框。
- **项目主进程职责（纯调度、零直写）**：
  - 主进程只负责意图理解、需求分析、模块拆解、线程派发、状态汇总与最终交付入口展示。
  - **严禁主进程亲自写代码或产出正文内容**；包括最终的代码合并、文档整合、汇总打包等收尾工作，也必须交给专门的独立线程去完成。
- **一等公民工作线程模型**：
  - 项目任务启动后，主进程按分工直接拉起 4–5 个（或按任务复杂度决定的）并行工作线程。
  - 每个线程在能力上**等价于用户新建的一个独立单流程对话**：享有全部工具和完整权限，拥有独立上下文、独立生命周期（异步持续运行、独立状态机、暂停 / 取消 / 断点恢复）以及独立可打开的产出物。
  - 每个线程内部默认以单流程闭环推进；仅在极其复杂的子问题场景下，线程自身才可按需调用独立的 Subagent（二级调用，常规不触发）。
- **主台极简展示 + 右侧独立方框交互**：
  - 用户停留在项目主对话、未点开右侧线程时，主对话显示内容保持高度克制：
    - **派发阶段**：以自然对话文字**非常详细地说明**各项任务分别交给了哪些具体线程（例如 `xxx网页编码线程`、`xxx接口开发线程`、`xxx文档汇总线程` 等）以及各自分工范围；
    - **交付阶段**：等待各工作线程完成后，主对话只呈现收敛后的**最终产出物入口**，点击即可直接预览结果。
  - **过程下钻**：完整的思维链、工具调用明细、运行状态与线程内独立产出物，均在**右侧工作台独立方框（独立线程对话框）**内查看与交互。
- **思考深度控制**：项目主进程与各线程的模型及思考能力完全由用户显式设置。

### 4. 与现行源码基线的差异对照（已实现 vs 待改造）

当前仓库基线（`c286e8f` / `e006e16`）中，`packages/subagent` 与全局 `multiAgent: true` 尚未区分「普通对话 Subagent」与「项目线程」，两类语义仍共用同一套入口、工具与右侧工作台。后续实施拆分时需落地以下 4 个工程切面（**以下均尚未实现，不得视为现有能力**）：

1. **入口与工具协议门控**：按会话归属分流——普通对话仅暴露轻量 Subagent 委派能力；项目会话专属开放独立线程的派发、管理与断点恢复能力，禁止普通对话调用线程。
2. **右侧工作台归属**：右侧工作台的独立方框、线程列表及独立线程管理页收敛为项目模式专属；普通对话不挂载独立线程面板，Subagent 仅在对话流内轻量收口。
3. **项目主会话约束与提示词**：明确项目主会话的纯调度、零直写边界，要求派发时输出详细的自然语言分工说明，并将代码合并与文档整合等收尾任务也派给专门的独立线程。
4. **产物聚合与预览协议**：支持各线程产出物像新建对话一样在各自线程内独立打开，同时将最终产出物引用上浮到项目主对话，供用户点击直接预览。

---

## 三、已实施：项目内「总控台 + 一等公民独立工作线程」双轨隔离与审查修复

## 2026-12-29 · 项目内「总控台 + 一等公民独立工作线程」双轨隔离

本次改造严格限定在 **项目内对话（`Boolean(session.projectId)`）** 生效，非项目普通对话保留原有 `SYSTEM_PROMPT`、`DELEGATION_PROMPT`、`【规划】`、`selfCheck`、全工具面、默认 `readonly` 与 `depth=0` 限制不变。

1. **项目总控台纯化（`projectOrchestrator === true`）**：
   - `packages/application/chat/src/index.ts` 按 `Boolean(project)` 传入 `projectOrchestrator`，轮末后台 `reflect` / `learnSkills` 仅在用户显式配置了 `settings.subagentModels.maintenance` 时走维护模型，未配置时严格沿用当前 `provider`（绝不擅自降低用户思考强度）。
   - `packages/agent-loop/src/run.ts` 将总控台系统提示词切换为 `PROJECT_ORCHESTRATOR_PROMPT`（不注入无关延迟写工具目录），工具面收紧至 `PROJECT_ORCHESTRATOR_READONLY_TOOLS` + `delegate_tasks` / `manage_agents`（必要时 `recover_subagent_tasks`），从机制上杜绝主对话下场写脏活并显著减小主控台每轮 Prefill 体积。
   - 取消项目总控台交付前的无条件 `selfCheck()` 拦截；要求在调用 `delegate_tasks` 的同一步输出自然中文分工说明。
2. **项目工作线程平权与二级派生边界（`projectWorker === true`）**：
   - `WorkflowEngine` 在 `ctx.projectWorker === true` 时以 `defaultAccess: "workspace"` 编译与解析子任务契约，并放宽 `admitDelegation` 深度上限至 `maxDepth = 1`（主对话 `0` → 一级工作线程 `1` → 二级子任务 `2`，再往下严格拒绝 403）。
   - `capabilityScope` 在项目工作线程模式下仅屏蔽 `PROJECT_WORKER_BLOCKED_TOOLS`，放通终端管理、长日志与大结果回读以及 `load_tools` 按需延迟加载（`toolsFor(history)` 动态注入新加载工具，减少初始 Prefill 体积）。
   - `TaskScheduler.launch` 仅为 `scope.canDelegate`（`depth=0` 入参创建的一级工作线程）构建局部 `childParent = new ParentDelegation(...)` 并注入 `runDelegation` 回调（内部动态导入 `tool-adapter.ts` 保持模块拓扑无环）；一级工作线程的 `finally` 先 `await childParent.close()` 再释放 `running` 记录，避免二级子任务沦为孤儿任务。
   - 项目工作线程系统提示词移除“3 步以上先调 `todo_write`”的强制引导，减少每个线程的空转轮次。
3. **项目主界面渐进披露（仅 `Boolean(props.projectName) && !props.embedded`）**：
   - `executeDelegation` 将整批产生的所有 `artifactIds` 一并写入 `tool` 消息（保留 `artifactId` 为首项向后兼容）。
   - `ChatPane.tsx` 配合 `dispatch-match.ts` 的 `extractDelegationBriefs` 与 `extractTurnDeliverables`，在项目主对话中将派发步骤的自然分工说明外显在工作线程卡片上方（并通过 `Trace` 的 `hiddenSayIds` 去重），并将本轮最终产物渲染为极简可点击预览卡片。

### 补充：Subagent 与线程边界隔离（2026-12-29）

- **概念区分**：普通对话中的 `delegate_tasks` 属于工具型 **Subagent**（结果留在 `Working...` / `Trace` 内，不进入右侧线程方框）；只有项目内会话（`Boolean(session.projectId)`）才启用具有独立生命周期、独立模型选择与右侧方框界面的 **线程**。
- **服务端门禁**：`apps/server/src/routes/api/sessions/[id]/agent/subagents/route.ts` 在 `GET ?threads=1/active` 中对非项目会话直接返回空列表，在 `POST` / `PATCH` / `DELETE` 中对非项目会话先于任务存在性查询返回 `403`（`独立工作线程仅在项目内可用，普通对话请直接调用 Subagent`）；项目会话 `POST` 自动装配 `inputId`、`projectWorker: true`、`depth: 0`。
- **前端隔离与正名**：`Workspace.tsx` 以 `hasProjectThreads = Boolean(cur.projectId)` 统一门控 `useSubagentSession` 轮询、`openSubagent`、`openModule("agents")`、`extraApprovals` 与顶栏徽标；`workbench-fsm.ts` 新增 `RESTORE_SESSION.allowThreads` 与 `PURGE_THREAD_TABS`；`ContextPopover`、`NewTabPage`、`QuickOpenModal`、`RightWorkbench`、`ChatPane`、`SubagentConsole`、`SubagentConversation` 统一隐藏非项目线程入口并将项目内文案正名为「线程 / 工作线程」。

### 补充：P1/P2 审查修复（2026-12-29）

- **项目线程可写续聊**：`WorkflowEngine.prepare` 与 `child-prompt.ts` 对 `projectWorker && followup && !revisionFile && wasWriter` 保留 `access: "workspace"`、原 `writeScope` 与完整 `tools`；非项目普通子 Agent 续聊仍收敛为只读。
- **总控台中断与并发安全**：`agent-loop/src/run.ts` 的 `isReadOnly` / `toBatches` / `markStopped` 在 `projectOrchestrator` 下将省略 `access` 的 `delegate_tasks` 视为默认可写（仅显式全 `readonly` 无 `writeScope` 才可并行且 abort 标 `cancelled`）。
- **终端串行与池扩容**：`child-runner.ts` 将 `write_stdin` / `stop_terminal` 纳入 `hasSerial`；`terminal-runtime/src/manager.ts` 按 `ctx.projectId` 扩容后台终端上限至活跃 `6` / 总池 `16`（非项目维持 `2` / `8`）。
- **二级异步收尾与列表层级**：`child-runner.ts` 在返回 `completed` 前通过 `drainDelegations` 补收未等待的二级异步任务并合并产物；`SubagentConsole` 对 `depth > 0` 展示缩进与「二级 Subagent」标记。
- **会话开关与跳转修复**：`application/chat/src/index.ts` 非项目会话恢复遵循 `s.multiAgent !== false`；`Sidebar` 仅项目会话显示「线程」菜单；`Workspace` 将 `OPEN_SECTION` 失效跳转全部改为真实页签打开（`openModule("agents")` / `OPEN_TAB`）。

### 补充：二级派生写锁/权限收窄、异步产物回执与产出物库多源聚合（2026-12-29）

- **祖先静态写锁豁免（防自死锁）**：`TaskScheduler.launch` 在运行表与二级上下文透传 `parentTaskId`；`WriteLockCoordinator.acquireChildWrite` 与 `checkBatchWrites` 沿 `parentTaskId` 向上回溯（带 `visited` 防环），豁免直系祖先的静态 `writePaths` 声明，但仍保持与平级任务及运行期 `dynamicLocks` 的互斥。
- **二级派生权限边界收窄（防越权逃逸）**：`TaskScheduler.launch` 构造 `parentScope` 下传给二级派生；`WorkflowEngine.prepare` 禁止 `readonly` 父任务派生 `workspace` 子任务，并对 `writeScope` / `readScope` / `hosts` 执行继承与严格子集校验，越界直接抛 `403`。
- **异步收口与产物全链路回执**：`child-runner.ts` 将 `drainDelegations` 提取为幂等函数，在正常 `completed` 与非中止异常/预算退出路径均触发补收；若存在非 `completed` 的二级异步任务，记录 `unresolved` 并将主线程降级为 `partial`。`tool-adapter.ts` 的 `manage()`、`recover_subagent_tasks`、`delegate_tasks` 统一透出 `artifactIds`；`agent-loop/src/run.ts` 在 `executeDelegation` 合并去重 `artifactIds`，并在 `collectOutstanding()` 与 `executeTurn` 返回 `done` 前冲刷 `pending` 产物事件。
- **产出物库多源聚合与并发安全落库**：`packages/storage/src/store.ts` 新增 `appendSessionArtifact`（事务内原子递增 `history_revision`，供独立线程路由绕开旧内存快照 `HistoryConflict`）与 `listSessionSubagentWrittenFiles`；`listFileOutputSessions` 扩充覆盖 `download_file`/`make_chart`/`archive`、`tool.outputFiles` 及 `subagent_tasks.writtenPaths`；`GET /api/artifacts` 按归一化路径去重并排除已通过 `artifacts.backingFile` 展示的副本。

### 补充：项目主对话移除长条分发卡片，改为正文行内可点击线程名称（2026-12-29）

- 原 `DelegationDispatchCards` 在分工说明正文下方再叠一层横向长条卡片，造成线程名称重复显示且正文中的线程名本身不可点击。
- 现已移除 `DelegationDispatchCards` 及其独占样式，改由 `extractTurnThreadRefs` 提取本轮及历史线程映射，经 `createRehypeThreadChips`（HAST 插件，按名称长度降序防止短前缀抢占长名，跳过 `pre`/`code`/`a`/`.file-chip`）在 `Markdown` 渲染阶段将分工说明 `briefs` 与最终回答 `answer` 中的线程名直接转换为带 6px 状态小圆点的行内可点击芯片（`.thread-chip.link`）；点击后优先直达对应线程页签，若流式阶段尚未分配 `taskId` 则回退打开工作线程列表。底部 `ProjectDeliverableCards` 与 `TurnFileChanges` 保持不变，普通对话零改动。

---

## 四、2026-12-29 数据字典增量（含权限覆盖与行内线程芯片）

## 2026-12-29 · 项目内总控台与一等公民独立工作线程数据字典增量

仅在项目内对话（`Boolean(session.projectId)`）生效；非项目普通对话保持原契约与默认值不变。

| 对象与定义位置 | 字段 / 类型 / 默认值 | 创建、消费、持久化与边界 |
| --- | --- | --- |
| `packages/protocol/src/lib/shared.ts` · `StoredMessage.artifactIds` | `string[] \| undefined`，默认 `undefined` | 由 `agent-loop/src/run.ts` `executeDelegation` 在整批委派产生 1 个以上产物时写入（保留 `artifactId` 为首项兼容旧消费方）。持久化于 `messages.data`；由 `collectChangedPaths`、`collectOutputs`、`TurnFileChanges` 与项目主对话 `extractTurnDeliverables` 消费。 |
| `packages/agent-loop/src/run.ts` · `executeTurn` 入参 `projectOrchestrator` | `boolean \| undefined`，默认 `undefined`（非项目） | 由 `packages/application/chat/src/index.ts` 按 `Boolean(project)` 传入。启用后切换 `PROJECT_ORCHESTRATOR_PROMPT`、收紧主控台工具面至 `PROJECT_ORCHESTRATOR_READONLY_TOOLS` + 委派工具、跳过无条件 `selfCheck()`，并向委派上下文传递 `projectWorker: true, depth: 0`。 |
| `packages/subagent/subagent-recovery/src/runtime-types.ts` · `ResearchContext` | 新增 `inputId?: string`、`projectWorker?: boolean`、`depth?: number`、`runDelegation?: (call, signal, parentCallId) => Promise<TraceToolResult>` | 仅存在于进程内运行上下文，不落盘、不序列化给模型。`depth` 标记嵌套层级（主对话 `0`、项目工作线程 `1`、二级子任务 `2`）。`runDelegation` 由 `TaskScheduler.launch` 仅对 `scope.canDelegate` 的项目一级工作线程注入，避免 `subagent-child` 反向依赖编排层。 |
| `packages/subagent/subagent-guardrails/src/capability-scope.ts` · `CapabilityScope` | 新增 `toolsFor(history)`、`deferredCatalog: string`、`workerDisabled: Record<string, string>`、`projectWorker: boolean`、`canDelegate: boolean` | 非项目模式下 `toolsFor` 直接返回 `specs` 且保持 `PARENT_ONLY_TOOLS` 拦截；项目工作线程模式下放通 `read_terminal`、`list_terminals`、`list_terminal_logs`、`read_tool_result`、`load_tools`（`workspace` + 可执行沙箱下另放通 `write_stdin`、`stop_terminal`），并在 `depth=0` 时附带 `delegate_tasks` / `manage_agents`。 |
| `packages/ui/src/components/trace/Trace.tsx` · `Trace` props | 新增 `hiddenSayIds?: ReadonlySet<string>` | 仅项目主对话传入已上浮外显的分工说明 `assistant.id` 集合，避免外层正文与折叠框内重复渲染同一段分工说明。 |

### 补充：Subagent（普通对话）与线程（仅项目内）概念及入口边界（2026-12-29）

| 维度 | Subagent（普通对话 `!session.projectId`） | 线程（项目内 `Boolean(session.projectId)`） |
| --- | --- | --- |
| 定位 | 主对话轮内调用的工具型子代理，随该轮委派完成即收口 | 一等公民独立工作线程，拥有独立生命周期（新建、续聊、暂停、恢复、停止、重试、独立模型） |
| `/api/sessions/:id/agent/subagents` | `GET ?threads=1/active` 返回 `{ tasks: [] }`；`POST`/`PATCH`/`DELETE` 返回 `403` | 全部放行，且 `POST` 创建/续聊上下文注入 `inputId`、`projectWorker: true`、`depth: 0` |
| 右侧工作台与入口 | 隐藏「线程」页签/区块/卡片/搜索项；`RESTORE_SESSION(allowThreads: false)` 剔除旧线程页签，`PURGE_THREAD_TABS` 清理会话移出项目后的残留 | 显示「线程」管理页、`新线程` 草稿、ContextPopover 线程区块、NewTab「线程」卡片、QuickOpen 线程搜索及项目主对话分发卡片 |

### 补充：审查问题全量修复字段增量（2026-12-29）

| 对象与定义位置 | 字段 / 类型 / 默认值 | 说明 |
| --- | --- | --- |
| `packages/subagent/subagent-recovery/src/runtime-types.ts` · `ResearchContext.drainDelegations` | `() => Promise<readonly { taskId; status; summary?; writtenPaths?; artifactIds? }[]>` | 仅项目一级工作线程由 `TaskScheduler.launch` 注入，在线程结束前 `board.drain()` 补收未等待的二级异步任务并合并写入路径与产物 ID。 |
| `packages/subagent/subagent-recovery/src/ownership-claim.ts` · `TaskAssignment.depth` | `number \| undefined`，默认省略（`0`） | 二级及以上派生任务记录嵌套深度；`listSubagentThreads` 同步透出，供右侧 `SubagentConsole` 区分一级线程与缩进的 `二级 Subagent`。 |
| `packages/ui/src/components/chat/ChatPane.tsx` · `ChatPane` props `isProject` | `boolean \| undefined` | 显式标记项目主对话，避免刷新首帧 `projectName` 未就绪时闪烁。 |

### 补充：产出物库聚合与 9 项深度审查修复增量（2026-12-29）

| 对象 / 函数与定义位置 | 类型 / 签名 | 说明 |
| --- | --- | --- |
| `packages/storage/src/store.ts` · `appendSessionArtifact` | `(userId: string, sessionId: string, a: Artifact) => Artifact` | 在 SQLite 事务内校验会话归属、原子递增 `history_revision`、写入 `artifacts` 与 `artifact_versions`；不依赖旧内存 `s.revision`，避免右侧独立线程在主对话并发推进后撞 `HistoryConflict` 丢产物。 |
| `packages/storage/src/store.ts` · `listSessionSubagentWrittenFiles` | `(userId: string, sessionId: string) => { path: string; ts: number }[]` | 聚合 `subagent_tasks.result.writtenPaths` 与 `snapshot.writtenPaths`，去重并保留最新 `updated_at`，供 `GET /api/artifacts` 补齐项目线程直接落盘文件。 |
| `packages/storage/src/store.ts` · `toMeta` / `createSession` | `multiAgent: boolean` | `multi_agent === 0` 时显式投影 `multiAgent: false`（不再省略为 `undefined`），修复普通对话关闭多 Agent 开关无效的缺陷。 |
| `packages/protocol/src/lib/outputs.ts` · `normalizeOutputPath` | `(value: unknown) => string \| undefined` | 统一规范化 `/workspace/` 与 `./` 前缀、反斜杠及越界路径，供 `collectChangedPaths`、`collectOutputs` 与 `GET /api/artifacts` 共用。 |
| `packages/subagent/subagent-recovery/src/runtime-types.ts` · `ResearchContext.parentTaskId` / `parentScope` | `string \| undefined` / `{ access; writeScope?; readScope?; hosts? }` | `parentTaskId` 用于 `WriteLockCoordinator` 祖先静态写锁豁免（防二级派生自死锁）；`parentScope` 在 `WorkflowEngine.prepare` 中强制子任务只能维持或收窄父边界（防权限逃逸）。 |
| `packages/subagent/subagent-recovery/src/runtime-types.ts` · `RunningTask.parentTaskId` | `string \| undefined` | 内存运行表记录直系父任务 ID，供 `acquireChildWrite` 与 `checkBatchWrites` 沿祖先链回溯（带 `visited` 防环）。 |
| `packages/ui/src/components/outputs/OutputsCard.tsx` · `TurnFileChanges` | 新增 `excludePaths?: ReadonlySet<string>` | 仅剔除已被 `ProjectDeliverableCards` 展示的产物关联文件，保留同轮修改的其他源码文件。 |

### 补充：项目主对话行内可点击线程芯片（2026-12-29）

| 对象 / 函数与定义位置 | 类型 / 签名 | 说明 |
| --- | --- | --- |
| `packages/ui/src/components/chat/dispatch-match.ts` · `InlineThreadRef` | `{ name: string; taskId?: string; status?: string }` | 行内可点击线程引用的最小视图模型；`status` 优先取实时线程状态（含 `approval`），回退工具回执或 `running`/`queued`。 |
| `packages/ui/src/components/chat/dispatch-match.ts` · `extractTurnThreadRefs` | `(steps, threads?, live?) => InlineThreadRef[]` | 汇总本轮 `delegate_tasks` 回执/参数及本会话历史线程（过滤长度 `< 2`、本轮优先去重），替代原 `DelegationDispatchCards` 长条卡片。 |
| `packages/ui/src/lib/thread-chips.ts` · `createRehypeThreadChips` | `(names: readonly string[]) => () => (tree: HNode) => void` | 按长度降序转义正则（防短名抢占长名），将 Markdown 正文里的线程名转为 `span.thread-chip[dataThreadName]`，跳过 `pre`/`code`/`a`/`script`/`style` 及已有 `.file-chip`/`.thread-chip`。 |
| `packages/ui/src/components/chat/Markdown.tsx` · `Markdown` props | 新增 `threadRefs?: readonly InlineThreadRef[]`、`onOpenThread?: (thread: InlineThreadRef) => void` | 仅项目主对话分工说明与汇总回答传入；支持点击与 `Enter`/`Space` 在右侧打开对应线程（无 `taskId` 回退打开线程列表）。 |

### 补充：对话与线程级命令权限覆盖（2026-12-29）

| 对象 / 函数 / 接口 | 类型 / 签名 | 说明 |
| --- | --- | --- |
| `packages/protocol/src/lib/settings.ts` · `COMMAND_APPROVAL_MODES` / `CommandApprovalMode` / `isCommandApprovalMode` | `["ask", "readonly", "auto"]` / `(v: unknown) => v is CommandApprovalMode` | 统一全局、会话、线程三层命令确认模式类型与运行时守卫。 |
| `packages/protocol/src/lib/shared.ts` · `SessionMeta.commandApproval` | `CommandApprovalMode \| undefined` | 持久化于 `sessions.command_approval`（`NULL` 表示继承全局 `settings.commandApproval`）。 |
| `packages/subagent/subagent-contract/src/task-contract.ts` · `TaskContract.commandApproval` | `CommandApprovalMode \| undefined` | 仅在 `parseTaskContract(..., { allowCommandApproval: true })`（控制台/线程接口）允许写入，**不暴露于 LLM `ToolSpec`**，防止模型通过 `delegate_tasks` 自我提权。 |
| `packages/subagent/subagent-recovery/src/ownership-claim.ts` · `getSubagentCommandApproval` / `setSubagentCommandApproval` | `(owner, id) => CommandApprovalMode \| undefined` / `(owner, id, mode \| null) => TaskRecord \| undefined` | 从 `subagent_tasks.contract` 读写 `$.commandApproval`；更新仅允许作用于当前逻辑线程代表尝试（`threadHead`）。 |
| `packages/subagent/subagent-recovery/src/runtime-types.ts` · `ResearchContext.resolveCommandApproval` | `(taskId: string) => Settings["commandApproval"] \| undefined` | 运行期每次审批前按「线程覆盖 → 会话覆盖 → 全局设置」动态取值，切换后即时对下一次命令生效。 |
| `PATCH /api/sessions/:id` | `{ commandApproval: CommandApprovalMode \| null }` | 更新或清除（`null`）会话级命令确认覆盖；校验 `user_id`。 |
| `PATCH /api/sessions/:id/agent/subagents?taskId=...` | `{ commandApproval: CommandApprovalMode \| null }` | 更新或清除（`null`）独立线程命令确认覆盖（`POST` 续聊同样支持可选 `commandApproval`）。 |
