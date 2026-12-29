---
title: 上下文工程、共享协议与分页回读工程规范
domain: context
kind: spec
status: current
truth_source: true
packages: [packages/context-engine, packages/protocol, packages/memory, packages/system-prompt]
updated: 2026-12-30
---

# 上下文工程、共享协议与分页回读工程规范

## 1. 职责边界、非目标与依赖红线

- **核心职责**：
  1. 浏览器与服务端唯一共享的协议契约、配置归一化与预算算法（`packages/protocol/src/`）。
  2. 系统提示词分层拼装与项目总控台/普通对话提示词分流（`packages/system-prompt/src/prompt.ts`）。
  3. 上下文窗口组装、前缀缓存稳定化、历史消息裁剪与摘要压缩（`packages/context-engine/src/`）。
  4. 用户全局记忆与项目独立记忆读写、轮末自动反思提取（`packages/memory/src/`）。
- **非目标**：SQLite 表结构定义与 `readToolResult` 磁盘查询实现归 [Storage SPEC](../storage/SPEC.md)；`read_file`/`read_document`/`read_tool_result` 工具包装归 [Runtime SPEC](../runtime/SPEC.md)；子任务 `excerpts` 维护归 [Subagent SPEC](../subagent/SPEC.md)。
- **硬性依赖红线**：`packages/protocol/src` 被 `packages/ui` 与 `apps/web` 直接引用，**绝对禁止导入任何 `node:*` 模块或服务端包**（由 `scripts/check-dependencies.ts` 强制阻断）。

## 2. 文件级源码地图

| 源码路径 | 核心导出 / 职责 | 运行位置与边界 |
| --- | --- | --- |
| `packages/protocol/src/lib/shared.ts` | `StoredMessage`、`SessionMeta`、`Artifact`、`AgentEvent`、`ToolStatus`、`ErrorKind` | 前后端共享核心类型 |
| `packages/protocol/src/lib/settings.ts` | `Settings`、`SubagentModelSelection`、`CommandApprovalMode`、`SUBAGENT_MODEL_TIERS`、`normalizeSettings()`、`resolveSubagentModel()`、`resolveReasoningSummaryModel()` | 配置结构与向后兼容归一化 |
| `packages/protocol/src/lib/tool-result-budget.ts` | `readPageBudget()`、`fitReadPage()`、`safePageEnd()` | 生产端分页与存储卸载共用的单页预算算法 |
| `packages/protocol/src/lib/outputs.ts` | `normalizeOutputPath()`、`collectChangedPaths()`、`collectOutputs()`、`View` | 统一规范化 `/workspace/`、`./`、反斜杠与越界路径 |
| `packages/protocol/src/lib/reasoning.ts` | `inferModelReasoningFormat()`、`displayReasoning()`、`ReasoningFormat`、`ReasoningMode` | L0→L2 思考格式静态判定与 UI 展示选择器 |
| `packages/protocol/src/lib/reasoning-effort.ts` | `ReasoningEffort` | 思考强度枚举定义 |
| `packages/protocol/src/lib/attachments.ts` | `splitAttachments()` | 消息正文与附件标记拆分 |
| `packages/protocol/src/lib/message-tags.ts` | 消息标签常量 | 系统/补充/反馈标记解析 |
| `packages/protocol/src/lib/task-requirements.ts` | `taskRequirementsUpdate()`、`MAX_TASK_REQUIREMENTS_CHARS` | 任务要求增量提取与长度限额 |
| `packages/protocol/src/lib/tokens.ts` | Token 估算纯函数 | 统一字符 → Token 估算口径 |
| `packages/protocol/src/lib/agentIcons.ts` | Agent 图标元数据 | 与 `docs/assets/icons/agent-icons/` 对应 |
| `packages/protocol/src/agent-events.ts` | `AgentTurnOutcome` 及 SSE 事件结构 | 服务端 → 前端流式契约 |
| `packages/protocol/src/browser.ts` | `BrowserRequest`、`BrowserInput`、`BrowserFrame` | 右栏 Chromium 网页浏览协议 |
| `packages/protocol/src/dispatch.ts` | `bindAgentDispatch()` | 请求派发上下文绑定 |
| `packages/protocol/src/markdown-task.ts` | Markdown 任务解析 | 清单语法辅助 |
| `packages/protocol/src/plan.ts` | 计划结构类型 | `todo_write` 共享契约 |
| `packages/protocol/src/workspace-app.ts` | `WorkspaceAppSummary` | 工作区 Web 应用元数据 |
| `packages/context-engine/src/context.ts` | 上下文构建、跨轮剥离 `reasoning`、工具结果指针替换、最终裁剪 | 仅操作出站请求副本，永不破坏 SQLite 原文 |
| `packages/context-engine/src/summary.ts` | 长历史摘要压缩 | 压缩旧消息，保留近期轮次与关键事实 |
| `packages/context-engine/src/working-state.ts` | 本轮工作状态投影 | 跟踪任务状态与目标上下文 |
| `packages/memory/src/memory.ts` | `getMemory()`、`saveMemory()`、`memoryPrompt()` | 全局/项目级记忆读写与提示词注入 |
| `packages/memory/src/reflect.ts` | `reflect()` | 轮末后台反思提取长期偏好/事实 |
| `packages/system-prompt/src/prompt.ts` | 系统提示词模板 | 固定前缀段、工具约束、环境说明、普通对话 vs 项目总控台分流 |

## 3. 架构拓扑与端到端流程图

### 图 1 · 系统提示词多层装配与上下文预算裁剪流

```mermaid
flowchart TB
  subgraph S1["Stage I · 稳定前缀与动态背景"]
    SYS["system-prompt/prompt.ts\n(固定核心规则 · 利于 Prefix Cache)"] --> ASM["context-engine/context.ts"]
    MEM["memory + projectRules + activeSkills"] --> ASM
    ENV["env.ts 环境快照\n(30min 缓存)"] --> ASM
    TOOLS["toolsFor(history)\n(固定 RAW 注册表顺序)"] --> ASM
  end

  subgraph S2["Stage II · 历史净化与分档替换"]
    HIST["SQLite 原始消息历史"] --> STRIP["跨轮剥离历史 reasoning\n(仅同轮工具调用保留原文)"]
    STRIP --> PTR["大工具回执替换为指针\n(fields + preview, 原文留库)"]
    PTR --> ASM
  end

  subgraph S3["Stage III · 预算守门与压缩"]
    ASM --> CHK{"估算总 Token >\n模型可用窗口?"}
    CHK -->|否| OUT["出站 ChatRequest.messages"]
    CHK -->|是| COMP["context-engine/summary.ts\n(压缩旧轮次 / 保留头尾与系统提示)"]
    COMP --> FINAL["合并工具目录后最终裁剪\n(单条超长用户消息亦执行裁切)"]
    FINAL --> OUT
  end

  classDef src fill:#475569,color:#fff
  classDef core fill:#4F46E5,color:#fff
  classDef gate fill:#D97706,color:#fff
  classDef run fill:#0D9488,color:#fff
  classDef out fill:#7C3AED,color:#fff
  class SYS,MEM,ENV,TOOLS,HIST src
  class ASM core
  class CHK gate
  class STRIP,PTR,COMP,FINAL run
  class OUT out
  style S1 stroke-dasharray:5 3
  style S2 stroke-dasharray:5 3
  style S3 stroke-dasharray:5 3
```

### 图 2 · 生产端分页 → 主轮卸载/回读 vs 子轮证据回读双链路时序图

```mermaid
sequenceDiagram
  autonumber
  participant Tool as 读取工具 (read_file / read_document)
  participant Budget as tool-result-budget.ts
  participant Main as 主轮 (store / tool-results.ts)
  participant Child as 子轮 (child-runner / context-boundary)
  participant DB as SQLite (messages)
  participant LLM as 模型上下文

  Tool->>Budget: readPageBudget(contextWindow)
  Budget-->>Tool: min(48000, max(256, floor(window * 0.4)))
  Tool->>Budget: fitReadPage(size, budget, render)
  Note over Budget: 首轮渲染整页；超限则正长度前缀二分缩短\n经 safePageEnd 防止切断 UTF-16 代理对

  par 主轮路径
    Tool-->>Main: 生成带 startLine/endLine/nextOffset/nextColumn 页
    Main->>Main: describeToolResult(name, content, contextWindow)
    alt 未超分档阈值 (16k/32k/48k/4k)
      Main-->>LLM: 正文直接内联
    else 严格超限
      Main->>DB: 原文完整落库 (不截断)
      Main-->>LLM: 仅注入指针元数据 (fields + preview)
      LLM->>Main: 调用 read_tool_result(resultId, offset, limit, query?)
      Main->>DB: 校验当前用户会话读取权 + 按码点分页
      Main-->>LLM: 命中片段 / 页正文 (走内联白名单，防二次卸载!)
    end
  and 子轮路径
    Tool-->>Child: 返回整页 JSON 或 documentExcerpt 文本
    Child->>Child: 写入本任务私有 excerpts Map (带证据编号 E*)
    Child->>Child: boundedContext 仅压缩出站请求副本
    LLM->>Child: 调用 read_evidence(evidenceId, query?, offset?)
    Child-->>LLM: 从本任务 Map 按码点回读 (受子模型单页预算约束)
  end
```

### 图 3 · 分页回读与历史降级

```mermaid
flowchart LR
  subgraph I["Stage I · 定位"]
    REF["工具引用"] --> OWNER{"会话归属有效"}
    OWNER -->|否| DENY["拒绝读取"]
  end
  subgraph II["Stage II · 数据源"]
    OWNER -->|是| LOOKUP{"主轮或子任务"}
    LOOKUP -->|主轮| DB["持久化回执"]
    LOOKUP -->|子轮| MEM["任务私有摘录"]
  end
  subgraph III["Stage III · 回读"]
    DB --> FOUND{"正文可定位"}
    MEM --> FOUND
    FOUND -->|否| LOST["返回缺失信息"]
    FOUND -->|是| PAGE["按预算取页"]
    PAGE -.下一页游标.-> REF
  end
  classDef input fill:#475569,color:#fff
  classDef core fill:#4F46E5,color:#fff
  classDef data fill:#7C3AED,color:#fff
  classDef run fill:#0D9488,color:#fff
  classDef risk fill:#E11D48,color:#fff
  class REF input
  class OWNER,LOOKUP,FOUND core
  class DB,MEM data
  class PAGE run
  class LOST,DENY risk
  style I stroke-dasharray:5 3
  style II stroke-dasharray:5 3
  style III stroke-dasharray:5 3
```

## 4. 端到端调用链逐阶段拆解

1. **预算计算（同步纯函数）**：`readPageBudget(contextWindow)` 统一被工具生产端（`packages/tools/src/files.ts`、`documents.ts`、`read-tool-result.ts`）、存储判定端（`packages/storage/src/tool-results.ts`）与子任务回读端（`packages/subagent/subagent-guardrails/src/context-boundary.ts`）共享。
2. **`read_file` 超长单行处理（异步 I/O + 同步切片）**：优先按完整行分页；若第一行本身超过预算，启用 `column`（0-based UTF-16 偏移）并返还 `nextOffset` + `nextColumn`，确保调用方不卡死在超长 minified JSON 上。
3. **`read_document` 文档提取分页**：异步解析 PDF/DOCX/XLSX/PPTX 后，按同一字符（`160,000` UTF-16 单元）与 token 上限切页，续读必须保持相同 `pages`/`sheet` 参数。
4. **卸载与回读边界**：`describeToolResult` 在写入历史消息时决定是否附带卸载指针；`read_tool_result` 的 `query` 最多 `200` 字符，按行返回首个命中附近最多 `2,048` 码点（并受单页预算 1/4 约束）。
5. **记忆与反思闭环**：`getMemory` / `getProjectMemory` 在轮前注入提示词；轮末后台 `reflect()` 仅在显式配置 `settings.subagentModels.maintenance` 时使用维护小模型，未配置则沿用当前会话模型，绝不擅自降低用户思考强度。

## 5. 运行期内存对象与生命周期

- **无状态纯计算模块**：`packages/protocol/src/lib/*` 全部无进程内可变状态，可在浏览器与服务端安全同构执行。
- **子任务私有 `excerpts: Map<string, string>`**：仅在单个子任务尝试生命周期内驻留内存，不跨任务共享；任务结算后释放（见 [Subagent SPEC](../subagent/SPEC.md)）。
- **记忆与设置缓存**：每次请求从 SQLite 读取并经 `normalizeSettings` 清洗，旧字符串格式模型配置（如旧版 `subagentModels`）向后兼容解析为 `{ model, effort }`。

## 6. 失败路径、兼容性与安全边界

- **跨用户隔离**：`readToolResult(userId, sessionId, ...)` 强制校验当前用户对目标会话拥有读取权且消息未被历史分支替代，越权统一返回 `null`（工具层转错误）。
- **窗口极小防崩溃**：当 `contextWindow` 过小导致最小回执元数据都放不下时，`fitReadPage` 返回 `undefined`，由工具层显式报错，绝不无限循环或输出非法 JSON。
- **历史数据兼容**：旧消息不批量重算 `toolResult` 卸载字段；旧 `settings` 缺失新增字段时回退安全默认值。全局 `Settings.commandApproval` 默认 `readonly`，缺失或非法时使用默认值，会话覆盖为空时继承全局。
- **路径与附件安全**：`normalizeOutputPath` 统一剥离 `/workspace/` 与 `./` 前缀并拒绝 `..` 越界与非法字符；`read_file` / `read_document` 保留敏感路径拦截。

## 7. 关键阈值与分档内联常量表

| 类别 | 内联上限（Token 估算） | 适用工具 / 说明 |
| --- | ---: | --- |
| 普通工具 | `16,000` | 默认档位（再与 `readPageBudget(contextWindow)` 取小） |
| 检索与网页工具 | `32,000` | `grep`、`glob`、`list_files`、`web_search`、`web_fetch` |
| 大文件/文档读取 | `48,000` | `read_file`、`read_document` |
| 委派回执 | `4,000` | `delegate_tasks`、`manage_agents`、`recover_subagent_tasks` |
| 单页字符硬上限 | `160,000` UTF-16 单元 | `read_file`、`read_document`、`read_tool_result` 默认 `64,000` |
| 子任务 `read_evidence` | `64,000` 码点 | 按 `contextWindow` 单页预算动态收紧 |

## 8. 已知坑、验证命令与关联文档

- **已知坑**：原文件仍整份读入 Node 内存后再切页，分页降低的是**模型输入 Token**，而非宿主机读文件内存峰值。
- **已知坑**：多个大页并行返回时，总 Token 仍可能超过整轮余额，从而触发后续历史压缩。
- **已知坑**：`read_file` / `read_document` 不锁定文件快照，跨页续读期间若磁盘文件被修改，行号可能偏移。
- **验证命令**：
  - `node --experimental-strip-types --test packages/context-engine/test/*.test.mjs`
  - `node --experimental-strip-types --test packages/subagent/subagent-guardrails/test/context-compaction.test.mjs`
  - `pnpm check:dependencies`
- **关联文档**：[protocol-types.md](../../_generated/protocol-types.md)（全量自动生成字典） · [2026-12-28 读取预算档案](../../history/2026-12-28-read-budget-and-evidence-readback.md) · [2026-12-25 项目全景档案](../../history/2026-12-25-project-architecture-overview.md)
