---
title: SQLite 存储、产出物库聚合与服务端路由工程规范
domain: storage
kind: spec
status: current
truth_source: true
packages: [packages/storage, packages/session, packages/storage-manager, apps/server]
updated: 2026-12-30
---

# SQLite 存储、产出物库聚合与服务端路由工程规范

## 1. 职责边界、非目标与安全红线

- **核心职责**：
  1. Node 原生 `node:sqlite`（`DatabaseSync`）单库 WAL Schema、幂等列迁移与全表按 `user_id` 隔离（`packages/storage/src/`）。
  2. 会话修订号并发控制（`history_revision`）、免冲突原子产出物写入（`appendSessionArtifact`）、就地思考摘要回填（`updateMessageReasoningSummary`）与历史全文索引。
  3. 会话业务层、模型选择与文件崩溃恢复记录（`packages/session/src/`）。
  4. 磁盘空间与评估配额治理（`packages/storage-manager/src/`）。
  5. 零框架 Node HTTP/SSE 服务宿主、显式路由注册表、安全校验与无界面 Chromium 进程池（`apps/server/src/`）。
- **硬性红线**：所有业务表查询一律绑定 `user_id`（或通过 `sessions.user_id` 关联校验）；**严禁**在同步 SQLite 事务内执行网络 I/O、模型流等待或大文件哈希计算；**严禁**两个 Host 进程同时读写同一 `.data/a.db`。

## 2. 文件级源码地图

| 源码路径 | 核心导出 / 职责 |
| --- | --- |
| `packages/storage/src/db.ts` | `DATA_DIR`、`db()`、全部核心表 DDL 与幂等 `ALTER TABLE` 迁移（如 `sessions.command_approval`） |
| `packages/storage/src/store.ts` | 会话/消息/产出物 CRUD、`appendSessionArtifact()`、`listSessionSubagentWrittenFiles()`、`updateMessageReasoningSummary()`、`getSessionCommandApproval()`/`setSessionCommandApproval()` |
| `packages/storage/src/tool-results.ts` | `describeToolResult()`、`readToolResult()` 分档卸载判定与跨用户安全回读 |
| `packages/storage/src/workspace-files.ts` | 工作区文件 ID 映射 |
| `apps/server/src/routes/api/files/route.ts` | 会话目录、文件内容、有界路径搜索、Markdown 勾选与完整文本保存 |
| `packages/storage/src/history.ts` / `history-index.ts` | 分支历史检索与 `history_segments`/`history_segment_terms` 倒排索引 |
| `packages/storage/src/log-schema.ts` | `migrateAgentLogTable()` 运行日志表迁移 |
| `packages/storage/src/legacy.ts` | 旧版本数据兼容读取 |
| `packages/session/src/agent-session.ts` | `agentSessions`、`HistoryConflict` 会话服务门面 |
| `packages/session/src/agent-plugins.ts` / `archive-admission.ts` / `log.ts` / `model-selection.ts` | 会话插件、归档准入、日志记录与模型选择持久化 |
| `packages/session/session-recovery/src/file-recovery.ts` | `readFileRecoveries()`、`recoverInterruptedTurn()` 中断轮次文件恢复 |
| `packages/storage-manager/src/index.ts` / `evaluation.ts` | `StorageManager` 空间配额监控与评估清理 |
| `apps/server/src/main.ts` / `http.ts` / `router.ts` / `routes.ts` / `pages.ts` | 服务启动/停机、Web Fetch 适配、路由注册与 CSP/SPA 托管 |
| `apps/server/src/browser.ts` | `browserFrame()`、`closeBrowsers()`、`sessions: Map<string, Session>` 临时 Chromium 进程池 |

## 3. 架构拓扑与数据模型图

### 图 1 · SQLite 核心业务表实体关系图（`erDiagram`）

```mermaid
erDiagram
  users ||--o{ auth_tokens : user_id
  users ||--o{ groups : user_id
  users ||--o{ projects : user_id
  users ||--o{ sessions : user_id
  users |o--o| settings : user_id
  users |o--o| memories : user_id
  users ||--o{ skills : user_id
  users ||--o{ workspace_files : user_id
  projects |o--o| project_memories : project_id
  projects |o--o{ sessions : project_id
  groups |o--o{ sessions : group_id
  sessions ||--o{ messages : session_id
  sessions ||--o{ artifacts : session_id
  sessions ||--o{ session_revisions : session_id
  sessions ||--o{ terminal_logs : session_id
  sessions ||--o{ session_workspace_files : session_id
  sessions ||--o{ subagent_tasks : session_id
  sessions ||--o{ workflows : session_id
  sessions ||--o{ subagent_mail : session_id
  sessions ||--o{ conversation_trace_entries : session_id
  sessions ||--o{ agent_events : session_id
  sessions ||--o{ agent_file_writes : session_id
  messages ||--o{ agent_file_writes : assistant_id
  sessions |o--o| agent_model_selection : session_id
  sessions ||--o{ agent_plugin_selection : session_id
  sessions ||--o{ artifact_versions : session_id
  artifacts ||--o{ artifact_versions : artifact_id
  messages |o--o| history_segments : input_id
  sessions ||--o{ history_segments : session_id
  history_segments ||--o{ history_segment_terms : input_id
  workflows ||--o{ workflow_tasks : workflow_id
  workflows ||--o{ workflow_events : workflow_id
  subagent_tasks ||--o| workflow_tasks : id
  workflow_tasks ||--o{ workflow_plans : task_id
  workflow_tasks ||--o{ workflow_attempts : task_id
  workflow_tasks ||--o{ workflow_outputs : task_id
  workflow_tasks ||--o{ workflow_events : task_id
  workflow_attempts ||--o{ workflow_outputs : attempt_id
  subagent_tasks |o--o{ subagent_tasks : retry_of
  subagent_tasks |o--o{ subagent_mail : sender
  subagent_tasks |o--o{ subagent_mail : recipient
  subagent_mail |o--o| subagent_mail : reply_to
```

图中标签为子表外键列，按空库迁移后的约束绘制。SQLite 普通行表的 TEXT PRIMARY KEY 未显式 NOT NULL 时可为空，左侧可选表示物理约束。业务写入设置和记忆均传入用户 ID，每位用户各至多一行。项目、分组删除时会话相应外键置空。独立表、字段与索引见[数据库结构](../../_generated/database-schema.md)。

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
    DEDUP["去重并排除已通过\nArtifact.file 展示的副本"]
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

### 图 3 · 产出发布、冲突和历史版本

```mermaid
sequenceDiagram
  participant P as 主轮或项目线程
  participant S as store.ts
  participant D as SQLite
  participant V as 当前视图
  P->>S: addArtifact 或 appendSessionArtifact
  S->>D: 开始写事务
  alt 主轮
    S->>D: 按会话 ID 和预期修订号递增
  else 独立线程
    S->>D: 检查用户归属并原子递增
  end
  alt 冲突或归属失败
    D-->>S: 更新未命中或会话不存在
    S-->>P: 回滚并抛错
  else 允许写入
    S->>D: 写 artifacts.data 与 artifact_versions.data
    alt 写版本失败
      S->>D: 回滚正文、版本与修订号
      S-->>P: 返回失败
    else 提交成功
      D-->>S: 提交完成
      S-->>V: 主轮更新内存，独立线程返回产出
    end
  end
```

## 4. 产出写入、历史回读与存储边界

### 工作台文件版本与路径搜索

`openSessionWorkspace` 先核对当前账号与会话。搜索复用同名查找的广度优先遍历，按相对路径忽略大小写匹配，跳过隐藏项、依赖和缓存目录，最多深入 6 层、扫描 2000 项、返回 50 个文件。目录懒加载和路径搜索独立，结果可以来自未展开的文件夹。

```mermaid
sequenceDiagram
  participant C as Canvas
  participant R as 文件路由
  participant D as SQLite 会话与文件映射
  participant F as 工作区磁盘
  C->>R: 读取文件
  R->>D: 核对会话归属
  R->>F: 有界读取普通文件
  R->>D: 登记相对路径
  R-->>C: 内容和文件 ID，可编辑时附字节指纹
  C->>R: 保存编辑时的 ID、版本和全文
  R->>D: 核对归属、归档状态及会话内 ID
  alt 无权访问或已归档
    R-->>C: 401、404 或 409
  else 允许写入
    R->>F: 重新解析路径并核对原始字节
    alt 指纹失效
      R-->>C: 409 保留草稿
    else 可修改的完整文本
      R->>F: 同目录暂存、复核并替换
      F-->>R: 替换成功、原文冲突或 I/O 错误
      R-->>C: 新版本、409 或错误信息
    end
  end
```

保存仅接受已有会话文件 ID，使用写权限解析路径并核对规范路径一致。完整文本上限为 200,000 字节，排除含 NUL、无效 UTF-8、图片、PDF 及 Office 预览格式。Markdown 勾选仍由服务端计算单个标记的变化。文件指纹与会话历史修订号独立，磁盘替换在 SQLite 事务外执行，保留原产出快照和工具历史。同步复核与重命名之间没有跨进程排他锁，外部进程同时写入仍存在短暂竞争窗口。验证见 `apps/server/test/host.test.mjs`。

主轮 `addArtifact()` 在同步事务中推进修订号、保存完整产出并追加版本，提交后才更新内存。`replaceArtifact()` 保持产出 ID 并写新版本。独立线程 `appendSessionArtifact()` 校验会话归属后在数据库原子递增，避免使用陈旧主轮快照。异步思考摘要只合并对应消息，不推进历史分支。

`artifacts.data` 保存当前 Artifact JSON，含必填 `content`。`artifact_versions.data` 保存每次版本的完整 JSON。`file` 可选，指向工作区副本。重发时 `session_revisions` 保存引用 ID，回读历史时需按版本定位正文。磁盘文件可独立改动，回看旧版本不会覆盖现有文件。

| 分组 | 表名 | 隔离与级联策略 |
| --- | --- | --- |
| **账号与认证** | `users`、`auth_tokens`、`settings`、`groups` | 账号以 users.id 为主键，设置按用户唯一，认证令牌只保留哈希 |
| **项目与记忆** | `projects`、`project_memories`、`memories`、`skills` | 项目记忆随项目删除级联清理 |
| **会话与历史** | `sessions`、`messages`、`session_revisions`、`history_segments`、`history_segment_terms` | `sessions.command_approval` 可空列，`NULL` 继承全局设置；删除会话级联全清 |
| **产出与文件** | `artifacts`、`artifact_versions`、`workspace_files`、`session_workspace_files`、`agent_file_writes` | 产出正文及其版本在库内。文件映射记录路径，写入记录保存核验指纹 |
| **多 Agent 工作流** | `subagent_tasks`、`workflows`、`workflow_tasks`、`workflow_plans`、`workflow_attempts`、`workflow_events`、`workflow_outputs`、`subagent_mail` | 与 `sessions` 级联绑定；工作流接管的新任务与兼容记录在同一事务中登记 |
| **插件、选择与运行** | `agent_plugin_selection`、`agent_model_selection`、`sandbox_network`、`terminal_logs` | `sandbox_network` 为单行配置表（`id = 1`） |
| **观测与计费** | `agent_events`、`conversation_trace_entries`、`audit_log`、`usage_log`（及 `log-schema.ts` 动态迁移表） | 脱敏审计与分项 token 用量（含 `reasoning_summary` 类别） |

## 5. 连接、写锁与 Chromium 进程池

`db()` 在宿主第一次读写时打开共享连接。`tx()` 外层使用 BEGIN IMMEDIATE，嵌套调用使用 SAVEPOINT。回调同步返回即提交，抛错回滚；不得把 Promise 当作事务内完成信号。浏览器实例、忙标志与回收计时器只存在于服务进程内。客户端断开或超时后需重建浏览器上下文。

- **全量路由清单**：详见机器自动生成的 [http-routes.md](../../_generated/http-routes.md)。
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
- **跨用户越权防护**：入口校验归属，内部查询也可使用已授权会话 ID，未登录返 `401`、归属不符或不存在返 `404`、并发/忙碌冲突返 `409`、浏览器实例过期返 `410`、容量不足返 `429`。
- **历史兼容**：`toMeta` 与 `createSession` 显式保留 `multiAgent: false`（`multi_agent === 0` 时不再省略为 `undefined`），修复普通对话关闭多 Agent 无效的隐患。

## 7. 配置与迁移取舍

共享库启用 WAL、外键和 5 秒 busy_timeout。旧库缺历史字段、版本表或归档列时先用 VACUUM INTO 保存一致快照，失败即停止升级。建表后在迁移事务中追加缺列并为缺版本的旧产出补首版。快照覆盖数据库，工作区文件需独立备份。配置来源见[配置目录](../../_generated/configuration.md)。

## 8. 已知坑、验证命令与关联文档

- **已知坑**：修改后端路由或存储逻辑后**必须重启 `dist/server/server.mjs` 进程**（例如旧进程未重启时前端发 `PATCH /api/sessions/:id { commandApproval }` 会落入旧标题校验报「标题不能为空」）。
- **已知坑**：`DatabaseSync` 为同步阻塞 API，大表查询或全量扫描会阻塞事件循环；跨实例部署需会话亲和（`browser.ts` 进程内 Map 不跨进程共享）。
- **验证命令**：
  - `node --experimental-strip-types --test apps/server/test/browser.test.mjs apps/server/test/host.test.mjs`
  - `node --experimental-strip-types --test packages/agent-registry/test/message-queue.test.mjs`
- **关联文档**：[http-routes.md](../../_generated/http-routes.md) · [protocol-types.md](../../_generated/protocol-types.md) · [ADR-0002 工作流状态机](../../adr/ADR-0002-workflow-state-machine.md) · [ADR-0004 右栏浏览](../../adr/ADR-0004-right-panel-browser.md)
