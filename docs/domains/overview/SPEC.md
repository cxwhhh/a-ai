---
title: A.ai 系统全景与整体架构规范（Overview）
domain: overview
kind: spec
status: current
truth_source: true
packages: [apps/server, apps/web, apps/desktop, apps/cli, packages/agent-core, packages/agent-registry, packages/scheduler, packages/session-projection, packages/telemetry, vendor/cordis]
updated: 2026-12-30
---

# A.ai 系统全景与整体架构规范（Overview）

> 本文是整个 A.ai 仓库的**顶层工程架构真相源**，负责把四端入口、Cordis IoC 容器装配、业务包分层拓扑、一次请求端到端流转及六层执行隔离边界完整串接。子系统内部实现细节下沉至下方 6 份域 `SPEC.md`。

## 1. 职责边界、非目标与依赖红线

- **系统定位**：面向长任务与文件交付的全栈 AI Agent 工作台与自研 Agent Harness（执行框架），提供可观测执行轨迹、隔离沙箱、多 Agent / 项目工作线程协作、右侧产出物与真实网页浏览。
- **本域覆盖**：`apps/cli`、`apps/server`（启动装配边界）、`apps/web`、`apps/desktop`、`packages/agent-core`、`packages/agent-registry`、`packages/scheduler`、`packages/session-projection`、`packages/telemetry`、`vendor/cordis`。
- **技术栈基线**：
  - Node.js `>=22.13`（推荐 Node 24，原生 `node:sqlite` 与 `--experimental-strip-types`）、`pnpm@11.10.0` workspace、TypeScript `5.9.3`。
  - 服务端：零框架自研 `node:http` ↔ Web Fetch 适配（`esbuild` 打包为单文件 `dist/server/server.mjs`）。
  - 插件/IoC 容器：本地维护 `@A-ai/cordis` 4.1.0 + `@a-ai/cosmokit` 1.9.0（`vendor/cordis/`）。
  - 前端与桌面端：React 19 + Vite 8（`packages/ui/src`）；Electron 44 + `electron-builder` + `electron-updater`（`apps/desktop/`）。
- **硬性依赖红线**（由 `scripts/check-dependencies.ts` 静态 AST 校验，违者阻断）：
  - 客户端白名单：`apps/web/src`、`packages/ui/src`、`packages/protocol/src` **只能引用**上述三目录内的相对模块及允许的浏览器依赖（`react`、`react-dom`、`vite`、`@vitejs/plugin-react`、`react-markdown`、`remark-gfm`、`highlight.js`）。
  - **严禁**任何浏览器端模块反向 import `node:*`、`packages/storage`、`packages/llm`、`packages/subagent`、`packages/sandbox`、`apps/server` 等服务端代码。
- **非目标（当前架构未承诺能力）**：
  - 不支持多 Host 进程共享同一 `a.db` SQLite 文件（无分布式锁与跨进程租约）。
  - 不支持跨服务重启恢复 V8 调用栈、在途 HTTP 流或交互式 PTY 进程。
  - 普通对话与项目线程的物理分包拆解仍处目标态，见 [RFC-0004](../../rfcs/RFC-0004-subagent-vs-project-thread-split.md)。

## 2. 文件级源码地图（四端入口 + 核心运行时骨架）

| 源码路径 | 核心导出 / 机制 | 职责与上下游关系 |
| --- | --- | --- |
| `apps/server/src/main.ts` | 进程入口、`shutdown()` | 桌面端本地凭据注入（读取后立即 `delete process.env.A_DESKTOP_PROFILE_CREDENTIAL`）→ `prepareAccountApps` → `bootstrap()` → 监听 HTTP → `SIGINT`/`SIGTERM` 按 `server.close()` → `closeBrowsers()` → `runtime.close()` 顺序停机 |
| `apps/server/src/http.ts` | `httpServer()` | 将 Node `IncomingMessage` / `ServerResponse` 适配为标准 Web `Request` / `Response` 与 SSE 流 |
| `apps/server/src/router.ts` | `Router` | 显式路由匹配器与路径参数提取（如 `:id`、`:runId`、`:recordId`） |
| `apps/server/src/routes.ts` | `routes` | HTTP 路由显式注册表（机器清单见 [http-routes.md](../../_generated/http-routes.md)） |
| `apps/server/src/pages.ts` | `servePage()` | SPA 静态资源托管、CSP 响应头注入与 `#bootstrap` 首屏数据注入 |
| `apps/web/src/main.tsx` | Vite 薄入口 | 挂载 `packages/ui` 工作台根组件 |
| `apps/cli/src/main.ts` | `send` / `sessions` / `follow` / `stop` | 命令行客户端，经 Cookie（`A_AI_SESSION` 或 `A_AI_USERNAME`/`A_AI_PASSWORD` 登录）访问服务端 HTTP/SSE，支持 `--after` 游标续传 |
| `apps/desktop/src/main.cjs` | Electron 主进程 | 管理云端/本机项目/旧本机三模式、标题栏（`titlebar.cjs`）、更新缓存与检查（`update-cache.cjs` / `updates.cjs`）及本机服务子进程 |
| `packages/runtime/src/bootstrap.ts` | `bootstrap()` | 单 Host 唯一 Cordis `Context` 装配入口，装配服务并调用 `restoreBackground` |
| `packages/runtime/src/background.ts` | `backgroundContext()` | 兼容接口保留的上下文工厂，启动时未被调用 |
| `packages/agent-core/agent/src/factory.ts` | `createAgentInstance()` | 构造绑定会话与 Cordis Fiber 的逻辑 `Agent` 实例与 `Scope` |
| `packages/agent-core/agent/src/lifecycle.ts` | `Agent` 生命周期状态机 | 管理 `idle → running → idle` 与 `closing → disposed`，原子签发独占 `AgentRun` lease |
| `packages/agent-core/agent/src/runtime-types.ts` | `Agent`、`AgentRun`、`AgentHandle` | 核心运行对象接口契约 |
| `packages/agent-core/agent/src/scope.ts` | 会话作用域 | 绑定用户/会话维度资源与卸载钩子 |
| `packages/agent-core/inbox/src/index.ts` | 会话消息队列 | 支持运行中补充输入与队首排队续跑 |
| `packages/agent-core/inbox/src/clock.ts` | `createQueueClock()` | 提供可测试的队列单调/墙钟抽象 |
| `packages/agent-registry/src/index.ts` | `AgentRegistry`、`AgentUnavailable` | 进程内按 `sessionId` 缓存 `Agent` 实例，协调并发初始化复用与优雅销毁 |
| `packages/scheduler/src/index.ts` | `Scheduler`、`ScheduledRun` | 管理在途运行索引、SSE 帧缓冲（`MAX_EVENTS = 20_000`）、游标回放、背压剔除与取消信号 |
| `packages/session-projection/src/projection.ts` | 会话视图投影 | 将历史与运行事件投影为统一会话视图 |
| `packages/session-projection/src/consumed-work.ts` | 已消费工作追踪 | 识别已吸收到会话结果中的历史动作 |
| `packages/session-projection/src/inspect.ts` | 会话检查器 | 会话诊断与状态核对 |
| `packages/telemetry/src/audit.ts` | 审计记录 | 脱敏写入执行审计（调用 ID、状态、错误类别、耗时） |

## 3. 全仓分层架构与依赖拓扑图

```mermaid
flowchart TB
  subgraph L0["Stage I · 表现层与四端入口 (Client / Edge)"]
    WEB["apps/web\n(Vite 8 + React 19)"]
    DESK["apps/desktop\n(Electron 44 主进程)"]
    CLI["apps/cli\n(HTTP/SSE CLI)"]
    UI["packages/ui\n(工作台 FSM · Chat · Trace · BrowserPage)"]
  end

  subgraph L1["Stage II · 接入层与 Host 生命周期 (apps/server + runtime)"]
    SRV["apps/server\n(node:http ↔ Fetch · 路由 · Browser 池)"]
    BOOT["packages/runtime/src/bootstrap.ts\n(Cordis Root Context)"]
    REG["packages/agent-registry\n(按 sessionId 缓存 Agent)"]
    SCH["packages/scheduler\n(ScheduledRun · SSE 20k 帧缓冲)"]
  end

  subgraph L2["Stage III · 业务应用层 (packages/application)"]
    APP_CHAT["application/chat\n(submitChat)"]
    APP_OTHER["application/{users,groups,projects,\nsettings,usage}"]
  end

  subgraph L3["Stage IV · Agent 执行与编排层"]
    CORE["packages/agent-core\n(agent lease + inbox)"]
    LOOP["packages/agent-loop\n(runAgent · executeTurn · CallGuard)"]
    SUB["packages/subagent\n(WorkflowEngine · TaskMachine · WriteLock)"]
    CTX["packages/context-engine + system-prompt\n+ memory + skills"]
    LLM["packages/llm\n(4 Provider + CoT 单次异步摘要)"]
    VER["packages/verifier\n(SHA-256 文件验证证据)"]
  end

  subgraph L4["Stage V · 能力工具、沙箱与安全层"]
    TR["packages/tool-runtime + packages/tools\n(内置工具 + load_tools)"]
    TERM["packages/terminal-runtime\n(PTY 终端池 6/16 vs 2/8)"]
    SBX["packages/sandbox\n(Seatbelt / Docker / bwrap + public-fetch)"]
    PERM["packages/permissions + workspace\n(三级命令审批 + resolvePath)"]
  end

  subgraph L5["Stage VI · 协议、存储与观测基础设施层"]
    PROTO["packages/protocol\n(浏览器/服务端共享契约)"]
    STOR["packages/storage + session\n+ storage-manager (SQLite WAL)"]
    TRACE["packages/conversation-trace\n+ telemetry + session-projection"]
  end

  subgraph EXT["外部边界"]
    UPSTREAM["上游 LLM API\n(OpenAI / Anthropic / Compatible)"]
    WEB_EXT["公网 HTTP(S) / 代理"]
    OS["OS 子进程 / Docker / Chromium"]
  end

  WEB --> UI
  DESK --> WEB
  DESK --> SRV
  CLI --> SRV
  UI -->|HTTP JSON / SSE| SRV
  UI -.共享纯类型.-> PROTO

  SRV --> BOOT
  BOOT --> REG
  BOOT --> SCH
  BOOT --> SUB
  SRV --> APP_CHAT
  SRV --> APP_OTHER

  APP_CHAT --> REG
  APP_CHAT --> SCH
  APP_CHAT --> LOOP
  REG --> CORE
  LOOP --> CTX
  LOOP --> LLM
  LOOP --> VER
  LOOP --> SUB
  LOOP --> TR
  SUB --> LLM
  SUB --> TR
  SUB --> PERM

  TR --> PERM
  TR --> TERM
  TR --> SBX
  TERM --> SBX

  APP_CHAT --> STOR
  LOOP --> STOR
  SUB --> STOR
  LOOP --> TRACE
  STOR --> PROTO
  LLM --> UPSTREAM
  SBX --> WEB_EXT
  SBX --> OS
  SRV --> OS

  classDef client fill:#475569,color:#fff
  classDef host fill:#4F46E5,color:#fff
  classDef gate fill:#D97706,color:#fff
  classDef run fill:#0D9488,color:#fff
  classDef data fill:#7C3AED,color:#fff
  classDef ext fill:#E11D48,color:#fff
  class WEB,DESK,CLI,UI client
  class BOOT,REG,SCH,APP_CHAT,APP_OTHER,CORE host
  class PERM gate
  class LOOP,SUB,CTX,LLM,VER,TR,TERM,SBX run
  class PROTO,STOR,TRACE data
  class UPSTREAM,WEB_EXT,OS ext
  style L0 stroke-dasharray:5 3
  style L1 stroke-dasharray:5 3
  style L2 stroke-dasharray:5 3
  style L3 stroke-dasharray:5 3
  style L4 stroke-dasharray:5 3
  style L5 stroke-dasharray:5 3
  style EXT stroke-dasharray:5 3
```

## 4. Cordis IoC 宿主装配与关闭顺序

`packages/runtime/src/bootstrap.ts` 在单个 Node.js Host 进程内创建唯一 `root = new Context()`，按固定依赖顺序装配插件与注册表：

| 顺序 | 插件名 | 提供服务键 | 注册的清理钩子（`ctx.effect`） | 说明 |
| --- | --- | --- | --- | --- |
| 1 | `storage` | `storageManager` | `service.close()` | 启动 `StorageManager`（默认 `DATA_DIR/storage-manager`）并调用 `startSandboxStorage()` |
| 2 | `models` | `models` | 无 | 提供 `getProvider` 模型适配器工厂 |
| 3 | `tools` | `hostTools` | 无 | 暴露 `{ deferredCatalog, findTool, toolSpecs, toolsFor }` |
| 4 | `agentServices` | `queueClock` / `agentPlugins` / `agentSessions` | 无 | 注入队列时钟、内置插件表与会话存储门面 |
| 5 | `scheduler` | `scheduler` | `scheduler.stopAccepting()` | 停机时拒绝新运行并 abort 所有在途 `ScheduledRun` |
| 6 | `subagents` | `subagents` | `service.close()` | 优雅关闭 `SubagentOrchestrator`（停止准入、中止运行项并等待全部结算） |
| 7 | `registry`（`inject` 依赖前 4 项） | `agents` | `agents.disposeAll()` | 创建 `AgentRegistry`，确保实例随所属 Cordis Fiber 生命周期统一销毁 |

- **启动收尾**：插件全部就绪后立即执行 `await root.subagents.restoreBackground(backgroundContext)`；当前 V2 钩子直接返回空列表。中断任务由父轮按输入 ID 显式核验恢复。
- **停机顺序**（`apps/server/src/main.ts`）：`server.close()`（不再接新 HTTP）→ `await closeBrowsers()`（回收全部 Chromium 进程）→ `await runtime.close()`（`root.fiber.dispose()` 逆序触发清理钩子，最后 `finally` 执行 `await closeEvaluationSandboxes()`）。

### 一次完整对话端到端时序图

```mermaid
sequenceDiagram
  autonumber
  participant B as Browser (packages/ui)
  participant H as apps/server (routes.ts)
  participant C as application/chat (submitChat)
  participant R as AgentRegistry & Scheduler
  participant L as agent-loop (runAgent)
  participant M as packages/llm (Provider)
  participant T as tool-runtime / sandbox / subagent
  participant DB as SQLite (packages/storage)

  B->>H: POST /api/chat (sessionId, message, revision, modelSelection?)
  H->>C: submitChat(req, userId, services)
  C->>R: registry.get(sessionId) → waitIdle()
  alt 上一轮仍在运行或版本不符
    C-->>B: 409 (running / history_conflict)
  end
  C->>DB: 校验归属/归档 + 写入用户消息(事务)
  C->>R: openChatAgent → registry.getOrCreate() → scheduler.acquire(agent)
  R-->>C: ScheduledRun (独占 AgentRun lease + AbortController)
  C-->>B: 200 SSE Stream (id: 1..N, 浏览器断连不取消 lease)
  C-)L: 异步启动 runAgent(ctx, emit)
  loop 每轮推理 step
    L->>M: provider.stream(request)
    M-->>L: reasoning / text / tool_call_delta / usage
    L->>R: run.emit(AgentEvent) (同步入 frames + 广播)
    R-->>B: SSE data + id
    opt 思考结束后异步摘要
      L-)M: summarizer.finish() (非阻塞单次 ≤120 字)
      M-->>L: replace: true → UI & 就地回写 SQLite
    end
    opt 工具调用 / 委派
      L->>T: execTool (审批 / 写锁 / 沙箱 / Subagent)
      opt 需要人工审批
        T-->>B: SSE approval 事件 (等待 promise)
        B->>H: POST /api/approve (决定放行/拒绝)
        H-->>T: resolve 审批 Promise
      end
      T-->>L: ToolResult / Artifact
    end
    L->>DB: 落盘消息 / 轨迹 / 用量
  end
  opt 客户端网络闪断重连
    B->>H: GET /api/runs/:runId?after=<lastId>
    H->>R: run.subscribe(after) (同步回放 frames + 注册订阅)
    R-->>B: 零丢帧继续推送
  end
  L-->>C: AgentTurnOutcome
  C->>R: scheduler.finish(run) (close subscribers, 保留 64 条历史)
```

### 六层执行隔离边界图

```mermaid
flowchart LR
  subgraph P1["Layer 1–3 · 单 Node.js 服务进程内"]
    A["逻辑 Agent / 工作线程\n(JS 对象 · Agent / RunningTask)"]
    B["JS Event Loop 微任务\n(async/await · Promise 回调)"]
    C["libuv 线程池 & OS 异步 I/O\n(fs / DNS / 网络 Socket)"]
  end
  subgraph P2["Layer 4–6 · 独立 OS 进程 / 隔离边界"]
    D["OS 子进程\n(child_process.spawn: Bash / Python)"]
    E["隔离沙箱\n(macOS Seatbelt / Docker / Linux bwrap)"]
    F["无界面 Chromium 进程\n(apps/server/src/browser.ts · CDP)"]
  end
  A --> B --> C
  B -->|run_command / run_python| D --> E
  B -->|POST /api/browser| F
  classDef js fill:#4F46E5,color:#fff
  classDef io fill:#0D9488,color:#fff
  classDef proc fill:#D97706,color:#fff
  classDef risk fill:#E11D48,color:#fff
  class A,B js
  class C io
  class D,F proc
  class E risk
  style P1 stroke-dasharray:5 3
  style P2 stroke-dasharray:5 3
```

- **核心辨析**：
  - 「并行工作线程」与「Subagent」是同一 Node 事件循环内的**逻辑并发对象**，通过 `await` 交错等待网络与工具，**不会**为每个 Agent 创建操作系统线程或 `worker_threads`。
  - 同步 CPU 密集逻辑（如大型 `DatabaseSync` 扫描或正则回溯）会阻塞整个事件循环。
  - `AbortSignal` 为**协作式取消**；浏览器 SSE 断开只撤销 `ScheduledRun.subscribers` 中的监听，只有主动调用停止接口或服务停机才会触发 `cancellation.abort()`。

## 5. `AgentRegistry` 与 `Scheduler` 并发与生命周期细节

- **`AgentRegistry`（`packages/agent-registry/src/index.ts`）**：
  - 内部 `live: Map<string, Entry>` 按 `sessionId` 唯一索引；`Entry` 保存 `{ userId, ready: Promise<AgentHandle>, instance?, disposal? }`。
  - **初始化防并发重复创建**：首次 `getOrCreate` 同步占据 `live` 槽位，并发请求共享同一 `ready` Promise；若 `entry.userId !== userId` 直接拒绝越权。
  - **关闭互斥**：`disposal` 存在或状态为 `closing`/`disposed` 时抛 `AgentUnavailable`（HTTP 层转 409）。`disposeAll()` 先置 `accepting = false`，再 `Promise.allSettled` 释放全部实例并聚合错误。
- **`Scheduler` / `ScheduledRun`（`packages/scheduler/src/index.ts`）**：
  - `MAX_EVENTS = 20_000`：环形截断（超限一次裁剪前 `5_000` 帧）。
  - `MAX_HISTORY = 64`：已结束运行最多保留 64 条供断线后尾帧回放，超限按插入顺序淘汰。
  - **防丢帧不变式**：`subscribe(after)` 在同一轮同步 JS 执行栈内完成「回放 `frame.id > after`」与「加入 `subscribers` 集合」，期间不可能插入新事件；非法游标（`NaN`/负数/小数/已淘汰游标）统一返回 `409`。
  - **背压剔除**：订阅者 `desiredSize < -MAX_EVENTS` 时主动断开该慢连接，**执行循环绝不等待慢网络写入**。
  - **迟到保护**：`finish()` 置 `closed = true` 后，任何迟到 `emit()` 直接丢弃，杜绝幽灵帧。

## 6. 失败、重启与恢复边界

请求遇到修订冲突需重新读取当前历史。浏览器断连仍可按游标订阅同一进程的运行，游标淘汰后回到持久化视图。进程退出会清空运行对象、锁和订阅者。中断记录由下一轮通过恢复工具读取，存在外部写入时需核对磁盘。插件释放时先停止接收新工作，再清理运行中资源，详见[子任务恢复](../subagent/SPEC.md)。

## 7. 关键环境变量与运行配置

环境变量按使用位置提取，完整回退表达式见[配置目录](../../_generated/configuration.md)。

| 环境变量 | 默认值 / 可选值 | 生效位置与说明 |
| --- | --- | --- |
| `PORT` | `3000` | HTTP 监听端口 |
| `HOSTNAME` | `127.0.0.1` | `apps/server/src/main.ts` 监听地址 |
| `A_DATA_DIR` | `path.join(process.cwd(), ".data")` | `packages/storage/src/db.ts` SQLite 与用户工作区根目录 |
| `A_WEB_DIR` | `path.join(path.dirname(fileURLToPath(import.meta.url)), "web")` | `apps/server/src/main.ts` 相对服务入口定位，构建后为 `dist/server/web` |
| `A_STORAGE_MANAGER_DIR` | `path.join(DATA_DIR, "storage-manager")` | `packages/runtime/src/bootstrap.ts` 存储配额治理目录 |
| `A_SANDBOX` | `auto`（`seatbelt`→`docker`→`bwrap`→`local`） | `packages/sandbox/src/sandbox.ts` 隔离后端选择 |
| `A_SANDBOX_IMAGE` | `a-ai-sandbox:latest` | 强制 Docker 模式的镜像回退值。自动模式仅在已设置镜像且未选 seatbelt 时选 Docker |
| `A_SANDBOX_NETWORK` | 未设置（兼容数据库策略） | 沙箱联网初始策略（设置页保存后以数据库表 `sandbox_network` 为准） |
| `A_HTTP_PROXY` | 自动探测 | 宿主联网代理覆盖（`off`/`none`/`direct` 强制直连） |
| `A_BROWSER_EXECUTABLE` | 自动探测 | `apps/server/src/browser.ts` 指定 Chromium/Chrome 可执行文件 |
| `A_SUBAGENT_ENGINE` | `workflow` | `workflow` / `readonly` / `shadow` / `legacy` 引擎模式 |
| `A_SUBAGENT_GOAL_*` | 可选正整数 | 跨批目标四维预算上限（`TASKS` / `TOKENS` / `STEPS` / `TOOL_CALLS`） |

## 8. 已知坑、验证命令与子域导航

跨端排查时先确认前端静态资源和服务端来自同一版本。类型导入会出现在[依赖表](../../_generated/package-dependencies.md)中，实际执行方向还需核对插件装配。事件契约见[运行事件](../../_generated/runtime-events.md)，按包定位测试见[测试目录](../../_generated/test-catalog.md)。

### 常用工程命令

- 依赖红线检查：`pnpm check:dependencies`（`scripts/check-dependencies.ts`）
- 文档生成与门禁：`pnpm docs:generate && pnpm check:docs`
- 两段类型检查：`pnpm typecheck`（`tsc -p vendor/tsconfig.json && tsc --noEmit`）
- 生产构建：`pnpm build`（`scripts/build.mjs`：Vite 前端 + esbuild 服务端/CLI）
- 全量行为测试：`pnpm test`

### 6 大核心子域 `SPEC.md` 导航

- [Agent Loop 与思考摘要](../agent-loop/SPEC.md) · [上下文与分页预算](../context/SPEC.md) · [Subagent 与项目线程](../subagent/SPEC.md)
- [工具运行时 / 终端 / 沙箱 / 联网](../runtime/SPEC.md) · [工作台 UI 与右栏浏览](../ui/SPEC.md) · [SQLite 存储与服务端路由](../storage/SPEC.md)
- 静态全景图归档：[A.ai-Architecture-Overview.png](../../diagrams/architecture/A.ai-Architecture-Overview.png) · [Vector.svg](../../diagrams/architecture/A.ai-Architecture-Vector.svg) · [Rev02-UltraHD.png](../../diagrams/architecture/A.ai-Architecture-Rev02-UltraHD.png)
