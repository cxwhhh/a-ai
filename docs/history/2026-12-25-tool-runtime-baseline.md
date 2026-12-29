---
title: 工具运行时主轮派发与验证证据基线（历史档案）
domain: runtime
kind: history
status: superseded
truth_source: false
superseded_by: docs/domains/runtime/SPEC.md
packages: [packages/tool-runtime, packages/tools, packages/verifier]
updated: 2026-12-25
---

> 本篇由原 `docs/architecture/tool-runtime.md`（01–03 节）与 `docs/reference/tool-runtime.md`（01–05 节）于 2026-12-29 按日期重构整合。2026-12-28 宿主联网/代理增补见 [2026-12-28-Linux沙箱bwrap与宿主联网代理双层解耦.md](./2026-12-28-linux-bwrap-and-host-proxy.md)，读取工具内联与回读机制见 [2026-12-28-读取工具内联预算与上下文回读机制.md](./2026-12-28-read-budget-and-evidence-readback.md)。

## 一、主轮派发与验证架构

# 工具运行时与主轮派发

2026-12-25 · 基于 `main@5fec41a` 的本地实现。配套[类型和函数索引](#二接口数据字典函数与测试索引)及[矢量图](../diagrams/runtime/tool-runtime-01-dispatch-pipeline.svg)。

![从声明、派发到结果核验](../diagrams/runtime/tool-runtime-01-dispatch-pipeline.png)

## 01　注册与可见性

`packages/tools/src/` 下的 37 个内置工具和 `makeLoadTools` 生成的加载器由 `packages/tool-runtime/src/index.ts` 组装。`prepare` 在服务端同步检查元数据，给模型说明书增加 `purpose` 并包装异步执行函数。`Tool.meta` 是声明工具行为的统一入口。模型只收到 `ToolSpec`，不能通过参数覆盖执行策略。没有迁移的旧工具保留原有默认行为。

`AgentTools.register` 用 Cordis 的 `ctx.effect` 将登记与插件生命周期绑定。每个实例都有独立 Map。复制说明书和兼容键数组，保留路径回调引用。卸载只删除当初登记的条目。加载器在运行时重查当前实例的目录，避免旧加载器继续公布已卸载的工具。这里信任服务端插件代码，声明校验不能隔离恶意插件。

每次请求先用 `loadedNames` 从历史调用恢复直接用过或请求加载过的工具，再用 `explainSuggestedTools` 从最近一次非反馈用户输入和此后的后台命令推荐内置工具。`toolsFor` 过滤禁用项、按登记顺序输出说明书。插件的按需项经历史加载后出现。目录隐藏和执行禁用分别在注册表与 `execTool` 检查。预载只改变可见的说明书，模型仍自行选择。

## 02　执行、写入协调与审批

1. `packages/agent-loop/src/run.ts` 中 `executeTurn` 处理流式响应，`toBatches` 将允许并行的调用分组。普通写工具独占一批，委派工具另有调度规则。异步重叠来自 JavaScript 等待 I/O 时继续处理事件，分批本身不会创建操作系统线程。命令和 Python 的进程及容器边界见[终端运行时](./2026-12-25-terminal-runtime-baseline.md)。
2. `execTool` 查注册表并解析参数。有写目标时先用 `checkedToolArgs` 规范参数，再把参数、工作区与会话 ID 交给 `writeTargets`。`reserve` 调用 `resolvePath(..., "write")` 执行路径授权，只有工作区内的真实目标进入 `trackParentWrite`。普通工具的 `prepare.run` 同样检查入参，独立调用工具仍然生效。子任务通过 `executeScopedTool` 使用相同校验，再执行任务专属读写范围和版本检查。
3. 主轮对每个目标保存一个释放函数。占位、等待审批、工具执行及产出写入由同一段 `try/finally` 包住。第二个目标冲突、工具抛错或取消导致调用结束时，已取得的占位都会释放。该协调器处理同一账号、同一会话的父子任务冲突。它不能代替跨进程文件锁、目录授权或数据库事务，也不会撤销已经成功的 I/O。

| 操作 | 受保护的位置 | 选择依据 |
| --- | --- | --- |
| write_file、edit_file、write_document | 指定文件 | 只锁该目标 |
| file_op | mkdir / delete 保护源子树，move 同时保护两端，copy 保护目标子树 | 目录操作可能影响子任务持有的后代 |
| archive | zip 保护目标文件，unzip 保护解压目录，list 无目标 | `archiveOutput` 用解析后的源路径计算默认名 |
| download_file | 指定文件或 `downloads/` 子树 | 文件名可能取决于响应头 |
| create_artifact | `output/<会话范围>/`，写前再核对实际文件 | 同轮重名沿用卡片及文件，历史文件可能位于旧目录 |
| make_chart | `resolveChartOutputPath` 返回的 SVG 和会话产出目录 | 图表与侧栏副本分开写入 |
| run_command、run_python | 工作区根及后代 | 工具调用期间无法从任意代码推导全部写入。后台进程返回后不延长本次占位 |

`ToolContext.confirm` 由执行器提供。主轮传入派发时取得的 `approvalPolicy`，子任务从自身作用域取得并转发，独立审批同样适用。`requestOperationApproval` 在等待期间持有可取消的 Promise，用户答复或中止使等待结束。`explicit` 跳过命令自动放行分支，仍尊重有效的同范围临时授权。工具实现负责在风险操作前发起确认。策略本身不会生成确认请求。

`execTool` 将执行异常和正常返回统一转换成工具消息，按 `auditExecution` 记录调用 ID、状态、错误类别与时长。审批决定和实际执行结果分开记录。终端保留已有专用审计。新增工具级记录不复制请求正文、文件内容或 URL。

## 03　证据与轮末诊断

`Verifier.begin` 在执行前保留当前文件版本引用。`observe` 记录成功的 Python 写入和编辑，依据 `artifactId` 找到真实产出文件。`workspaceVerification` 复用工作区读权限，使用同步文件描述符分块读取普通文件，逐块计算 SHA-256 内容摘要，比较前后的大小与变更时间，最后关闭描述符。单文件超过 20 MiB、读失败或读中变化时保持待验。同步扫描会占用事件循环，批量大文件的延迟仍需压测。

直接运行使用回执 `ranIn`、参数 `cwd`、默认 `.` 的优先级。识别单条 Python 脚本命令、有限的 pytest 选项及内联全文。目录套件只匹配指定范围内的 `test_*.py` 和 `*_test.py`，不推论业务模块覆盖率。后台回执按终端 ID 关联启动时版本，成功退出后再检查版本。外部修改在下次刷新时使旧证据失效。`snapshot` 返回独立副本，`check` 仍受反馈预算限制。证据保存在本轮内存，未接入跨轮完成状态。命令识别不覆盖复杂 Shell 表达式，也无法证明解释器内部执行过哪些行。

`ToolSelectionTracker` 在有轨迹的主请求登记实际提供的说明书，按工具名去重。轮末 `runAgent` 的 `finally` 通过 `recordToolSelection → saveToolSelection` 定位最后一条主请求，使用 SQLite 的 `json_set` 补充 `meta.options.toolSelection`。更新同时约束会话、运行、输入、请求 ID、类型与阶段，已有字段不覆盖。失败只影响诊断。旧轨迹可缺省该字段，模型请求体、提示词缓存前缀和数据库表结构均保持兼容。

---

## 二、接口、数据字典、函数与测试索引

2026-12-25 · `main@5fec41a` 本地改动。配套[派发架构](#一主轮派发与验证架构)。下列路径相对 `packages/`。`?` 表示可省略，未列默认值时缺省为 `undefined`。类型取自服务端源码，除明确标出的说明书、消息和轨迹外，运行时对象均留在本进程。

### 01　声明与策略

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

### 02　单次调用上下文与结果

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

`ApprovalRequest` 必填 `command: string`、`reason: string`、`readonly: boolean`，由工具生成供审批卡片使用。审批策略独立由执行器传入。等待与临时授权见[终端参考](./2026-12-25-terminal-runtime-baseline.md)。

`ToolResult.content: string` 必填，形成工具消息，可进入会话历史及模型上下文。可选 `artifactId?: string` 关联产出、`status?: ToolStatus` 指定终态、`errorKind?: ErrorKind` 标识错误分类。类型来自 `protocol/src/lib/shared.ts`。缺少状态时由执行层推断。审批允许与执行成功是两个独立事实。

### 03　注册与派发函数索引

| 文件和入口 | 入参、返回值及调用关系 |
| --- | --- |
| tool-runtime/src/types.ts · resolveToolMeta | 同步取 Tool 的 meta 与 parallelSafe，返回带 effect、strictArgs、rejectUnknownArgs、auditExecution 默认值的策略，非法组合抛错 |
| tool-runtime/src/index.ts · findTool / toolSpecs / isDeferred | 以名称取内置工具或 undefined、列出说明书、判断按需标记，均同步 |
| tool-runtime/src/index.ts · loadedTools / toolsFor / deferredCatalog | 历史生成 `Set<string>`。历史、可选禁用表与 onSuggested 回调生成 `ToolSpec[]`。目录按禁用表返回字符串 |
| tool-runtime/src/load-tools.ts · loadedNames / catalogFor / makeLoadTools | 历史和判定函数恢复名称集合，工具数组和可选前缀生成目录，目录回调构建异步加载工具。无匹配抛错，部分命中分别返回 loaded 和 unknown |
| tool-runtime/src/agent-tools.ts · copyTool / register / findTool / toolsFor / toolSpecs / deferredCatalog | 同步复制声明、合并本实例目录。登记冲突抛错，register 返回 `() => void \| Promise<void>`，卸载时按对象身份清理 Map |
| tool-runtime/src/validate.ts · withPurpose / prepare / checkedToolArgs / checkArgs / explainError | 说明书增强与执行包装。checkedToolArgs 从工具解析策略，checkArgs 对参数对象执行顶层类型转换、枚举与数组元素检查，处理必填别名后拒绝未知项。返回规范对象或抛错。执行异常经 explainError 转译 |
| tool-runtime/src/targets.ts · artifactDirectory / artifactTarget | 会话 ID 转为安全目录名，分别返回字符串和包含后代的 WriteTarget |
| tools/src/make-chart.ts · resolveChartOutputPath，file-ops.ts · resolveDownloadLockTarget / fileTargets，archive.ts · archiveOutput | 分别从路径与标题、下载参数、动作与两端路径、实际源与打包动作同步求输出名或目标，参见[范围表](#一主轮派发与验证架构) |
| agent-loop/src/run.ts · toBatches / execTool / saveArtifactFile | 调用数组分批，单次调用异步返回 StoredMessage。预占冲突拒绝，finally 释放。产出写入前核对候选路径，写失败可只留会话快照 |
| permissions/src/approvals.ts · requestOperationApproval | 读取策略、身份、请求和信号，异步返回 boolean。子任务经 child-runner 的 confirm 转发作用域内策略 |

### 04　验证与诊断数据

`verifier/src/verify.ts` 中的对象只存在于本轮 Verifier。`new Verifier(maxRounds, deps?)` 的 `VerificationDeps` 提供可选 `normalizePath?: (p: string, cwd?: string) => string` 和 `hashFile?: (canonicalPath: string) => string | null`。生产由 `verifier/src/workspace.ts` 的 `workspaceVerification(workspace: string)` 创建。无依赖测试只模拟路径与正文。

- `UnverifiedEntry` 必填 `displayPath: string`、`canonicalPath: string`、`contentHash: string | null`、`writtenByCallId: string`。可选 `inlineCode?: string` 只接收完整正文。track 建立记录，refresh 检测外部变化后替换条目并移除旧正文。无落盘路径的产出使用内部标识，标题不参与文件访问。
- `VerificationEvidence` 必填 `targetPath: string`、`verifiedHash: string | null`、`verifierCallId: string`、`commandOrTool: string`、`cwd: string`、`scope: "exact-path" | "inline-code" | "test-suite"` 和 `verifiedAt: number`（毫秒）。verify 写入按规范路径索引的 Map。提供磁盘依赖时摘要缺失不能通过。命令原文只留在本轮证据中，不进入选用统计。
- `begin(call)` 以调用 ID 保存版本 Map 的浅副本。`observe(call, result, file?)` 消费本次副本，后台运行转入按终端 ID 索引的 pending。`pythonTargets` 解析有限命令子集。`verifyCommand` 对照启动版本、终态和路径。`snapshot(): VerificationSnapshot` 返回只读 `verified: readonly Readonly<VerificationEvidence>[]`、`unverified: readonly string[]`、`pending: readonly string[]` 三组副本，后两项为显示路径和终端 ID。`check()` 返回有限轮次的反馈或 null。以上均同步，实例随主轮释放。
- `tool-runtime/src/selection.ts` 的 `explainSuggestedTools(history)` 同步生成 `SuggestedToolMatch[]`，每项必填 `name: string`、`source: "user_query" | "background_command"`、`ruleId: string`。`suggestedTools` 保留名称 Set 接口。`ToolSelectionTracker.offered` 登记可见工具和首次推荐，`observe` 记录已收到回执的调用及成功补载，`snapshot` 生成新数组。
- `conversation-trace/src/types.ts` 的 `ToolSelectionStats` 含四个必填只读字符串数组。`suggested` 是实际新预载项，`hit` 是其中被调用的项，`wasted` 是未调用项，`fallbackLoaded` 是之前不可见且 load_tools 成功返回的名称。命中不要求业务成功。分母为零时不计算命中率。
- `conversation-trace/src/recorder.ts` 的 `recordToolSelection(id, stats)` 同步调用 `store.ts` 的 `saveToolSelection(scope, id, stats)`，仅首次更新匹配的主请求。`TraceEntryMeta.options?.toolSelection` 经轨迹读取接口返回，不放入模型选项。旧记录和未启用轨迹的轮次无该统计。

### 05　行为测试索引

- `tool-runtime/test/tool-runtime.test.mjs` 的 8 项覆盖全量声明、严格校验和旧参数、插件生命周期、显式审批、推荐边界、真实协调器冲突与部分释放、同名产出、SQLite 轨迹及请求隔离。
- `verifier/test/evidence.test.mjs` 的 6 项覆盖同名路径、修改或删除、后台版本与终端 ID、pytest 范围、内联全文、缩进和无落盘标题等边界。
- `tools/test/tools-hardening.test.mjs`、`terminal-runtime/test/terminal.test.mjs`、`permissions/test/approvals.test.mjs`、`subagent/test/brute-force-round5.test.mjs` 及仓库根 `tests/runtime-hardening.test.mjs` 保留原有工具、终端、审批、子任务和旧构造接口回归。
