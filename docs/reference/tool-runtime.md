# 工具运行时接口参考

2026-12-25 · `main@5fec41a` 本地改动。配套[派发架构](../architecture/tool-runtime.md)。下列路径相对 `packages/`。`?` 表示可省略，未列默认值时缺省为 `undefined`。类型取自服务端源码，除明确标出的说明书、消息和轨迹外，运行时对象均留在本进程。

## 01　声明与策略

`tool-runtime/src/types.ts` 的 `Tool<A = Record<string, unknown>>`、`ToolMeta`、`WriteTarget`、`ToolContext`、`ApprovalRequest` 和 `ToolResult` 均为独立接口。`ToolRegistry` 是注册表契约，`AgentTools` 继承 Cordis `Service` 并实现此接口。

| 对象与字段 | TypeScript 类型 | 来源、默认值与用途 |
| --- | --- | --- |
| Tool.spec | `ToolSpec` | 必填，工具作者提供模型可见的说明书，prepare 补 purpose。AgentTools 交付副本 |
| Tool.run | `(args: A, ctx: ToolContext) => Promise<ToolResult>` | 必填，执行器等待完成，异常转工具错误。不得缓存本次上下文供后续轮次使用 |
| Tool.meta? | `ToolMeta` | 服务端注册时检查，派发及校验时解析。旧工具省略时由 parallelSafe 推导 |
| Tool.parallelSafe? | `boolean` | 普通工具缺省串行。只读工具也需显式为 true 才允许并发 |
| Tool.endsTurn? | `boolean` | 缺省继续，ask_user 完成后结束本轮 |
| ToolMeta.effect | `ToolEffect` | 必填。`readonly` 只读、`workspace_write` 工作区写、`external_write` 外部或持久状态变更、`exec` 执行代码、`control` 控制流程。旧工具无 meta 时并行安全推导 readonly，否则 control |
| deferredBrief? | `string` | 非空时进入按需目录，否则常驻。简述可进入系统提示 |
| strictArgs? | `boolean` | 非只读默认 true，禁止为缺失必填字段猜别名 |
| rejectUnknownArgs? | `boolean` | 两类写入和 exec 默认 true，其他默认 false，特殊只读和控制工具可收紧 |
| compatUnknownKeys? | `readonly string[]` | 默认无例外。run_command 兼容 description。仅透传，不能补必填字段 |
| approvalPolicy? | `"command" \| "explicit"` | 主、子审批入口读取，缺省走历史名称回退。explicit 禁止命令模式自动批准 |
| auditExecution? | `boolean` | 两类写入默认 true。execTool 结算时记录脱敏状态，执行代码沿用专门审计 |
| writeTargets? | `(args: Record<string, unknown>, context: Pick<ToolContext, "workspace" \| "sessionId">) => WriteTarget[]` | 同步计算本次目标，缺省不预占。服务器提供第二参数，旧的单参数回调仍可用。复制工具时保留函数引用 |
| WriteTarget.raw | `unknown` | 必填，入口只处理非空字符串，先解析授权路径再登记 |
| WriteTarget.includeDescendants? | `boolean` | 缺省仅目标本身，true 同时保护子树。调用结束释放 |

`resolveToolMeta` 拒绝非法分类、非只读并发、只读声明写目标及格式错误的选项。它不分析函数体。插件若绕过注册包装、直接访问宿主资源，声明不能提供进程隔离。

## 02　单次调用上下文与结果

`agent-loop/src/run.ts` 或 `subagent/subagent-child/src/scoped-tool-executor.ts` 为每次执行构造上下文。路径、身份和权限来自服务器。对象在执行期间共享给该工具，回调及信号本身不进入模型请求或持久化存储。

| ToolContext 字段 | TypeScript 类型 | 所有者与边界 |
| --- | --- | --- |
| sessionId、workspace | 各 `string`，必填 | 会话标识及工作区绝对路径，用于授权和输出目录 |
| inputId?、projectId?、userId? | 各 `string` | 本轮历史边界、项目归属与审计身份 |
| disabledTools? | `Readonly<Record<string, string>>` | 本轮禁用原因，加载器过滤 |
| readPath?、writePath? | `(path?: string) => Resolved`、`(path: string) => Resolved` | 子任务能力范围，Resolved 来自 workspace/src/access.ts，越权抛错 |
| isolatedPython? | `{ inputs: readonly string[], optionalOutputs: readonly string[] }` | 子任务独立环境的 Python 输入和可选输出 |
| isolatedCommand? | `{ inputs: readonly string[], ownedFiles: readonly string[] }` | 独立命令项目副本的读入集合和允许提交的文件 |
| fileCommitted?、checkWebUrl? | `(path: string) => void`、`(url: URL) => void` | 记录提交和检查跳转目标 |
| emitArtifact | `(a: Omit<Artifact, "id" \| "createdAt">) => Artifact`，必填 | 主轮分配或复用 ID，写文件及会话版本，推入事件队列。子任务可限制此能力 |
| signal? | `AbortSignal` | 上游控制器发出取消，耗时工具监听，终态释放资源。取消不回滚已完成写入 |
| checkpointFileWrite? | `(path: string, beforeHash: string \| null, expectedHash: string) => void` | 主轮绑定调用 ID，保存写前检查点。null 表示原文件不存在 |
| onOutput? | `(delta: string, stream: "out" \| "err") => void` | 输出事件交给界面，不直接回填模型 |
| confirm? | `(req: ApprovalRequest) => Promise<boolean>` | 执行器等待用户答复或取消，拒绝时由工具停止风险动作。独立测试可不提供 |

`ApprovalRequest` 必填 `command: string`、`reason: string`、`readonly: boolean`，由工具生成供审批卡片使用。审批策略独立由执行器传入。等待与临时授权见[终端参考](terminal-runtime.md)。

`ToolResult.content: string` 必填，形成工具消息，可进入会话历史及模型上下文。可选 `artifactId?: string` 关联产出、`status?: ToolStatus` 指定终态、`errorKind?: ErrorKind` 标识错误分类。类型来自 `protocol/src/lib/shared.ts`。缺少状态时由执行层推断。审批允许与执行成功是两个独立事实。

## 03　注册与派发函数索引

| 文件和入口 | 入参、返回值及调用关系 |
| --- | --- |
| tool-runtime/src/types.ts · resolveToolMeta | 同步取 Tool 的 meta 与 parallelSafe，返回带 effect、strictArgs、rejectUnknownArgs、auditExecution 默认值的策略，非法组合抛错 |
| tool-runtime/src/index.ts · findTool / toolSpecs / isDeferred | 以名称取内置工具或 undefined、列出说明书、判断按需标记，均同步 |
| tool-runtime/src/index.ts · loadedTools / toolsFor / deferredCatalog | 历史生成 `Set<string>`。历史、可选禁用表与 onSuggested 回调生成 `ToolSpec[]`。目录按禁用表返回字符串 |
| tool-runtime/src/load-tools.ts · loadedNames / catalogFor / makeLoadTools | 历史和判定函数恢复名称集合，工具数组和可选前缀生成目录，目录回调构建异步加载工具。无匹配抛错，部分命中分别返回 loaded 和 unknown |
| tool-runtime/src/agent-tools.ts · copyTool / register / findTool / toolsFor / toolSpecs / deferredCatalog | 同步复制声明、合并本实例目录。登记冲突抛错，register 返回 `() => void \| Promise<void>`，卸载时按对象身份清理 Map |
| tool-runtime/src/validate.ts · withPurpose / prepare / checkedToolArgs / checkArgs / explainError | 说明书增强与执行包装。checkedToolArgs 从工具解析策略，checkArgs 对参数对象执行顶层类型转换、枚举与数组元素检查，处理必填别名后拒绝未知项。返回规范对象或抛错。执行异常经 explainError 转译 |
| tool-runtime/src/targets.ts · artifactDirectory / artifactTarget | 会话 ID 转为安全目录名，分别返回字符串和包含后代的 WriteTarget |
| tools/src/make-chart.ts · resolveChartOutputPath，file-ops.ts · resolveDownloadLockTarget / fileTargets，archive.ts · archiveOutput | 分别从路径与标题、下载参数、动作与两端路径、实际源与打包动作同步求输出名或目标，参见[范围表](../architecture/tool-runtime.md) |
| agent-loop/src/run.ts · toBatches / execTool / saveArtifactFile | 调用数组分批，单次调用异步返回 StoredMessage。预占冲突拒绝，finally 释放。产出写入前核对候选路径，写失败可只留会话快照 |
| permissions/src/approvals.ts · requestOperationApproval | 读取策略、身份、请求和信号，异步返回 boolean。子任务经 child-runner 的 confirm 转发作用域内策略 |

## 04　验证与诊断数据

`verifier/src/verify.ts` 中的对象只存在于本轮 Verifier。`new Verifier(maxRounds, deps?)` 的 `VerificationDeps` 提供可选 `normalizePath?: (p: string, cwd?: string) => string` 和 `hashFile?: (canonicalPath: string) => string | null`。生产由 `verifier/src/workspace.ts` 的 `workspaceVerification(workspace: string)` 创建。无依赖测试只模拟路径与正文。

- `UnverifiedEntry` 必填 `displayPath: string`、`canonicalPath: string`、`contentHash: string | null`、`writtenByCallId: string`。可选 `inlineCode?: string` 只接收完整正文。track 建立记录，refresh 检测外部变化后替换条目并移除旧正文。无落盘路径的产出使用内部标识，标题不参与文件访问。
- `VerificationEvidence` 必填 `targetPath: string`、`verifiedHash: string | null`、`verifierCallId: string`、`commandOrTool: string`、`cwd: string`、`scope: "exact-path" | "inline-code" | "test-suite"` 和 `verifiedAt: number`（毫秒）。verify 写入按规范路径索引的 Map。提供磁盘依赖时摘要缺失不能通过。命令原文只留在本轮证据中，不进入选用统计。
- `begin(call)` 以调用 ID 保存版本 Map 的浅副本。`observe(call, result, file?)` 消费本次副本，后台运行转入按终端 ID 索引的 pending。`pythonTargets` 解析有限命令子集。`verifyCommand` 对照启动版本、终态和路径。`snapshot(): VerificationSnapshot` 返回只读 `verified: readonly Readonly<VerificationEvidence>[]`、`unverified: readonly string[]`、`pending: readonly string[]` 三组副本，后两项为显示路径和终端 ID。`check()` 返回有限轮次的反馈或 null。以上均同步，实例随主轮释放。
- `tool-runtime/src/selection.ts` 的 `explainSuggestedTools(history)` 同步生成 `SuggestedToolMatch[]`，每项必填 `name: string`、`source: "user_query" | "background_command"`、`ruleId: string`。`suggestedTools` 保留名称 Set 接口。`ToolSelectionTracker.offered` 登记可见工具和首次推荐，`observe` 记录已收到回执的调用及成功补载，`snapshot` 生成新数组。
- `conversation-trace/src/types.ts` 的 `ToolSelectionStats` 含四个必填只读字符串数组。`suggested` 是实际新预载项，`hit` 是其中被调用的项，`wasted` 是未调用项，`fallbackLoaded` 是之前不可见且 load_tools 成功返回的名称。命中不要求业务成功。分母为零时不计算命中率。
- `conversation-trace/src/recorder.ts` 的 `recordToolSelection(id, stats)` 同步调用 `store.ts` 的 `saveToolSelection(scope, id, stats)`，仅首次更新匹配的主请求。`TraceEntryMeta.options?.toolSelection` 经轨迹读取接口返回，不放入模型选项。旧记录和未启用轨迹的轮次无该统计。

## 05　行为测试索引

- `tool-runtime/test/tool-runtime.test.mjs` 的 8 项覆盖全量声明、严格校验和旧参数、插件生命周期、显式审批、推荐边界、真实协调器冲突与部分释放、同名产出、SQLite 轨迹及请求隔离。
- `verifier/test/evidence.test.mjs` 的 6 项覆盖同名路径、修改或删除、后台版本与终端 ID、pytest 范围、内联全文、缩进和无落盘标题等边界。
- `tools/test/tools-hardening.test.mjs`、`terminal-runtime/test/terminal.test.mjs`、`permissions/test/approvals.test.mjs`、`subagent/test/brute-force-round5.test.mjs` 及仓库根 `tests/runtime-hardening.test.mjs` 保留原有工具、终端、审批、子任务和旧构造接口回归。

## 06　2026-12-28 · 宿主联网代理与 `web_search` 默认 Google → 百度回退

- `packages/sandbox/src/public-fetch.ts`：`resolveProxyUrl` 按 `A_HTTP_PROXY`（显式空串禁用全部代理）→ `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY` → macOS `scutil --proxy` 探测（`A_NO_SYSTEM_PROXY=1` 关闭）选择 `undici.ProxyAgent`；直连路径继续通过 DNS 检查防 SSRF，仅对非私有域名放行 `198.18.0.0/15`（`A_ALLOW_FAKE_IP !== "0"`）。
- `packages/sandbox/src/public-fetch.ts`（Docker 代理增强）：`A_HTTP_PROXY` 空串兼容 Docker Compose `${VAR:-}` 缺省回退，仅 `off`/`none`/`direct` 显式强制直连；Linux 自动探测 `/etc/environment` 与 GNOME `gsettings`（`A_AUTO_DETECT_PROXY=0` 关闭）；新增 `rewriteProxyForDocker` 与 `resolveDockerProxyEnv`，宿主机回环代理自动改写为 `host.docker.internal` 并在 `createContainer` 注入 `--add-host host.docker.internal:host-gateway`。
- `packages/tools/src/web-search.ts`：全部请求经 `fetchPublic` 发送；无 API Key 时默认 `google`（`parseGoogleHtml`）→ 失败/超时/验证码/空结果自动切换 `baidu`（`parseBaiduHtml`）；配置 `GOOGLE_SEARCH_API_KEY + GOOGLE_SEARCH_CX`、`TAVILY_API_KEY` 或 `BRAVE_SEARCH_API_KEY` 时优先调用对应 API 并在失败后沿链回退。Agent 工具回执含 `{ query, engine, fallbackFrom?, results }`。另导出 `searchInternetGoogleFirst(query, options)` 供原有结构化搜索接口使用（右栏现用 [浏览器接口](browser.md)）：固定优先 Google（有 Google API Key/CX 时走官方 JSON API，否则走网页 HTML），失败/超时/空结果静默切换百度，返回仅含 `{ query, results }` 且报错文案中性，绝不向前端暴露引擎或切换过程。
- `apps/server/src/routes/api/web-search/route.ts`：注册 `GET /api/web-search?q=...&limit=...`（需登录态校验、`Cache-Control: no-store`、`q` 非空且 ≤500 字符），调用 `searchInternetGoogleFirst`；成功仅返回 `{ query, results }`，全部失败返回 `502` 中性文案，取消返回 `499`。
- `packages/tools/src/get-environment.ts`：新增 `sandboxNetwork`、`webToolsAvailable: true`、`networkNote`，避免模型因 `network: false` 误判为无法联网。

## 2026-12-28 · 读取工具与内联预算（aeed17d 工作区）

### 运行时字段与函数

| 定义 | 类型和缺省行为 | 调用关系与生命周期 |
| --- | --- | --- |
| `packages/tool-runtime/src/types.ts` 的 `ToolContext.contextWindow?` | `number`，正数表示模型可用上下文总量，单位 token。省略时采用大页上限 | 主轮 `executeTurn` 把窗口写入本轮 `ExecCtx.contextWindow: number`，经 `execTool` 传给 `tool.run`。子轮由 `executeScopedTool` 从 `ResearchContext` 传入。进程内只读，不持久化，也不接受模型参数覆盖 |
| `packages/protocol/src/lib/tool-result-budget.ts` 的 `readPageBudget(contextWindow?: number): number` | 有效窗口取 `min(48000, max(256, floor(window × 0.4)))`，否则 48000 | 单页估算预算，供生产端与存储判定共同读取。与整轮可用余额不同 |
| 同文件 `fitReadPage<T>(size: number, budget: number, render: (size: number) => T): T \| undefined` | 首次渲染整页，超限后在正长度前缀中二分查找。纯文本直接计数，对象按序列化的 JSON 估算 | 同步无持久状态。每次重建结果与游标，不能容纳最小回执时交由调用方报错或切换为单行分片 |
| 同文件 `safePageEnd(text: string, end: number): number` | 边界落在 UTF-16 代理对中间时退一位 | 文件和文档按原字符串切片使用。历史回读和子证据另按码点定位 |
| `packages/storage/src/tool-results.ts` 的 `describeToolResult(name: string, content: string, contextWindow?: number): StoredMessage["toolResult"]` | 普通 16000，grep、glob、list_files、web_search、web_fetch 32000，read_file 和 read_document 48000，research、delegate_tasks、recover_subagent_tasks、manage_agents 4000。各档再取单页预算较小者 | 同步返回 undefined 表示内联。严格超限才生成 fields 和可选 preview，随正文同条落库，模型请求可使用指针。既有记录不批量重算 |
| 同文件 `readToolResult(userId: string, sessionId: string, resultId: string, offset: number, limit: number, query?: string, targetSessionId?: string, contextWindow?: number)` | 同步读 SQLite 后返回页对象或 null。只有当前用户可读会话中未被替代的工具消息可见 | `readSavedToolResult.run` 校验参数且把不可读和不能容纳回执的情况转为工具错误。原消息不变，回读本身不再生成指针 |

### 工具输入与回执

- `packages/tools/src/files.ts` 的 `readFile.run` 读取 `path: string`。可选 `offset?: number` 是从 1 开始的行号，默认 1。`limit?: number` 默认 3000 行，最大 8000 行。新增 `column?: number` 为起始行从 0 开始的 UTF-16 偏移，默认 0，必须是行内安全整数且不能落在代理对中间。每页原文最多 160000 个 UTF-16 单元，行号与转义另计入 token。返回的 `startLine: number` 和 `endLine: number` 含首尾行。`nextOffset?: number` 仅在还有后文时出现。若同时有 `nextColumn?: number`，下一次传同一行及该列，例如 `{"path":"a.json","offset":1,"column":159999}`。两个游标随消息正文保存并可进入模型上下文，卸载时可提取进 fields。读取不锁定文件快照。
- `packages/tools/src/documents.ts` 的 `readDocument.run` 异步提取文本，对提取结果按同一字符及 token 上限切片。`offset?: number` 默认 0，`nextOffset?: number` 为提取文本的 UTF-16 偏移，续读需保持相同 pages 和 sheet。读取工具均保留原路径授权与文件体积限制。
- `packages/tools/src/read-tool-result.ts` 的 `readSavedToolResult.run` 接收 `resultId: string`、可选 `sessionId?: string`、`query?: string`（最长 200）、`offset?: number`（默认 0）、`limit?: number`（默认 64000，范围 1–160000）。`totalChars: number`、`nextOffset: number | null` 按原消息 Unicode 码点计，null 表示末页。query 按行返回首个命中附近最多 2048 码点，受 limit 和单页预算四分之一约束。`matches[].offset: number` 指片段在原文中的起点。命中列表与可读正文共同计费，`totalMatches` 统计从本次偏移可匹配的行数。跨页从首条未返回命中继续。

### 测试索引

`packages/context-engine/test/context.test.mjs` 覆盖各档临界值、主轮 2001 行实读、长行列游标、文档、密集匹配、单行尾部命中与默认及最大页。`context-edge-cases.test.mjs` 覆盖普通预览和权限，`context-stress.test.mjs` 覆盖委派结构、CRLF 与 emoji。子任务见 [子任务测试索引](subagent-tests.md)。
