---
title: 工具运行时、终端执行、沙箱与联网代理工程规范
domain: runtime
kind: spec
status: current
truth_source: true
packages: [packages/tool-runtime, packages/tools, packages/terminal-runtime, packages/sandbox, packages/permissions, packages/workspace]
updated: 2026-12-30
---

# 工具运行时、终端执行、沙箱与联网代理工程规范

## 1. 职责边界、非目标与安全红线

- **核心职责**：
  1. 内置工具 + 运行时动态生成的 `load_tools` 统一注册、元数据校验、按需延迟加载与推荐统计（`packages/tool-runtime/src/`、`packages/tools/src/`）。
  2. 执行目录定位、程序发现与能力缓存、后台交互式 PTY 终端池管理（`packages/terminal-runtime/src/`）。
  3. 三端隔离执行后端（macOS Seatbelt / Docker / Linux `bwrap`）与宿主公网抓取防 SSRF / 代理探测（`packages/sandbox/src/`）。
  4. 三级动态命令审批策略、临时授权（`grants`）与敏感操作确认（`packages/permissions/src/approvals.ts`）。
  5. 会话工作区隔离、路径真实性校验（`resolvePath`）、原子写与工作区应用管理（`packages/workspace/src/`）。
- **安全红线**：`Tool.meta` 宣言校验是服务端代码契约，**不是操作系统沙箱**；实际不可信代码执行必须经过 `packages/sandbox/src/sandbox.ts`。

## 2. 文件级源码地图

| 源码路径 | 核心导出 / 职责 |
| --- | --- |
| `packages/tool-runtime/src/index.ts` | `RAW`、`toolSpecs()`、`findTool()`、`isDeferred()`、`toolsFor()`、`deferredCatalog()` |
| `packages/tool-runtime/src/types.ts` | `Tool`、`ToolMeta`、`ToolEffect`、`WriteTarget`、`ToolContext`、`resolveToolMeta()` |
| `packages/tool-runtime/src/agent-tools.ts` | `AgentTools`（Cordis `Service`，支持插件 `register` / `ctx.effect` 卸载） |
| `packages/tool-runtime/src/validate.ts` | `prepare()`、`checkedToolArgs()`、`checkArgs()`、`explainError()`（补 `purpose`、严格参数校验、错误转译） |
| `packages/tool-runtime/src/load-tools.ts` | `loadedNames()`、`catalogFor()`、`makeLoadTools()` |
| `packages/tool-runtime/src/selection.ts` | `explainSuggestedTools()`、`suggestedTools()`、`ToolSelectionTracker` |
| `packages/tool-runtime/src/targets.ts` | `artifactDirectory()`、`artifactTarget()` |
| `packages/tools/src/files.ts` / `search.ts` / `documents.ts` / `file-ops.ts` / `archive.ts` | 文件读写分页、搜索、`PDF/DOCX/XLSX/PPTX` 解析、目录增删改移与压缩 |
| `packages/tools/src/run-command.ts` / `run-python.ts` / `terminals.ts` / `get-environment.ts` | 前台/后台命令、隔离 Python、PTY 读写停与环境探测（`sandboxNetwork` / `webToolsAvailable`） |
| `packages/tools/src/web-search.ts` / `web-fetch.ts` / `http-request.ts` | 宿主联网搜索（无 Key 默认 Google → 百度回退）、网页抓取与 API 调用 |
| `packages/tools/src/create-artifact.ts` / `deploy-app.ts` / `make-chart.ts` / `write-document.ts` | 产出物发布、工作区应用部署、SVG 图表与 Office 文档生成 |
| `packages/tools/src/load-skill.ts` / `read-tool-result.ts` / `history.ts` / `query-data.ts` | 技能加载（支持英文别名）、卸载回读、历史检索与 SQL 查询 |
| `packages/tools/src/todo.ts` / `ask-user.ts` / `remember.ts` / `calculator.ts` / `current-time.ts` / `inspect-project.ts` | 计划清单、提问、记忆、计算、时间与项目探查 |
| `packages/terminal-runtime/src/directory.ts` | `executionDirectory()`、`commandDirectory()`、`saveDir()`（目录记忆与越界拒绝） |
| `packages/terminal-runtime/src/capabilities.ts` | `recordVersion()`、`capability()`（60s TTL 进程内能力观测缓存，上限 512） |
| `packages/terminal-runtime/src/manager.ts` | `startTerminal()`、`read()`、`write()`、`stop()`、`stopProcess()`（后台 PTY 池） |
| `packages/terminal-runtime/src/output.ts` | `diagnose()`、`recentLogs()`、`readLog()`（`terminal_logs` 持久化回读） |
| `packages/terminal-runtime/src/policy.ts` | 终端控制策略与限流辅助 |
| `packages/sandbox/src/sandbox.ts` | `sandboxInfo()`、`runInSandbox()`、`bwrapArgs()`、`networkHint()`、`closeEvaluationSandboxes()` |
| `packages/sandbox/src/docker-storage.ts` | `dockerRunStorage()` 容器临时/持久目录准备 |
| `packages/sandbox/src/sandbox-network.ts` | `readSandboxNetworkEnabled()` 统一读写 `sandbox_network` 表与 `A_SANDBOX_NETWORK` |
| `packages/sandbox/src/public-fetch.ts` | `fetchPublic()`、`resolveProxyUrl()`、`rewriteProxyForDocker()`、`isFakeIpAddress()` |
| `packages/permissions/src/approvals.ts` | `requestOperationApproval()`、`sessionGrants()`、`revokeGrant()`（`grants` 临时授权，最长 30min） |
| `packages/workspace/src/access.ts` | `resolvePath()`（展开 `~` + `realpath` 校验 + 敏感路径拦截） |
| `packages/workspace/src/session-workspace.ts` | `openSessionWorkspace()` 会话级工作区隔离 |
| `packages/workspace/src/file-write.ts` / `file-fingerprint.ts` / `output-files.ts` | 写入封装、SHA-256 指纹与产出文件定位 |
| `packages/workspace/src/apps.ts` / `app-runtime.ts` | `prepareAccountApps()` 与工作区 Web 应用运行 |

## 3. 架构拓扑与端到端流程图

### 图 1 · 工具声明、按需加载、审批写协调与验证管线图

```mermaid
flowchart LR
  subgraph S1["Stage I · 注册与可见性"]
    RAW["内置工具 + load_tools"] --> PREP["prepare()\n补 purpose + resolveToolMeta"]
    PREP --> VIS["toolsFor(history)\n常驻 + 历史已载 + 本轮推荐"]
  end
  subgraph S2["Stage II · 派发、预占与审批"]
    VIS --> CALL["execTool(call)"]
    CALL --> ARGS["checkedToolArgs\n严格类型校验 / 拒未知项"]
    ARGS --> TGT["writeTargets() → resolvePath()\ntrackParentWrite (try/finally 释放)"]
    TGT --> APR{"requestOperationApproval\n(command vs explicit)"}
    APR -->|拒绝 / 中止| DENY["返回拒绝工具消息"]
  end
  subgraph S3["Stage III · 执行、审计与核验"]
    APR -->|允许| RUN["tool.run(args, ctx)"]
    RUN --> AUD["auditExecution\n(脱敏状态/错误类别/耗时)"]
    AUD --> VER["Verifier.observe()\n(绑定 SHA-256 证据)"]
    VER -.轮末 finally.-> TRK["saveToolSelection\n(轨迹 meta.options)"]
  end
  classDef src fill:#475569,color:#fff
  classDef core fill:#4F46E5,color:#fff
  classDef gate fill:#D97706,color:#fff
  classDef run fill:#0D9488,color:#fff
  classDef out fill:#7C3AED,color:#fff
  classDef err fill:#E11D48,color:#fff
  class RAW,VIS src
  class PREP,CALL core
  class ARGS,TGT,APR gate
  class RUN,VER run
  class AUD,TRK out
  class DENY err
  style S1 stroke-dasharray:5 3
  style S2 stroke-dasharray:5 3
  style S3 stroke-dasharray:5 3
```

### 图 2 · 宿主联网与三端沙箱执行双层解耦架构图

```mermaid
flowchart TB
  subgraph Host["宿主 Node 进程联网层 (不受沙箱断网限制)"]
    WT["web_search / web_fetch /\ndownload_file / http_request"] --> PF["public-fetch.ts\n(fetchPublic + undici ProxyAgent)"]
    PF --> PRX["代理探测链:\nA_HTTP_PROXY → HTTPS/HTTP_PROXY\n→ macOS scutil / Linux GNOME"]
    PF --> SSRF["DNS 防 SSRF 检查\n(拦截私网字面量; 非私有域名放行 TUN 198.18.0.0/15)"]
    WT -.无 Key 搜索链.-> FB["Google HTML\n→ 超时/验证码/空结果 → Baidu HTML"]
  end

  subgraph Sbx["隔离沙箱执行层 (统一受 sandbox_network 开关控制)"]
    CMD["run_command / run_python"] --> SEL{"A_SANDBOX=auto 探测顺序"}
    SEL --> SB1["macOS Seatbelt (sandbox-exec)"]
    SEL --> SB2["Docker 容器\n(host.docker.internal 改写代理)"]
    SEL --> SB3["Linux bwrap\n(--unshare-* / --tmpfs 敏感遮罩)"]
    SEL --> SB4["local (仅降级兜底)"]
    NETFLAG["readSandboxNetworkEnabled()\n(SQLite sandbox_network / A_SANDBOX_NETWORK)"] -.动态读取.-> SB1
    NETFLAG -.-> SB2
    NETFLAG -.-> SB3
  end

  classDef net fill:#0D9488,color:#fff
  classDef gate fill:#D97706,color:#fff
  classDef sbx fill:#4F46E5,color:#fff
  classDef risk fill:#E11D48,color:#fff
  class WT,PF,PRX,FB net
  class SSRF,SEL,NETFLAG gate
  class SB1,SB2,SB3 sbx
  class SB4 risk
  style Host stroke-dasharray:5 3
  style Sbx stroke-dasharray:5 3
```

### 图 3 · 后台 PTY 终端池启动、审批写入与日志回读时序图

```mermaid
sequenceDiagram
  autonumber
  participant M as 模型 (run_command / terminals)
  participant TM as terminal-runtime/manager.ts
  participant SBX as sandbox.ts (子进程 / 容器)
  participant APR as approvals.ts
  participant DB as terminal_logs (SQLite)

  M->>TM: startTerminal(tty, wait_ms)
  TM->>TM: 校验并发池 (项目 6 活跃/16 总池，非项目 2/8)
  TM->>SBX: spawn (容器内 util-linux script 分配 PTY)
  SBX-->>TM: stdout 输出 PTY 就绪标记 (去除标记后入库)
  TM-->>M: 快照 (running, input_ready=true)
  M->>TM: write_stdin(terminalId, input)
  TM->>APR: requestOperationApproval() (等待期间可能退出/变网!)
  APR-->>TM: 允许
  TM->>TM: 再次校验归属/可写/未结束/网络策略未变
  TM->>SBX: 写入 stdin
  alt 网络策略变更 / 主动 stop / 轮次关闭
    TM->>SBX: AbortController.abort() → 等待 done
  else 自然退出
    SBX-->>TM: exitCode
  end
  TM->>DB: 保存有限日志 (bytes / dropped / final_status / body)
  TM->>TM: 移出 active Map + 销毁 input 流 + 清 Timer
```

## 4. 工具调用链与写保护范围

`toolSpecs()` 暴露注册信息，`toolsFor()` 合并禁用项、已加载工具和推荐项。执行器按工具策略校验参数、计算写入目标、请求必要审批，再进入具体工具。命令工具还会选择隔离后端并异步等待子进程。模型请求完成和 OS 进程退出是两个不同的事件，后台命令通过终端 ID 回读。

### `writeTargets` 写保护范围表

| 工具 | 受保护位置 | 说明 |
| --- | --- | --- |
| `write_file` / `edit_file` / `write_document` | 指定文件 | 仅锁目标自身 |
| `file_op` | `mkdir`/`delete` 源子树、`move` 两端、`copy` 目标子树 | 防目录操作影响子任务后代文件 |
| `archive` | `zip` 目标文件、`unzip` 解压目录、`list` 无目标 | 按默认输出路径计算 |
| `download_file` | 指定文件或 `downloads/` 子树 | 文件名可能取决于响应头 |
| `create_artifact` | `output/<会话范围>/` | 写前再核对实际文件 |
| `make_chart` | 图表 SVG 与会话产出目录 | 分开保护两处写入 |
| `run_command` / `run_python` | 工作区根及后代 | 任意代码无法静态推导全部写入 |

## 5. 三级动态命令权限与运行期对象

- **动态审批链**：每次审批前按「**线程覆盖 → 会话覆盖 → 全局 `settings.commandApproval`（`ask` / `readonly` / `auto`）**」实时取值；`approvalPolicy: "explicit"`（删除、外部写等）**严禁被自动模式放行**。
- **临时授权 `grants`**：进程内 `Map`（键 `userId + sessionId + tool`），最长有效期 30 分钟，子工具带 `child:` 前缀，重启即失效；经 `GET/DELETE /api/sessions/:id/agent/controls` 查询与撤销。
- **后台目录与能力缓存**：`dirs`（最多 1,024 条非根目录）与 `observed`（最多 512 条，60s TTL）均为进程内 `Map`，不入 SQLite，不携带授权。

## 6. 失败路径与安全边界

- **跨平台沙箱降级**：`bwrap` 隔离模式下宿主机 `$HOME` 与 `DATA_DIR` 根本不进入挂载命名空间，敏感子目录叠加 `--tmpfs` 遮罩；支持 `A_SANDBOX_SECCOMP_BPF` 与 `A_SANDBOX_CGROUP=1`。
- **路径展开与越界**：`resolvePath` 先展开 `~`（含 `~\` 前缀），再基于 `realpath` 检查授权目录，越界或敏感路径一律抛错拒绝。
- **禁止绕过反爬/验证码**：`web_search` 在 Google 遭遇超时/验证码/空结果时静默切换百度解析，严禁尝试求解或绕过验证码。

## 7. 关键配置与降级条件

`A_SANDBOX` 自动模式先检查 macOS 的 sandbox-exec，再检查显式镜像、Linux bwrap，最后退到 local。显式指定不可用的 bwrap 或跨平台使用 seatbelt 会警告并退回未隔离模式。启动 Docker 后若未指定镜像名，使用 a-ai-sandbox:latest。联网策略由已保存的数据库配置优先决定。审批等待与临时授权分别由 WAIT_MS、GRANT_MS 控制，等待取消会结束本次审批。

详见[环境变量](../../_generated/configuration.md)和[按角色计算的权限矩阵](../../_generated/permission-matrix.md)。

## 8. 已知坑、验证命令与关联文档

- **已知坑**：Linux `bwrap` 在 macOS 宿主仅通过参数构造与契约单测（`terminal.test.mjs`），**Linux 内核实机 PTY 与容器回收待独立验收**。
- **已知坑**：前台 Bash 并发省略 `cwd` 时没有目录互斥锁，依赖特定目录的并发命令应显式传 `cwd`。
- **已知坑**：`terminal_logs` 仅保存退出后或限额日志供 `readLog` 回读，无法跨进程恢复交互 PTY。
- **验证命令**：
  - `node --experimental-strip-types --test packages/tool-runtime/test/*.test.mjs packages/tools/test/*.test.mjs packages/terminal-runtime/test/*.test.mjs packages/permissions/test/*.test.mjs`
- **关联文档**：[tool-catalog.md](../../_generated/tool-catalog.md) · [终端执行图](../../diagrams/runtime/terminal-runtime-01-execution.svg) · [工具派发图](../../diagrams/runtime/tool-runtime-01-dispatch-pipeline.svg) · [2026-12-28 bwrap 与代理档案](../../history/2026-12-28-linux-bwrap-and-host-proxy.md)
