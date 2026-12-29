---
title: SQLite 存储、产出物库聚合与服务端路由工程规范
domain: storage
kind: spec
status: current
truth_source: true
packages: [packages/storage, packages/session, packages/storage-manager, apps/server]
updated: 2026-12-29
---

# SQLite 存储、产出物库聚合与服务端路由工程规范

## 1. 职责边界、非目标与安全红线

- **核心职责**：
  1. Node 原生 `node:sqlite`（`DatabaseSync`）单库 WAL Schema、幂等列迁移与全表按 `user_id` 隔离（`packages/storage/src/`）。
  2. 会话修订号并发控制（`history_revision`）、免冲突原子产出物写入（`appendSessionArtifact`）、就地思考摘要回填（`updateMessageReasoningSummary`）与历史全文索引。
  3. 会话业务层、模型选择与文件崩溃恢复记录（`packages/session/src/`）。
  4. 磁盘空间与评估配额治理（`packages/storage-manager/src/`）。
  5. 零框架 Node HTTP/SSE 服务宿主、42 条显式路由注册表、安全校验与无界面 Chromium 进程池（`apps/server/src/`）。
- **硬性红线**：所有业务表查询一律绑定 `user_id`（或通过 `sessions.user_id` 关联校验）；**严禁**在同步 SQLite 事务内执行网络 I/O、模型流等待或大文件哈希计算；**严禁**两个 Host 进程同时读写同一 `.data/a.db`。

## 2. 文件级源码地图

| 源码路径 | 核心导出 / 职责 |
| --- | --- |
| `packages/storage/src/db.ts` | `DATA_DIR`、`db()`、全部核心表 DDL 与幂等 `ALTER TABLE` 迁移（如 `sessions.command_approval`） |
| `packages/storage/src/store.ts` | 会话/消息/产出物 CRUD、`appendSessionArtifact()`、`listSessionSubagentWrittenFiles()`、`updateMessageReasoningSummary()`、`getSessionCommandApproval()`/`setSessionCommandApproval()` |
| `packages/storage/src/tool-results.ts` | `describeToolResult()`、`readToolResult()` 分档卸载判定与跨用户安全回读 |
| `packages/storage/src/workspace-files.ts` | 工作区文件 ID 映射 |
| `packages/storage/src/history.ts` / `history-index.ts` | 分支历史检索与 `history_segments`/`history_segment_terms` 倒排索引 |
| `packages/storage/src/log-schema.ts` | `migrateAgentLogTable()` 运行日志表迁移 |
| `packages/storage/src/legacy.ts` | 旧版本数据兼容读取 |
| `packages/session/src/agent-session.ts` | `agentSessions`、`HistoryConflict` 会话服务门面 |
| `packages/session/src/agent-plugins.ts` / `archive-admission.ts` / `log.ts` / `model-selection.ts` | 会话插件、归档准入、日志记录与模型选择持久化 |
| `packages/session/session-recovery/src/file-recovery.ts` | `readFileRecoveries()`、`recoverInterruptedTurn()` 中断轮次文件恢复 |
| `packages/storage-manager/src/index.ts` / `evaluation.ts` | `StorageManager` 空间配额监控与评估清理 |
| `apps/server/src/main.ts` / `http.ts` / `router.ts` / `routes.ts` / `pages.ts` | 服务启动/停机、Web Fetch 适配、42 路由注册与 CSP/SPA 托管 |
| `apps/server/src/browser.ts` | `browserFrame()`、`closeBrowsers()`、`sessions: Map<string, Session>` 临时 Chromium 进程池 |

## 3. 架构拓扑与数据模型图

### 图 1 · SQLite 核心业务表实体关系图（`erDiagram`）

```mermaid
erDiagram
  users ||--o{ auth_tokens : "has (token_hash)"
  users ||--o{ groups : owns
  users ||--o{ projects : owns
  users ||--o{ sessions : owns
  users ||--o{ settings : configures
  users ||--o{ memories : stores
  users ||--o{ skills : learns
  projects ||--o| project_memories : "isolated memory"
  projects ||--o{ sessions : contains
  groups ||--o{ sessions : categorizes

  sessions ||--o{ messages : contains
  sessions ||--o{ artifacts : produces
  sessions ||--o{ session_revisions : tracks
  sessions ||--o{ terminal_logs : records
  sessions ||--o{ session_workspace_files : indexes
  sessions ||--o{ subagent_tasks : spawns
  sessions ||--o{ workflows : hosts
  sessions ||--o{ subagent_mail : persists
  sessions ||--o{ conversation_trace_entries : traces

  artifacts ||--o{ artifact_versions : versions
  workflows ||--o{ workflow_tasks : tracks
  workflows ||--o{ workflow_events : logs
  subagent_tasks ||--o| workflow_tasks : "1:1 compat projection"
  subagent_tasks ||--o{ workflow_plans : revises
  subagent_tasks ||--o{ workflow_attempts : executes
  subagent_tasks ||--o{ workflow_outputs : publishes
  subagent_tasks ||--o{ subagent_tasks : "retry_of"
```

### 图 2 · 并发写入语义与 `GET /api/artifacts` 多源聚合流程图

```mermaid
flowchart TB
  subgraph W["Stage I · 三种不同并发写入语义"]
    M1["主对话常规写消息\n(校验并递增 history_revision; 冲突→409)"]
    M2["独立线程发布产出物\nappendSessionArtifact()\n(事务内原子递增 revision, 防 HistoryConflict!)"]
    M3["思考摘要异步回填\nupdateMessageReasoningSummary()\n(就地合并 messages.data, 不递增 revision!)"]
  end

  subgraph DB["Stage II · SQLite 存储源 (a.db)"]
    T_ART["artifacts + artifact_versions"]
    T_MSG["messages (tool.outputFiles /\ndownload_file / make_chart / archive)"]
    T_SUB["subagent_tasks\n(result/snapshot.writtenPaths)"]
  end

  subgraph Agg["Stage III · 产出物库多源聚合 (GET /api/artifacts)"]
    NORM["normalizeOutputPath()\n(统一 /workspace/ 与 ./ 与反斜杠)"]
    DEDUP["去重并排除已通过\nartifacts.backingFile 展示的副本"]
    OUT["统一产出物列表响应"]
  end

  M1 --> T_MSG
  M2 --> T_ART
  M3 --> T_MSG
  T_ART --> NORM
  T_MSG --> NORM
  T_SUB -->|listSessionSubagentWrittenFiles| NORM
  NORM --> DEDUP --> OUT

  classDef core fill:#4F46E5,color:#fff
  classDef run fill:#0D9488,color:#fff
  classDef data fill:#7C3AED,color:#fff
  classDef gate fill:#D97706,color:#fff
  class M1,M2,M3 core
  class T_ART,T_MSG,T_SUB data
  class NORM,DEDUP gate
  class OUT run
  style W stroke-dasharray:5 3
  style DB stroke-dasharray:5 3
  style Agg stroke-dasharray:5 3
```

## 4. 数据库 31+ 张表按域分组总览

| 分组 | 表名 | 隔离与级联策略 |
| --- | --- | --- |
| **账号与认证** | `users`、`auth_tokens`、`settings`、`groups` | 全按 `user_id` 隔离，删用户 `ON DELETE CASCADE`；仅存令牌哈希 |
| **项目与记忆** | `projects`、`project_memories`、`memories`、`skills` | 项目记忆随项目删除级联清理 |
| **会话与历史** | `sessions`、`messages`、`session_revisions`、`history_segments`、`history_segment_terms` | `sessions.command_approval` 可空列，`NULL` 继承全局设置；删除会话级联全清 |
| **产出与文件** | `artifacts`、`artifact_versions`、`workspace_files`、`session_workspace_files`、`agent_file_writes` | 正文存于用户工作区目录，数据库仅存索引与快照元数据 |
| **多 Agent 工作流** | `subagent_tasks`、`workflows`、`workflow_tasks`、`workflow_plans`、`workflow_attempts`、`workflow_events`、`workflow_outputs`、`subagent_mail` | 与 `sessions` 级联绑定；`workflow_*` 与 `subagent_tasks` 同事务双写保持兼容 |
| **插件、选择与运行** | `agent_plugin_selection`、`agent_model_selection`、`sandbox_network`、`terminal_logs` | `sandbox_network` 为单行配置表（`id = 1`） |
| **观测与计费** | `conversation_trace_entries`、`audit_log`、`usage_log`（及 `log-schema.ts` 动态迁移表） | 脱敏审计与分项 token 用量（含 `reasoning_summary` 类别） |

## 5. HTTP 路由安全边界与 Chromium 进程池

- **全量路由清单**：详见机器自动生成的 [http-routes.md](../../_generated/http-routes.md)（共 **42** 条注册路由）。
- **线程接口门禁**（`apps/server/src/routes/api/sessions/[id]/agent/subagents/route.ts`）：
  - 非项目会话（`!session.projectId`）：`GET ?threads=1/active` 返回空列表；`POST`/`PATCH`/`DELETE` 在任务存在性检查之前直接返回 **`403`**。
  - 项目会话：`POST` 自动注入 `inputId`、`projectWorker: true`、`depth: 0`。
- **浏览器代理池**（`apps/server/src/browser.ts`）：
  - 模块私有 `sessions: Map<string, Session>`，每个活动实例独占一个无界面 Chromium 进程与临时上下文。
  - 校验登录态、Fetch Metadata、JSON 请求体大小（≤ `65,536` 字节，超限 413）、视口范围（宽 `280–1920`、高 `160–1400`）、单次输入 ≤ `24` 条。
  - 资源上限：单用户最多 `2` 个、全进程最多 `6` 个、每实例最多 `32` 并发资源、单资源 `12s` / 解压后 `6 MiB`；断连或 `60s` 无请求自动回收。
- **权限更新接口**：`PATCH /api/sessions/:id` 接受 `{ commandApproval: "ask" | "readonly" | "auto" | null }`（`null` 清空恢复继承全局）。

## 6. 失败路径、幂等迁移与兼容策略

- **幂等列迁移**：`CREATE TABLE IF NOT EXISTS` 不会修改旧表，新列统一在 `packages/storage/src/db.ts` 通过检查后 `ALTER TABLE` 幂等追加；旧库启动自动升级且兼容存量 `NULL` 行。
- **跨用户越权防护**：所有查询强制附带 `user_id` 校验，未登录返 `401`、归属不符或不存在返 `404`、并发/忙碌冲突返 `409`、浏览器实例过期返 `410`、容量不足返 `429`。
- **历史兼容**：`toMeta` 与 `createSession` 显式保留 `multiAgent: false`（`multi_agent === 0` 时不再省略为 `undefined`），修复普通对话关闭多 Agent 无效的隐患。

## 7. 已知坑、验证命令与关联文档

- **已知坑**：修改后端路由或存储逻辑后**必须重启 `dist/server/server.mjs` 进程**（例如旧进程未重启时前端发 `PATCH /api/sessions/:id { commandApproval }` 会落入旧标题校验报「标题不能为空」）。
- **已知坑**：`DatabaseSync` 为同步阻塞 API，大表查询或全量扫描会阻塞事件循环；跨实例部署需会话亲和（`browser.ts` 进程内 Map 不跨进程共享）。
- **验证命令**：
  - `node --experimental-strip-types --test apps/server/test/browser.test.mjs apps/server/test/host.test.mjs`
  - `node --experimental-strip-types --test packages/agent-registry/test/message-queue.test.mjs`
- **关联文档**：[http-routes.md](../../_generated/http-routes.md) · [protocol-types.md](../../_generated/protocol-types.md) · [ADR-0002 工作流状态机](../../adr/ADR-0002-workflow-state-machine.md) · [ADR-0004 右栏浏览](../../adr/ADR-0004-right-panel-browser.md)
