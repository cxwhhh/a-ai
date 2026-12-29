---
title: A.ai 项目全景与架构指南（2026-12-25 复核版）
domain: context
kind: history
status: superseded
truth_source: false
superseded_by: docs/domains/context/SPEC.md
packages: [packages/context-engine, packages/protocol]
updated: 2026-12-25
---

# A.ai 项目全景与架构指南

> 所属分支：`a-ai-scan_entire_project`（上下文与全景） · 关联全景图件：[总览 PNG](../diagrams/architecture/A.ai-Architecture-Overview.png) · [矢量 SVG](../diagrams/architecture/A.ai-Architecture-Vector.svg) · [超高清 PNG](../diagrams/architecture/A.ai-Architecture-UltraHD.png) · [Rev02 超高清 PNG](../diagrams/architecture/A.ai-Architecture-Rev02-UltraHD.png) · [Draw.io 源文件](../diagrams/architecture/A.ai-Architecture-Detailed.drawio)

![A.ai 全景架构总览](../diagrams/architecture/A.ai-Architecture-Overview.png)

> 初稿写于 2026-11-26，来自 `scan_entire_project` 分支。
>
> 2026-12-25 根据四个分支共同的 `51ced3c`（`v0.2.1`）复核主链路、工具、上下文与子任务。本文用于定位源码，涉及运行限制时请同时核对部署配置。

---

## 一、项目一句话定位与核心技术栈

**A.ai** 是一个**可查看执行过程、可交付文件、支持多 Agent 协作与隔离沙箱的全栈 AI Agent 工作台与自研 Agent Harness（执行框架）**。

项目由 Next.js 原型演进为 **Node HTTP Host + Vite 前端 + Cordis 插件容器**。服务端持有执行任务，客户端通过 SSE 观察进度。理解断线恢复时，需要分清浏览器重连和服务进程重启。

| 维度 | 技术选型与约束 |
| --- | --- |
| 运行时与包管理 | Node.js `>=22.13`（推荐 Node 24）、`pnpm@11.10.0` workspace、TypeScript `5.9.3` |
| 服务端 | 零框架自研 `node:http` ↔ Web Fetch 适配（`esbuild` 打包单文件 `dist/server/server.mjs`） |
| 数据存储 | Node 原生 `node:sqlite`（`DatabaseSync`），WAL 模式，默认 `.data/a.db`，可用 `A_DATA_DIR` 指定数据目录 |
| 插件/IoC 容器 | 本地源码维护 `@A-ai/cordis` 4.1.0 + `@a-ai/cosmokit` 1.9.0（源自 `deepseek-harness@39163dd30f`） |
| 前端工作台 | React 19 + Vite 8，组件与 CSS 主要位于 `packages/ui/src`，`components/shadcn` 中有本地组件实现 |
| 桌面端与 CLI | Electron + `electron-builder`（NSIS/DMG 与自动更新），Node CLI |
| 文档与网络依赖 | `@anthropic-ai/sdk`、`undici`（自定义公网 DNS 防 SSRF）、`pdfjs-dist`、`mammoth`、`docx`、`pptxgenjs`、`jszip` |
| 沙箱与部署 | Docker 容器（`Dockerfile` + `Dockerfile.sandbox` + `docker-compose.yml`）、macOS `sandbox-exec`（Seatbelt）、Local |

---

## 二、仓库目录地图与分层边界

```text
a-ai/
├── apps/                        # 4 种运行形态入口
│   ├── server/                  # 自研 Node HTTP / SSE Host、路由与 SPA 托管
│   ├── web/                     # Vite + React 薄入口（强依赖服务端注入 #bootstrap）
│   ├── desktop/                 # Electron 桌面端（云端 / 本机项目 / 旧本机三模式 + 自动更新）
│   └── cli/                     # 零依赖命令行客户端（help/sessions/send/follow/stop）
├── packages/                    # 27 个顶层功能目录
│   ├── runtime/                 # Cordis 根容器装配（bootstrap.ts）与内置 Agent 插件
│   ├── agent-core/              # Agent 实例作用域（agent/）与内存排队收件箱（inbox/）
│   ├── agent-registry/          # 单进程活体 Agent 实例注册表与并发创建去重
│   ├── scheduler/               # 运行调度与 20,000 帧 SSE 环形缓冲（断线零漏帧重连）
│   ├── agent-loop/              # ReAct 主循环、参数自愈、防死循环、环境分层、审批挂起
│   ├── subagent/                # 子任务契约、权限、子循环、编排与恢复
│   ├── context-engine/          # 请求预算、历史投影、结构化摘要与工作状态
│   ├── system-prompt/           # 主 Agent 与多 Agent 委派系统提示词
│   ├── llm/                     # 多模型适配（Anthropic / OpenAI Chat & Responses / Mock）与出站策略
│   ├── tool-runtime/            # 工具注册、validate 外壳、load_tools 按需加载、AgentTools 隔离
│   ├── tools/                   # 内置工具实现，注册清单见 tool-runtime
│   ├── terminal-runtime/        # 终端会话、后台运行与输入输出
│   ├── permissions/             # 危险操作挂起审批（5 分钟超时，支持本会话放行）
│   ├── sandbox/                 # 执行后端、网络请求约束与临时存储
│   ├── verifier/                # Python 及可识别的构建、测试等命令结果校验
│   ├── storage/                 # SQLite 数据库初始化、迁移与读写
│   ├── storage-manager/         # 独立临时存储与测试/测评资源生命周期治理（P0~P3）
│   ├── session/                 # 会话门面、插件选择、归档准入、模型选择、写前文件检查点恢复
│   ├── session-projection/      # 纯计算事件投影与已消费工作对账
│   ├── conversation-trace/      # 脱敏 gzip 轨迹采集、前缀 Diff 诊断、TTFT 与吞吐统计
│   ├── telemetry/               # 独立命令审计日志（audit_log，不随会话删除）
│   ├── memory/                  # 全局/项目长期记忆与门控反思（reflect）
│   ├── skills/                  # 内置与自学习技能（Dice 相似发现、版本回滚、低成功率自动降级）
│   ├── workspace/               # 统一路径解析、原子写、对话级工作区隔离、账号应用运行时
│   ├── protocol/                # 前后端共享协议（AgentEvent、Settings、输出收集、工作区应用契约）
│   ├── application/             # 6 个业务用例包（chat/groups/projects/settings/usage/users）
│   └── ui/                      # React 工作台组件、客户端状态与事件流
├── vendor/                      # 本地源码维护的 cordis + cosmokit（scripts/sync-vendor.ts 同步）
├── scripts/                     # 构建、客户端依赖边界检查、Electron 打包钩子
├── patches/                     # pnpm 补丁（app-builder-lib@26.17.0.patch）
├── evals/                       # 自动化评测脚本、默认题库与专项题库
├── tests/                       # 跨包集成测试与共享运行时夹具
├── docs/                        # 更新日志、学习笔记、架构指南与专项方案
└── font-workshop/               # 根目录独立附带的 Python 原创造字实验（与 A.ai 主代码零引用）
```

### 硬性分层规则
- **客户端依赖守卫**（`scripts/check-dependencies.ts`）检查客户端源文件中的静态、非纯类型导入。新增浏览器依赖时核对允许的包与目录，动态加载路径还需单独检查。
- **构建产物**（`scripts/build.mjs`）：Vite 输出前端至 `dist/server/web`，esbuild 将服务端（内联本地 Cordis）输出至 `dist/server/server.mjs`，CLI 输出至 `dist/cli/main.mjs`。

---

## 三、端到端主链路架构

```mermaid
flowchart LR
  U["Web / Desktop / CLI"] -->|"HTTP + SSE"| S["apps/server (node:http)"]
  S --> A["application/chat<br/>(版本校验 / RunScope / 归档准入)"]
  R["runtime/bootstrap (Cordis)"] --> REG["Agent Registry / Factory"]
  A --> REG
  A -->|"acquire"| SC["Scheduler / ScheduledRun"]
  A -->|"取得执行权后调用"| L["agent-loop/run.ts"]
  L -->|"增量事件"| SC
  L --> CTX["context-engine"]
  L --> LLM["packages/llm<br/>(Anthropic / OpenAI / Responses / Mock)"]
  L --> TR["tool-runtime (校验与派发)"]
  L --> SA["subagent (分工、权限与恢复)"]
  TR --> SB["sandbox + storage-manager<br/>(Docker / Seatbelt / Local)"]
  L --> DB["storage (node:sqlite)"]
  SA --> DB
  L --> CT["conversation-trace + telemetry<br/>(gzip 轨迹 / 审计 / 用量)"]
```

### 一次对话的核心流转
1. **接入与鉴权**。`apps/server/src/http.ts` 在 Node HTTP 与 Fetch 接口间转换请求和响应。`routes.ts` 将请求交给路由，受保护的入口通过 `currentUser(req)` 识别用户，再校验具体资源的归属。
2. **准入与版本校验**。在 `packages/application/chat/src/index.ts` 中从 `submitChat()` 开始读。应用层检查会话归档状态和修改版本，借助注册表取得或创建 Agent。编辑重发遇到 `409 history_conflict` 时，客户端回读会话并保留草稿。
3. **执行与连接**。应用层通过 `scheduler.acquire(agent)` 取得运行租约，调用 `runAgent()`，并把事件送入 `ScheduledRun`。页面刷新后可以通过 `GET /api/runs/:runId?after=<seq>` 补读。内存帧超过 20,000 时会裁掉最早的四分之一，游标过旧时按 409 提示重新加载。主动停止使用 `DELETE /api/runs/:runId`。
4. **收尾与后台任务**。每轮在 `RunScope` 中管理临时资源。符合条件时异步触发记忆反思 `reflect` 和技能提炼 `learnSkills`，收尾时释放资源。正常完成后才推进下一条排队消息。

---

## 四、核心子系统深度速览

### 1. 运行时装配、注册表与收件箱
- **Cordis 装配**。`packages/runtime/src/bootstrap.ts` 在启动阶段装配模型、宿主工具、队列时钟、插件、会话、调度器、子任务、存储和注册表等服务。停机时释放各自持有的资源。
- **实例级隔离**。`packages/agent-registry` 负责查找存活实例并合并并发创建请求。`packages/agent-core/agent/src/{factory,scope,lifecycle}.ts` 负责实例创建与恢复、身份与工具作用域、取消与清理。作用域控制服务可见性，命令的系统隔离由执行后端提供。
- **收件箱与时钟**（`packages/agent-core/inbox/src/`）：`QueueClock` 维护 Host 级 `(epoch, version)` 防前端乱序；`Inbox` 上限 20 条，区分 `next-turn`（排队）与 `next-step`（中途引导 `steer`），两阶段落库提交，中止时未消费引导退回排队。

### 2. Agent 主循环、验证器与崩溃恢复
- **ReAct 主循环**（`packages/agent-loop/src/run.ts`）：
  - **前缀缓存分层**（`env.ts`）：静态层 `envPrompt`（日期 + 30 分钟缓存的 Python/pip/CLI 探测）进系统提示词；动态层 `turnEnv`（当前时分 + 工作区最近 30 文件）每轮采一次、仅附请求副本末尾不落库。
  - **参数解析**。`args.ts` 对围栏、尾逗号等常见问题做有限修复，仍需通过工具的参数校验。
  - **串并行调度**：`ask_user` 独占本轮（混发直接整步 `skipped(protocol)`）；相邻只读工具并行（普通工具上限 6/批，委派归入首批）；写操作独占串行，任一写失败即触发后续依赖短路 `skipped(dependency)`。
  - **防死循环双保险**：`CallGuard`（同调用失败 2 次后第 3 次硬拦截）+ `Progress`（忽略 `purpose`，FNV-1a 哈希去重，连续 3 步无新结果注入 `stall` 反馈）；另有首步纯 `【规划】` 续跑不耗步数、步数过半提示、末步禁工具强总结。
- **验证闭环**。`packages/verifier/src/verify.ts` 跟踪 Python 执行以及可识别的构建、测试、检查命令和工作目录。例如，后台测试返回终端 ID 仅表明已启动，需从 `read_terminal` 等结果确认最终退出状态，才能据此判断是否通过。
- **写前文件检查点与崩溃恢复**（`packages/session/session-recovery/src/file-recovery.ts`）：`edit_file`/`write_file` 写前将 `(before_hash, expected_hash)` 落库 `agent_file_writes`；崩溃后用户续聊时核验磁盘 SHA-256（区分 `matches-expected`/`matches-before`/`changed`/`unreadable`），不自动回滚，并对 `changed`/`unreadable` 文件开启**下轮写入熔断**。
- **纯计算状态对账**（`packages/session-projection/src/`）：严格区分 `claimed`（已写入历史）与 `consumed`（实际进入模型请求），不凭自由文本猜结论。

### 3. 多 Agent / Subagent 编排（`packages/subagent`）
公共入口在 `packages/subagent/src/subagent.ts`。以“并行检查两个模块，再根据结果修改一个文件”为例，可以按以下顺序阅读。

1. `subagent-contract` 定义任务目标、依赖、角色、预算与结果格式。`research`、`review`、`analysis` 走只读路径。`implementation` 可以按授权范围写文件或执行命令。
2. `subagent-guardrails` 与 `subagent-child` 分别负责约束检查和子循环。实际可用能力还取决于父级授权、工具集合和任务范围。指定执行角色本身不能授予额外权限。
3. `subagent-orchestration` 处理依赖与派发。普通批次通过 `delegation-inbox.ts` 按完成先后接收结果，再按输入顺序返回。异步任务可通过 `manage_agents` 观察进度。两个检查任务都结束后，依赖它们的修改任务仍须满足依赖条件和写入权限。
4. `subagent-recovery` 处理恢复判定。后台任务启动接管前要核对期限、会话归属、模型和工具等条件。发生过写入或命令执行时，必须先核实副作用，避免重复执行。

进一步阅读[子 Agent 架构](./2026-12-02-subagent-v1-overview.md)与[测试索引](./2026-12-02-subagent-v1-api-baseline.md)。

### 4. 工具体系（`packages/tool-runtime` + `packages/tools`）
`packages/tool-runtime/src/index.ts` 中 `RAW` 列出 35 个工具，再加上 `makeLoadTools` 创建的 `load_tools`。其中 13 个工具列在 `DEFERRED`。每次请求还需结合授权与加载状态，主循环也可能额外提供 `research`、`delegate_tasks`、`manage_agents` 或 `recover_subagent_tasks`。
- **统一校验**。`prepare()`（`validate.ts`）为工具添加用途说明和参数检查。只读工具可以有限纠正输入，涉及副作用的工具采用更严格的校验。
- **按需加载**。`packages/tool-runtime/src/load-tools.ts` 提供加载入口。例如制作 PPT 时，模型先从目录选择 `write_document`，后续请求才带上完整参数说明。终端管理中的 `list_terminals`、`stop_terminal`、`write_stdin` 也按需加载。
- **执行环境**。文档读写和图表生成可独立于 Docker 使用，SQL 查询使用独立 Node 进程。持久模式的 Bash、Python 和环境探测共享入口目录。Docker 临时后台终端仅属于本轮 `RunScope`，输入需确认 `input_ready` 和审批。轮次结束会取消活动进程，保留的日志只能回读。参见[终端运行时架构](./2026-12-25-terminal-runtime-baseline.md)和[接口与测试索引](./2026-12-25-terminal-runtime-baseline.md)。

### 5. 上下文工程、长期记忆与自学习技能
- **上下文引擎**。重点阅读 `packages/context-engine/src/` 中的 `context.ts`、`summary.ts` 与 `working-state.ts`。原始历史保存在数据库，发给模型的内容按本步预算生成。
  - **请求视图**。`slim()` 精简旧轮内容。已登记的大型工具结果显示关键字段及消息 ID，委派结果还可以带分支预览。需要原文时使用 `read_tool_result`，避免把每次查询的整份结果反复发送。
  - **摘要边界**。默认软阈值取硬输入预算的 75% 和 64,000 token 中较小者，可通过 `A_COMPACT_TOKENS` 调整。`planCompact()` 优先保留最近两轮，超长单轮也可在合适的步骤边界分段，保留原始任务锚点。`summarize()` 对摘要中的引用做回检并限制尝试次数。
  - **历史检索**。`packages/storage/src/history-index.ts` 建立历史段落索引。先在授权范围内定位相关片段，再按需回读原始记录。跨会话检索还受项目范围限制。
  - **规则与任务要求**：项目可绑定工作区 `AGENTS.md`（`O_NOFOLLOW` + 16KB 强校验，失效即暂停本轮）；支持 `/任务要求`、`/清除任务要求` 持久化显式约束并置于摘要之后生效。
- **长期记忆**。`packages/memory` 区分全局、项目级和关闭三种模式，`reflect()` 按条件触发。显式任务约束、当前进度和长期偏好分别维护，避免把一次任务要求推广到所有项目。
- **自学习技能**。`packages/skills` 维护内置和用户技能。`learn.ts` 在符合条件时尝试提炼经验，目录筛选和 `load_skill` 决定何时向模型提供技能正文。

### 6. LLM 适配层（`packages/llm`）
- **4 个 Provider**：
  - `AnthropicProvider`：官方 SDK beta 流式，启用 `adaptive` 思考 + `block_binding: drop_block`（防压缩后签名失效 400）、顶层 `ephemeral` Prompt Cache、`eager_input_streaming` 及 `server-side-fallback`。
  - `OpenAICompatibleProvider`：原生 `fetch` + 手写 SSE，支持 DeepSeek `reasoning_content` 与不规范 `tool_call` 分槽自愈。
  - `OpenAIResponsesProvider`（`openai-responses.ts`）：对接 `/responses` 流（GPT-6 等工具调用），支持加密思考 `reasoning.encrypted_content` 同源重放与 6 档思考强度（`default/low/medium/high/xhigh/max`）。
  - `MockProvider`：免 Key 全链路演示 + `[A.ai:script]` 确定性测评剧本引擎 + 后台 `reflect/learn/compact` 模拟。
- **流结束与网络边界**。`requireModelEnd` 检查流是否正常结束。`packages/llm/src/providers/provider-fetch.ts` 限制重定向和私网访问。私网授权要核对桌面回环、`A_PRIVATE_MODEL_ORIGINS`、管理账号已保存的服务来源及连接测试时的显式权限。这里的配置只管理模型连接，Docker 沙箱联网另行控制。

### 7. 安全沙箱、存储治理、对话工作区隔离与账号应用
- **三层安全防线**（`packages/sandbox` + `packages/permissions`）：
  1. 路径穿越与敏感黑名单（`.ssh/.aws/.env/私钥`）+ 保守单命令只读分级（含管道/重定向/展开均需确认）；
  2. 人在回路挂起审批（5 分钟超时，支持 `allow` / `allow_session` / `deny`）；
  3. 执行后端按部署环境选择。Docker 使用容器约束，macOS 可用 `sandbox-exec`。Local 直接依赖宿主进程权限，不能假设与容器具有相同的隔离强度。
- **公网防 SSRF**（`packages/sandbox/src/public-fetch.ts`）：通过 `undici` `Agent` 自定义 `lookupPublic` 绑定校验过的公网 IP 直连（防 DNS Rebinding），统一解析 IPv4/IPv6/十六进制映射地址，限制解压后流上限 2 MiB，跨站 GET 清头、跨站写终止。
- **独立存储治理**。`packages/storage-manager` 管理测试与测评目录、轮次资源和清理策略。`packages/sandbox/src/docker-storage.ts` 管理临时执行环境与显式输出发布。清理前要区分临时文件、用户工作区以及待排查的失败现场。
- **对话级工作区隔离**（`packages/workspace/src/session-workspace.ts`）：每个对话独立目录 `.data/users/<userId>/session-workspaces/<sessionId>`，防同项目跨对话文件串扰；旧账号共享工作区文件通过「从旧工作区导入」显式按需引入。
- **账号应用（Workspace App）**（`packages/workspace/src/{apps,app-runtime}.ts`）：应用库统一托管在主服务受管目录 `DATA_DIR/workspace-apps/`；前端无凭据沙箱 `iframe` 经严格 CSP + `MessageChannel` 暴露 `window.aai.records`（乐观锁 CRUD）；缩略图通过 `/api/workspace-apps?thumbnail=1` + `WebThumbnail.tsx` 960px 静态首屏渲染。

### 8. SQLite 数据层与可观测性
- **按职责查表**。从 `packages/storage/src/db.ts` 的建表和迁移入口开始，事件契约和历史索引还涉及独立初始化。以下按用途列举。
  - 账号与组织：`users`、`auth_tokens`、`settings`、`groups`、`projects`、`sandbox_network`
  - 会话与历史版本：`sessions`（`history_revision` 乐观锁 + `workspace_ready_at`）、`messages`（`superseded_by` 非破坏性编辑）、`session_revisions`、`artifacts`、`artifact_versions`、`workspace_files`、`session_workspace_files`
  - Agent 运行与协作包括 `agent_plugin_selection`、`agent_model_selection`、`agent_file_writes`、`agent_events`、`subagent_tasks`（含 `chat_active`）和 `subagent_mail`。任务记录与分支之间的消息分别持久化。
  - 记忆、技能与检索：`memories`、`project_memories`、`skills`、`history_segments`、`history_segment_terms`
  - 观测与审计包括 `conversation_trace_entries`、`terminal_logs`、`audit_log` 和 `usage_log`。查询终端日志可了解历史输出，判断进程是否运行还需要检查当前运行时。
- **轨迹与分析**。`packages/conversation-trace` 记录请求与响应快照、同轮前缀差异、首字延迟等。排查缓存命中变化时，可先查看 `firstChanged` 和 `toolOrderChanged`。

### 9. 四端入口与前端工作台
- **Server**。`apps/server/src/routes.ts` 显式注册 API、兼容入口与更新下载路由。新增接口时同时检查路径注册、权限校验和客户端调用。
- **Desktop 与 CLI**。`apps/desktop` 负责窗口、会话分区和更新。`apps/cli` 提供会话列表、发送、跟随和停止等命令，可通过 `pnpm cli help` 查看用法。
- **Web 与工作台**。`apps/web` 是 Vite 入口。`packages/ui/src/components/workspace/Workspace.tsx` 组织工作台，`chat` 处理对话，`outputs` 展示产出物，`trace` 和 `subagent` 分别展示执行轨迹与子任务，`settings` 管理配置。

---

## 五、开发、检查、测试与部署常用命令

```bash
# 1. 安装依赖（含开发依赖，新拉取分支含新包时务必先跑）
pnpm install --frozen-lockfile --prod=false

# 2. 日常开发（先构建前端/服务端/CLI，再启动 http://127.0.0.1:3000）
pnpm dev

# 3. 静态边界检查 + 两段 TypeScript 类型检查 + 生产构建
pnpm check:dependencies
pnpm typecheck
pnpm build

# 4. 全量自动化测试（先构建，再运行 node:test，数量以本次发现的用例为准）
pnpm test

# 5. CLI 工具（构建后使用）
pnpm cli help

# 6. 端到端评测。先通过 A_EVAL_USER 和 A_EVAL_PASS 配置测试账号。
node evals/run.mjs                              # 默认 evals/cases.json
node evals/run.mjs --cases evals/harness.json   # Harness 专项
node evals/run.mjs --cases evals/tools.json     # 工具专项

# 7. Electron 桌面端开发与打包
pnpm electron:dev
pnpm dist:win          # 不设 A_UPDATE_URL 输出到 release/local/；设置则输出发行包到 release/
pnpm dist:mac

# 8. Docker Compose 生产部署
docker compose build sandbox-image
docker compose up -d --build a-ai
```

---

## 六、如何复查上下文改造与恢复能力

初稿提出的六个改造点现在都有对应实现。下面给出核对方法，方便区分代码已有的行为与仍需实际测量的效果。

| 核对项 | 当前实现与复查方法 |
| --- | --- |
| 输入预算与输出预留 | 从 `run.ts` 的 `prepareContext` 跟到 `hardInputBudget()` 与 `fitHardBudget()`。工具说明也消耗输入预算，可对照模型返回的实际用量检查估算偏差。 |
| 前缀稳定性 | 常规步骤保留本轮普通结果的稳定前缀。紧急收紧和硬预算仍可触发裁剪。比较相邻步骤的轨迹，确认首次变化位置。 |
| 大型结果回读 | 对照委派分支预览、查询摘要中的消息 ID 和 `read_tool_result` 返回的原文，检查是否能定位关键证据。 |
| 摘要容错 | 查看 `summary.ts` 中的引文核对和 `context.ts` 中的尝试次数限制。用换行差异与缺失原文两种情况验证。 |
| 子任务压缩 | `subagent-child/src/child-runner.ts` 根据剩余预算决定是否调用 `child-maintenance.ts` 中的 `compactChildHistory()`，并预留最终回答空间。 |
| 任务工作状态 | `working-state.ts` 从已有记录推导当前目标、约束和进展。用户改变需求后，检查旧的验证结果是否仍适用于当前任务。 |

### 恢复能力的边界

- **刷新网页**。服务进程仍在运行时，通过运行 ID 和事件游标恢复显示。过旧的帧需要通过会话状态重新对齐。
- **重启服务**。注册表中的活体实例、未持久化的排队正文、调度器帧和审批回调随进程结束。`bootstrap.ts` 的 `restoreBackground()` 只接管满足条件的后台子任务。
- **继续中断的委派**。先用 `recover_subagent_tasks` 核对已有结果和缺口，再决定哪些分支需要继续。文件写入与外部命令需要分别核实执行结果。

更多设计背景见 [Harness 改进路线图](../rfcs/RFC-0001-harness-roadmap.md) 和 [长时间自主运行方案](../rfcs/RFC-0002-long-running-autonomous-agent.md)。判断某项能力是否可用时，优先查看对应入口、测试与实际部署配置。
