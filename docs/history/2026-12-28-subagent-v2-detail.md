---
title: 模型驱动极简子 Agent V2 与 1:1 模型强度路由（历史档案）
domain: subagent
kind: history
status: superseded
truth_source: false
superseded_by: docs/domains/subagent/SPEC.md
packages: [packages/subagent, packages/llm, packages/ui]
updated: 2026-12-28
---

# 模型驱动极简子 Agent V2、1:1 模型强度路由与全局多 Agent 协同

> 日期：2026-12-28（基线 `c286e8f` 工作区） · 所属分支：`a-ai-feat-subagent-recovery`
> 本篇完整抽离整合了原 `adr/subagent-core-v2.md`、`subagent-01..06.md` 与 `reference/subagent*.md` 中关于 V2 重构（废弃静态 4 角色分类器与强制 JSON 取证、收敛为 `readonly`/`workspace` 与 3 个正交父工具、动态写锁、真实 HTML/应用交付、1:1 `ModelPicker` 模型与思考强度路由、开放 `todo_write` 规划清单卡）的全部内容及 305/305 回归和真实模型实测。

## 一、核心架构决策（S-013 · V2）

## 2026-12-28 · 模型驱动极简子 Agent V2、1:1 模型强度路由与全局多 Agent 协同（已实施，基线 `c286e8f` 工作区）

**决策**：采用方案 A（Model-Driven，零静态角色分类器）重构子智能体内核，并同步落地计算档位 1:1 模型强度路由与全局自动开启多智能体协同。

**背景与问题**：
- 旧版 4 角色静态分类器（`research` / `review` / `analysis` / `implementation` 工具白名单）与强制结构化取证 JSON（`factKeys` / `quote` / `reviewCandidate`）频繁造成合法工具 403 拒绝、分类死循环及 `.md` 单一文本交付偏好。
- 网页/应用等非文档交付需要子智能体直接产出可运行 HTML/代码及右侧网页产物（`create_artifact` / `deploy_app`）。
- 用户需要主子异构模型与思考强度选择操作 1:1 一致（例如主 Agent 为 Gemini、子 Agent 为 ChatGPT 及对应思考强度），且项目默认自动开启多智能体协同，不保留冗余开关按钮。

**最终方案**：
1. **极简权限模型**：废弃静态 4 角色白名单与强制 JSON 验收；仅保留 `access: "readonly" | "workspace"`，按 `ToolMeta.effect` 自动继承父工具，叠加 `isSensitivePath`、工作区边界、运行时动态写锁、`depth === 0`、Watchdog/LoopGuard/Compaction 护栏。
2. **父工具面收敛为 3 个正交工具**：`delegate_tasks`（`dispatch: "all" | "async"`、DAG `dependsOn`、支持文件与目录的 `writeScope`/`readScope`、内联 `context`、`modelTier`）、`manage_agents`（仅 `status` / `wait(all|any)` / `cancel` / `send` 四动作）与 `recover_subagent_tasks`。移除重复入口 `research`、`agent_signal`、`channel`、`feedbackTo`、`startWhen`、`fallbackKey`、`requiredFactKeys`、`background` 守护模式及跨分支只读去重阻断 `DelegatedLookups`。
3. **真实交付物与自由摘要**：子智能体支持 `create_artifact` / `deploy_app`（通过 `agent-loop/run.ts` 与 `subagents/route.ts` 接入真实 `emitArtifact` 与 `projectId`），返回最多 16,000 字符的自由自然文本摘要（取消强制 JSON 与 1,000 字符截断）。
4. **运行时动态写锁**：保留并强化 `acquireChildWrite` 动态互斥，避免提前写死静态单文件清单。
5. **1:1 模型与思考强度路由（方案 1）**：定义 `SubagentModelSelection = { model: string; effort: ReasoningEffort }` 与 `SUBAGENT_MODEL_TIERS = ["default", "fast", "strong", "maintenance"]`；抽出共享组件 `ModelPicker.tsx` 供主对话 `ComposerBar` 与右侧 `SubagentConsole` 1:1 复用，设置页同步 1:1 复刻 `DefaultModelRows`。
6. **全局默认开启多 Agent 与任务规划可视化**：移除前端开关及服务端 409 门控；开放子智能体 `todo_write` 工具（绕过 `effect: "control"` 限制并从 `PARENT_ONLY_TOOLS` 移出），在主对话与子智能体 `Trace` 中将任务规划清单卡固定置于「思考展开按钮」之下、详细思考过程之上。

**取舍与边界**：保留 SQLite 表结构向后兼容与历史枚举取值（`"readonly" | "workspace"` 与旧角色并存读取），降低迁移风险；代价是不再强制静态证据 JSON 核对，事实核验转为提示引导与模型自由摘要。默认保留本地未提交变更，不引入新进程模型或外部队列。

---

## 二、各模块 V2 同步说明（01–06）

### 入口与工具协议（01）

## 2026-12-28 · V2 同步说明（`c286e8f` 工作区）

- 父工具面已收敛为 3 个正交工具：`delegate_tasks`、`manage_agents`、`recover_subagent_tasks`；已移除 `research` 重复入口与子分支 `agent_signal`。
- `manage_agents` 仅保留 4 个动作：`status`、`wait`（`all` | `any`）、`cancel`、`send`。
- 全局默认自动开启多智能体协同，`packages/application/chat/src/index.ts` 固定 `multiAgent: true`，`apps/server/src/routes/api/sessions/[id]/agent/subagents/route.ts` 与 `packages/runtime/src/background.ts` 已移除 409 多 Agent 开关门控；`subagents/route.ts` 向子任务上下文透传真实 `emitArtifact` 与 `projectId`。
- `listSubagentThreads`（`ownership-claim.ts`）新增返回 `parentCallId`、`taskKey`、`writtenPaths`、`artifactIds`，驱动聊天主区域 Claude 风格派发卡片（`DelegationDispatchCards`）与右侧子智能体产出栏（`subagent-deliverables-bar`）。
- 前端已移除多 Agent 开关按钮（`ChatPane.tsx`、`Workspace.tsx`），设置页无多 Agent 开关；`ComposerBar.tsx` 与 `SubagentConsole.tsx` 共用 `ModelPicker.tsx` 保持 1:1 模型与思考强度选择一致。
- 项目采用「单进程持续对话」模型：侧栏点击项目直接打开其主会话（无独立 `ProjectHome` 仪表盘与「新建对话」按钮），项目下各并行任务作为子智能体线程运行，通过派发卡片与右侧工作台查看状态与产出物。

> **与 2026-12-29 目标定义的关系**：上述「全局默认开启 `multiAgent: true`」为拆分前的现行基线状态；后续将按 2026-12-29 目标定义拆分为「普通对话（体系 A：Subagent）」与「项目（体系 B：线程）」两套独立路径。

### 编排与动态写锁（02）

## 2026-12-28 · V2 同步说明（`c286e8f` 工作区）

- 废弃静态 4 角色分类准入、`DelegatedLookups` 跨分支只读阻塞、一对一 `feedbackTo` 联调槽位、`channel`、`startWhen`、`fallbackKey` 与 `background` 守护模式。
- `write-lock.ts` 新增运行时动态写锁 `acquireChildWrite`（配合 `RunningTask.activeWriteLocks` 释放），子任务在执行写入操作时按实际目标路径动态加锁互斥，保留「独占写入」语义并兼容既有静态批次预检。
- `task-board.ts`、`task-scheduler.ts`、`workflow-engine.ts` 与 `plan-compiler.ts` 精简为支持 `dispatch: "all" | "async"`、DAG `dependsOn`、目录/文件级 `writeScope`/`readScope`、内联 `context` 与 `modelTier`（`default` / `fast` / `strong` / `maintenance`）。
- `makeSubagentResolver`（`packages/llm/src/index.ts`）按 `resolveSubagentModel` 解析结果透传 `reasoningEffort: resolved.effort`，支持主/子异构模型与思考强度组合。

### 契约与自由摘要（03）

## 2026-12-28 · V2 同步说明（`c286e8f` 工作区）

- `role-budget.ts`、`task-contract.ts`、`result-contract.ts` 切换至 V2 极简契约：以 `access: "readonly" | "workspace"` 替代 4 角色工具白名单分类，移除 `RESEARCH_SPEC` 与 `SIGNAL_SPEC`；保留旧枚举取值仅用于兼容读取历史数据与 trace 投影。
- 移除强制结构化取证 JSON（`factKeys` / `quote` / `reviewCandidate`）及 `requiredFactKeys` 验收门槛；改为允许最多 16,000 字符的自由自然文本摘要并记录 `artifactIds`，支持真实 HTML/网页/代码交付物。
- `delegate_tasks` 精简为 `dispatch: "all" | "async"`、`dependsOn`、`writeScope`/`readScope`（支持文件与目录）、内联 `context` 与 `modelTier`。

### 护栏与 `todo_write` 开放（04）

## 2026-12-28 · V2 同步说明（`c286e8f` 工作区）

- `capability-scope.ts` 改为基于 `resolveToolMeta`（直接自 `packages/tool-runtime/src/types.ts` 导入）的 `ToolMeta.effect` 自动继承父工具，叠加 `isSensitivePath` 与工作区边界校验。
- 为全部子智能体开放 `todo_write` 工具（从 `PARENT_ONLY_TOOLS` 移出，并在 `effect: "control"` 下显式放行），以支撑主/子对话统一的「任务规划清单」卡片。
- `writeScope` / `readScope` 支持目录与文件；`run_python` 与 `run_command` 均允许 `seatbelt` 与 `docker` 沙箱。
- `context-boundary.ts` 支持内联 `context` 文本继承，并简化 `validateChildCompaction`。

### 子执行引擎与产物交付（05）

## 2026-12-28 · V2 同步说明（`c286e8f` 工作区）

- `child-prompt.ts` 移除旧强制 JSON/取证样例与 `SIGNAL_SPEC` 提示，加入真实交付物（HTML/代码/网页产物而非强制 `.md`）与 `todo_write` 步骤规划引导。
- `child-runner.ts` 与 `scoped-tool-executor.ts` 接入真实 `emitArtifact` 与 `projectId`（支持 `create_artifact` / `deploy_app`），取消 `workspace` 下 `write_file`/`edit_file` 的额外 `confirm` 确认，移除 `reviewCandidate`、`DelegatedLookups`、`agent_signal` 与 2.5s 流式同步写 SQLite 节流刷库。
- `child-maintenance.ts` 同步简化压缩校验逻辑，保留预算与取消信号护栏。

### 存储兼容与线程投影（06）

## 2026-12-28 · V2 同步说明（`c286e8f` 工作区）

- SQLite 表结构 100% 向后兼容，未新增破坏性迁移。
- `runtime-types.ts` 新增 `projectId`、`emitArtifact`、`acquireWriteLock`、`resolveExplicitModel` 与 `RunningTask.activeWriteLocks`，用于支撑子任务真实产出物发布、运行时动态写锁释放与显式模型路由。
- `ownership-claim.ts` 的 `listSubagentThreads` 扩展返回 `parentCallId`、`taskKey`、`writtenPaths`、`artifactIds`，供前端渲染派发卡片与子智能体产出栏。
- `workflow-store.ts` 同步适配 V2 精简状态与任务模型。

---

## 三、V2 数据字典、函数/组件索引与回归实测

## 2026-12-28 · V2 数据字典增量（`c286e8f` 工作区）

以下为本轮 V2 模型驱动重构、1:1 模型强度路由、派发卡片及任务规划清单新增或变更的核心类型与字段。

| 对象与定义位置 | 字段 / 类型 / 默认值 | 创建、消费、持久化与边界 |
| --- | --- | --- |
| `packages/protocol/src/lib/settings.ts` · `SubagentModelSelection` | `{ model: string; effort: ReasoningEffort }` | 由 `normalizeSubagentModels` 向后兼容解析（兼容旧纯字符串及新对象）；`resolveSubagentModel` 在非默认档位缺失时回退至 `default`，并按 `reasoningOptions` 校验 `effort`。持久化于用户设置，不直接进入子模型上下文。 |
| `packages/protocol/src/lib/settings.ts` · `SUBAGENT_MODEL_TIERS` | `["default", "fast", "strong", "maintenance"]` | 定义 1:1 模型与思考强度计算档位路由；设置页按该列表 1:1 复刻 `DefaultModelRows`。 |
| `packages/subagent/subagent-contract/src/role-budget.ts` · `SubagentAccess` | `"readonly" \| "workspace"` | V2 极简权限模型，替代原 4 角色静态工具白名单。结合 `ToolMeta.effect`、`isSensitivePath` 与工作区边界做运行期鉴权。 |
| `packages/conversation-trace/src/types.ts` · `SubagentTraceKind` | 新增 `"readonly" \| "workspace"`（保留历史枚举值） | 兼容历史会话 trace 投影与新 V2 子任务轨迹展示。 |
| `packages/subagent/subagent-recovery/src/runtime-types.ts` · `ResearchContext` | 新增 `projectId?: string`、`emitArtifact?: ...`、`acquireWriteLock?: ...`、`resolveExplicitModel?: ...` | 由 `agent-loop/run.ts` 与 `subagents/route.ts` 装配传入；仅存于当前进程执行链，不落盘、不序列化给模型。 |
| `packages/subagent/subagent-recovery/src/runtime-types.ts` · `RunningTask` | 新增 `activeWriteLocks?: Set<...>`（或动态锁释放句柄集合） | 跟踪运行中子任务通过 `acquireChildWrite` 持有的动态写锁；任务结算或取消时在 `finally` 中释放。 |
| `packages/subagent/subagent-recovery/src/ownership-claim.ts` · `listSubagentThreads` 返回项 | 新增 `parentCallId`、`taskKey`、`writtenPaths`、`artifactIds` | 供前端 `DelegationDispatchCards` 与 `SubagentConversation` 产出栏渲染任务归属、写入文件与 HTML/应用产物列表；缺省值向后兼容旧记录。 |
| `packages/subagent/subagent-contract/src/task-contract.ts` · `DELEGATE_SPEC` | 保留 `dispatch: "all" \| "async"`、`dependsOn`、`writeScope` / `readScope`（文件或目录）、内联 `context`、`modelTier`；移除 `background`、`channel`、`feedbackTo`、`startWhen`、`fallbackKey`、`requiredFactKeys` | 模型可见工具协议；同步移除 `RESEARCH_SPEC` 与 `SIGNAL_SPEC`。 |
| `packages/subagent/subagent-contract/src/result-contract.ts` · `TaskResult` | 支持最高 16,000 字符自由自然文本摘要与 `artifactIds` | 不再强制结构化取证 JSON、`factKeys`、`quote` 或 `reviewCandidate` 校验；支持真实网页/代码交付。 |

## 2026-12-28 · V2 函数与组件索引增量（`c286e8f` 工作区）

| 文件与入口 | 职责、调用与边界 |
| --- | --- |
| `packages/protocol/src/lib/settings.ts` · `normalizeSubagentModels` / `resolveSubagentModel` | 兼容对象与旧字符串格式解析 `SubagentModelSelection`，非默认档位缺失时回退 `default` 并按 `reasoningOptions` 校验 `effort`。 |
| `packages/llm/src/index.ts` · `makeSubagentResolver` | 解析子智能体模型时同步透传 `reasoningEffort: resolved.effort`，支持主/子异构模型+思考强度调用。 |
| `packages/subagent/subagent-orchestration/src/write-lock.ts` · `acquireChildWrite` | 运行时动态写锁获取入口，按实际写入路径与同会话/父轮/其他活跃子任务互斥，返回释放函数并登记至 `RunningTask.activeWriteLocks`。 |
| `packages/subagent/subagent-guardrails/src/capability-scope.ts` · `capabilityScope` | 直接从 `packages/tool-runtime/src/types.ts` 导入 `resolveToolMeta`（避免测试夹具 mock `index.ts` 缺失导出），按 `ToolMeta.effect` 自动继承父工具；从 `PARENT_ONLY_TOOLS` 移出并显式放行 `todo_write`；`run_python`/`run_command` 均开放 `seatbelt` 与 `docker`。 |
| `packages/subagent/subagent-orchestration/src/tool-adapter.ts` · `manage_agents` | 收敛为 4 动作：`status`、`wait`（`all` \| `any`）、`cancel`、`send`。已移除 `RESEARCH_SPEC`、`SIGNAL_SPEC` 与图修改/信箱历史等旧动作。 |
| `packages/subagent/subagent-recovery/src/ownership-claim.ts` · `listSubagentThreads` | 聚合线程列表时同步返回 `parentCallId`、`taskKey`、`writtenPaths`、`artifactIds`。 |
| `packages/ui/src/components/shared/ModelPicker.tsx` · `ModelPicker` | 自 `ComposerBar.tsx` 抽取的共享模型与思考强度选择器（支持可选 `followMain` 动作），1:1 复用于主对话 `ComposerBar.tsx` 与右侧 `SubagentConsole.tsx`。 |
| `packages/ui/src/components/chat/ChatPane.tsx` · `DelegationDispatchCards` | 在对话流内渲染 Claude 风格子智能体派发卡片（`{brief} 已分发给 {agentName}`、实时状态、文件/产物计数），点击经 `onOpenSubagent` 在右侧 `RightWorkbench` 打开对应子智能体。 |
| `packages/ui/src/components/subagent/SubagentConversation.tsx` · `subagent-deliverables-bar` | 在子智能体对话面板内渲染可点击的产出物与写入文件栏（HTML/网页/应用产物与磁盘文件）。 |
| `packages/ui/src/components/trace/Trace.tsx` · 任务规划与思考三层布局 | 固定按「顶行（思考展开按钮 + `{done}/{total} steps` 进度胶囊）→ 中层（圆角任务规划清单卡 `.trace-plan-card`）→ 底层（点击展开的详细思考过程与工具轨迹）」渲染，主对话与子智能体嵌套面板均生效（修复 `namesOnly` 隐藏推理正文）。 |
| `packages/ui/src/components/project/ProjectModal.tsx` / `ProjectHome.tsx` | 新建项目弹窗集成顶部 `IconPicker`、分组配置（基本信息 / 协作与上下文 / 存储位置）与「多智能体默认开启」说明并持久化 `icon`；项目主页芯片展示记忆模式、共享状态、`rulesFile` 与「多智能体协同已就绪」。 |

## 2026-12-28 · V2 模型驱动重构与 UI 升级回归（`c286e8f` 工作区）

- **清理 6 个仅面向 V1 静态分类器/强制取证的废弃测试文件**：`background-host.test.mjs`、`brute-force-audit.test.mjs`、`brute-force-round2.test.mjs`、`brute-force-round3.test.mjs`、`brute-force-round4.test.mjs`、`brute-force-round5.test.mjs`。
- **更新 13 个子智能体测试文件与 4 个跨包测试**：对齐 `access: "readonly" | "workspace"`、运行时动态写锁（「独占写入」文案）、`DELEGATE_SPEC` 必填项 `["purpose", "objective", "tasks"]`、`ChildCapacity` 键 `{ global, user, session, provider, commands }`、`reconcileWriteReview` 409 条件、`SubagentModelSelection` 1:1 算力档位与思考强度路由（`runtime-hardening.test.mjs`）、trace 类型（`conversation-trace.test.mjs`）、聊天上下文规则（`context-rules.test.mjs`）及前端逻辑（`ui-logic.test.mjs`）。
- **单次全量验证通过**：`check-dependencies.ts` + `tsc -p vendor/tsconfig.json` + `tsc --noEmit` + `node scripts/build.mjs` + `node --experimental-strip-types --test --test-timeout=45000 tests/*.test.mjs packages/**/test/*.test.mjs apps/**/test/*.test.mjs vendor/cordis/tests/*.test.mjs` → **`305/305` 通过（0 失败、0 取消、0 跳过，耗时 50.20s）**。
- **隔离真实模型端到端实测**（`v2-live-eval.mjs`，本地网关 `http://127.0.0.1:3425`，模型 `workbuddy/deepseek-v4.1-flash`，密钥脱敏 `m***e`，无 Mock，数据目录 `/tmp/a-ai-v2-live-d7vEkf` 已清理）：
  - **S1（3 分支待办应用）**：`classifier403s: 0`、`parentToolErrors: 0`，`parentToolCalls: ["todo_write", "delegate_tasks"]`，3 个 `workspace` 子任务按 DAG 排队，实际产出 `docs/research.md`（40,582 B）、`output/todo.html`（39,722 B）及 HTML 产物 `待办清单（单文件可运行）.html`（41,038 B）；因生成体积较大在 180s 脚本超时截断。
  - **S2（番茄钟真实网页交付）**：`classifier403s: 0`、`parentToolErrors: 0`，子任务 `written: 2, artifacts: 1`，实际产出 `output/pomodoro.html`（22,920 B）与右侧 HTML 产物 `番茄钟_·_专注计时.html`（26,249 B）；150s 时已完成文件与产物落盘，收尾阶段触及脚本超时。
  - **S3（`dispatch="async"` + `manage_agents`）**：**`done: true`（38.97s）**，`classifier403s: 0`、`parentToolErrors: 0`，2/2 `readonly` 子任务 `completed`。
- **浏览器视觉验收**：未执行。
