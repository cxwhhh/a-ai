---
title: 终端运行时执行目录、探测与后台终端基线（历史档案）
domain: runtime
kind: history
status: superseded
truth_source: false
superseded_by: docs/domains/runtime/SPEC.md
packages: [packages/terminal-runtime, packages/sandbox]
updated: 2026-12-25
---

> 本篇由原 `docs/architecture/terminal-runtime.md`（1–5 节）与 `docs/reference/terminal-runtime.md`（1–6 节）于 2026-12-29 按日期重构整合。2026-12-28 的 Linux `bwrap` 沙箱与代理透传增补已独立拆至 [2026-12-28-Linux沙箱bwrap与宿主联网代理双层解耦.md](./2026-12-28-linux-bwrap-and-host-proxy.md)。

## 一、执行架构与生命周期

# 终端运行时 · 执行目录、程序探测与后台终端

基准为 `main@7b764b5` 加 2026-12-25 本地整合改动。本文描述当前实现。[接口、字段及测试索引](#二接口数据字典函数与测试索引)。

![终端执行路径与状态变化](../diagrams/runtime/terminal-runtime-01-execution.svg)

[高清 PNG · 3840 × 2160](../diagrams/runtime/terminal-runtime-01-execution.png)

## 1. 从工具请求到子进程

主循环在 Node.js 服务进程内派发工具。一次 Agent 任务是逻辑执行单元。工具的 Promise 由事件循环调度，文件系统异步调用、子进程和容器各有独立生命周期。Bash 或 Python 由操作系统启动，JavaScript 等待 I/O 时不会为每个 Agent 分配一条专属系统线程。

1. `packages/tools/src/{run-command,run-python,get-environment}.ts` 调用 `useTemporaryStorage()` 计算实际模式。子任务的项目副本和隔离 Python 在专用分支先行处理。主任务的三个入口共用 `packages/terminal-runtime/src/directory.ts` 的 `executionDirectory()`。相对 cwd 从工作区根解析。本机对照 realpath 和允许目录，Docker 在容器内再次用物理路径校验。
2. `packages/sandbox/src/sandbox.ts` 的 `runInSandbox()` 进入对应执行后端。Docker 先定位挂载根，`docker-storage.ts` 的 `dockerRunStorage()` 准备临时目录，最后执行显式目录切换。临时轮次默认使用 /tmp/aai-scratch，项目授权决定能否选择持久执行。修改目录不会调整挂载权限。
3. 前台 Bash 省略 cwd 且持久运行时，EXIT trap 输出最终物理目录。Node.js 收到的 stdout 块可能截断这条记录，收集器暂存未结束的标记行，再由 `saveDir()` 校验归属。多个同键命令没有互斥锁，实际顺序由退出回执决定。依赖特定目录的并发调用应显式传 cwd。目录失效时清理旧记录，失败的操作不会自动重放。
4. Python 保持脚本和工作目录分离。持久脚本在工作区 .runs 中创建并在 finally 删除。Docker 临时脚本经 stdin 到达独立 TMPDIR。解释器使用 -c 和 runpy.run_path 运行指定文件，模块搜索包含当前目录。脚本内部 chdir 仅影响其进程。涉及不受信任的项目时仍需遵守沙箱策略，当前目录的模块可能遮蔽同名库。

## 2. 环境探测与模型上下文

`agent-loop/src/env.ts` 的前缀快照按工作区、临时模式和联网开关缓存，保留原有 30 分钟有效期。其包列表来自 Python 隔离探测，程序入口来自只读 PATH。前缀无法证明项目依赖已经可用。

`get_environment` 在当前目录分别用 Bash 内建 type -P 检查两套 PATH，不逐个运行调用者传入的程序。模型可按需请求单条版本命令。该命令仍经过命令分级、确认和沙箱，在前台返回后由 `capabilities.ts` 写入进程内观测。后续查询结合命令分级选择对应路径，可见入口且观测未过期才复用。探测结果以工具消息进入模型上下文，缓存本身不进入 SQLite。

## 3. 从启动到结算

`manager.ts` 按 RunScope 对象索引后台任务。每轮最多两个活动终端，另受沙箱总并发上限约束。启动后 `running` 可能覆盖容器准备、PTY 初始化及程序执行三个阶段。容器内 util-linux script 分配 PTY，内层 Bash 检查标准输入的终端属性并输出带终端 ID 的标记。管理器只解析 stdout，处理分段标记并在输出入库前去除它。

输入要求当前用户、会话和轮次匹配，通道可写，已收到 PTY 回执且未结束。审批期间进程可能退出或网络策略可能变化，实际 write 前再次校验。输入就绪只说明传输通道可用。服务端口是否可用、程序是否正在等待输入仍需应用层证据。

`report()` 在进程 Promise 和限时等待之间取最先完成者，finally 清理计时器。等待结束只取快照。子进程退出或执行器报错后，Promise 回调记录终态、注销网络监听、释放活动索引、保存有限日志并销毁输入流。轮次关闭会取消未完成任务，等待收尾后清空索引。网络策略变化也会触发取消。SQLite 日志允许授权回读，无法恢复交互进程。

`packages/verifier/src/verify.ts` 的 `observe()` 跟踪可识别的后台验证命令。读取错误、拒绝输入或 ID 不一致时保留 pending。停止请求可能晚于真实退出，因此 stop 返回完整快照。取消清除待处理项，失败与超时保留反馈，成功需要已完成且退出码为零。反馈有轮数上限，不能保证模型最终一定执行了复测。

## 4. 工具栏与终端的控制边界

打开工具菜单时，`ToolControls` 请求会话的 `agent/controls`。服务端核验登录身份和会话归属，返回尚有效的临时授权和活动终端摘要。撤销操作只删除后续授权。用户停止终端仍走独立的终端接口，与模型调用的停止工具共用 `stopProcess`，审计记录保留发起来源。进程已经退出时保留其原有退出码。

> 2026-12-28 UI 迁移说明：上述会话控制入口已从主输入框底栏（`ToolControls`）整体迁移至右上角工作台总览浮层 `ContextPopover` 的「工具与权限」分组（保留原有 `api.sessionControls` / `api.stopTerminal` 接口与状态同步）。

带搜索词的 `report` 在等待期限内逐次检查输出，前后保留搜索词长度减一的重叠区，避免漏掉跨块文本。例如前一块以 rea 结束、下一块以 dy 开始时仍能找到 ready。命中时进程可能还在运行。工具找回历史日志标识后可以回读已存内容，不能继续向历史进程写入。

## 5. 验收边界

真实 macOS Seatbelt 已覆盖前台 Bash 与 Python。Docker 部分使用替代 spawn 的进程夹具，验证命令构造、输入输出、策略变化、清理请求和验证器。Linux 实机 PTY、容器回收和模型自主调用仍待独立验收。当前没有跨轮次常驻 Shell 或 DSH 外部运行时依赖。

---

## 二、接口、数据字典、函数与测试索引

基于 `main@7b764b5` 和 2026-12-25 本地整合改动。参见[执行链与生命周期](#一执行架构与生命周期)。下文列出本轮涉及的类型、函数和 JSON 字段。内部对象均为结构类型，无继承关系。工具回执由 `ToolResult.content` 序列化，未定义属性不会出现在 JSON 中。

### 1. 执行上下文

`packages/terminal-runtime/src/directory.ts` 从 ToolContext 和执行参数派生一次性对象，无持久化。工作区路径用于目录定位，实际命令和脚本由沙箱执行。调用参数与回执可随消息持久化并进入模型上下文。

| 字段 | TypeScript 类型与默认 | 来源与使用边界 |
| --- | --- | --- |
| cwd 入参 | `string \| undefined`，可选 | 三个工具共用。相对工作区根定位，禁止空白、换行、敏感路径和越界。隔离 Python 禁止覆盖 |
| temporary 入参 | `boolean \| undefined`，可选 | useTemporaryStorage 按当前 RunScope.projectWrite 解析。无轮次默认 false，有轮次默认 true，项目获准后才可指定 false |
| root、cwd、spawnCwd | 各为必填 `string` | 分别为沙箱工作区根、解析目标或根、传给执行器的初始位置。容器初始位置为挂载根，临时模式的实际入口由启动脚本决定 |
| setup | `string`，必填，默认空串 | Docker 定位脚本，包含物理路径校验。失败返回 125 和 AAI_CWD_INVALID。脚本跨进程，不作为工具结果返回 |
| ranIn | `string`，必填 | 供审批、审计及回执使用的入口目录标识。工作区内通常是相对路径，临时轮次为 /tmp/aai-scratch 或指定位置。实际启动失败时只代表拟执行位置 |
| temporary、remember | 各为必填 `boolean` | 前者是生效模式，后者只在持久执行且省略 cwd 时为 true。仅前台 Bash 消费 remember 回写目录 |
| forgetInvalid | `(code: number \| null, output: string) => void`，必填 | 单次调用闭包，仅 Docker 缓存目录校验失败且缓存仍匹配才移除。无重试 |
| dirs | `Map<string, string>`，初始为空 | Node.js 模块私有，键为账号、会话、宿主工作区的 JSON 数组。最多 1024 条非根目录，失效、淘汰或重启后丢弃。缓存不携带授权 |

### 2. 环境和能力回执

`packages/tools/src/get-environment.ts` 接收可选 `tools?: string[]`，默认内置 commands，最多 32 个名称，每个最多 64 字符。名称首位限 ASCII 字母数字，其余可含点、加减号和下划线。探测不接受路径或命令参数。

| 字段或对象 | 类型、默认与生命周期 |
| --- | --- |
| Location | `{ ranIn: string; temporary: boolean }`，两项必填，来自本次目录对象，仅用于构造键 |
| Observation | `{ status: "available" \| "broken" \| "restricted" \| "dependency_missing"; errorKind?: string; at: number }`。status 与 at 必填，at 由 Date.now() 生成，单位毫秒。成功无错误分类 |
| observed | `Map<string, Observation>`，初始为空。由 capabilities.ts 持有，按目录归属键、轮次 ID、联网开关、临时模式、入口位置和程序名分隔。记录在 60 秒后不再复用，最多 512 项，超限移除最早写入项。无后台计时器，不落库 |
| tools 回执 | `Record<string, boolean>`，必填。任一路径发现即 true。旧调用方可继续读取此字段 |
| capabilities 回执 | 每个程序有必填 readonlyPath、commandPath 两个 `boolean`，必填 status 为 Observation 的状态或 `"missing" \| "unknown"`，可选 `errorKind?: string`。按版本命令实际分级选用 PATH，入口不存在返回 missing，缺乏有效记录返回 unknown |
| cwd、ranIn、temporary | 输出依次为物理目录 `string`、入口标识 `string`、实际模式 `boolean`。workspaceWritable 检测工作区根，不能据此判断任意子目录可写 |
| Python 主任务回执 | 继承原 JSON 字段语义，增加 `ranIn: string`、`sandbox: SandboxMode` 和可选 `error_kind?: string`。失败根据 stderr 分类。隔离子任务沿用原协议 |

`available` 仅说明那次版本命令成功。权限、断网或沙箱故障归 restricted，模块缺失归 dependency_missing，其余失败归 broken。缓存和运行时句柄都不跨进程传输。模型只消费返回的字段。

### 3. 后台终端与验证器

`packages/terminal-runtime/src/manager.ts` 创建的 Terminal 归当前轮次。以下引用都留在 Node.js 进程，只有命令、输出字节、输入及终端状态通过相应通道传递。

| 字段 | 类型、默认、生产者与消费者 |
| --- | --- |
| rounds、active | `WeakMap<RunScope, Map<string, Terminal>>` 和 `Map<string, Terminal>`，初始为空。前者供本轮模型访问，后者供鉴权后的 HTTP 读与停。退出移出 active，轮次关闭清空池。每轮最多两个活动终端，池达到八项时优先淘汰已结束项 |
| ptyReady、input | 必填 `boolean` 初始 false 和可选 `Writable`。前者由 stdout 完整回执置位，后者由 onStdin 绑定，收尾销毁。仅内存使用 |
| controller、done、result | 必填 `AbortController`、`Promise<void>` 和可选 `RunResult`。启动时创建，组合调用方取消信号，网络变化、停止或轮次关闭可中止。done 等待沙箱和日志收尾，执行失败仍生成结果。report 等待计时器在 finally 清除 |
| input_ready | 快照必填 `boolean`，初始 false。已有回执、可写输入流、尚无结果且未中止时为 true。审批后再次检查，失效拒绝写入 |
| wait_ms | 可选 `number`。活动终端读取默认 0，输入默认 500，限定 0～10000 整数。按 log_id 读取历史日志不等待进程 |
| stopped、final_status | stop 成功返回 `stopped: true` 与同快照 status 一致的 final_status。终态为 completed、failed、timeout 或 cancelled。exitCode 为 `number \| null`。已自然退出时仍返回原结果 |
| pending | `Map<string, string>`，Verifier 实例私有，初始为空。键为终端 ID，值为可识别的验证命令。读取失败或回执错配不移除。终态结算后移除，取消不记成功 |

### 4. 函数索引

| 源码与函数 | 输入输出、调用关系、副作用 |
| --- | --- |
| terminal-runtime/src/directory.ts · executionKey、executionDirectory、commandDirectory、saveDir | 第一个同步生成归属键。两个异步目录函数接收上下文或根路径、目录、模式，返回上表对象或定位脚本，越界拒绝。saveDir 同步接收 ctx、root、finalDir，返回 shown 和 reset，更新进程缓存 |
| terminal-runtime/src/capabilities.ts · recordVersion、capability | 同步。前者接收 ctx、Location、命令和可选错误，匹配单条版本查询才记录，返回 void。后者接收 ctx、Location、程序名及两路发现标志，返回能力对象 |
| tools/src/run-command.ts、run-python.ts、get-environment.ts · run | 异步接收参数和 ToolContext，调用 runInSandbox 返回工具回执。命令保留审批，Python 清理脚本，探测超时或失败抛错 |
| sandbox/src/sandbox.ts · networkHint，terminal-runtime/src/output.ts · diagnose | 同步。前者接收输出和可选 SandboxInfo，返回建议或 undefined。后者根据命令、退出码、超时、输出与联网条件返回错误类别或 undefined |
| terminal-runtime/src/manager.ts · startTerminal、inputReady、snapshot、validateWait、read、write、stop | 启动接收 ctx、执行配置、审计信息、tty 与等待值，返回 Promise。就绪、快照、等待参数检查为同步操作。后三者按 ctx 和 ID 获取终端并返回 Promise，读取带分页，写入需要审批，停止等待 done |
| tools/src/terminals.ts、verifier/src/verify.ts | 工具入口向管理器传递请求。observe(call, result) 同步更新 pending 和 checks，check() 返回纠偏反馈或 null。只消费模型工具回执，不操作进程 |

表中路径相对 `packages/`。提示由 `agent-loop/src/env.ts` 与 `system-prompt/src/prompt.ts` 提供，前者使用异步探测快照，后者说明模型使用约束。

### 5. 测试索引

- `packages/permissions/test/approvals.test.mjs` 覆盖授权范围、过期、撤销、取消竞态和审计遮盖。`tests/sandbox-network.test.mjs` 联合验证会话归属和控制路由。
- `packages/context-engine/test/context.test.mjs` 在合并工具目录后复核请求预算，单条用户消息也执行最终裁剪。保留头尾及原始记录，不修改系统消息。

- `packages/terminal-runtime/test/terminal.test.mjs` 覆盖 Bash、Python、目录失效、分块回执、程序发现、版本查询、网络与 Seatbelt 诊断、日志和验证器。
- `tests/sandbox-network.test.mjs` 的 Docker 子进程夹具覆盖 stdin 源码、隔离参数、半包标记、未就绪输入、非法等待值、审批、网络取消、迟到停止和日志回读。
- `packages/terminal-runtime/test/docker.integration.mjs` 独立验收真实 Linux PTY、退出后输入关闭及标记过滤。此次未执行。

### 6. 会话工具控制与查询接口（2026-12-25）

| 入口或对象 | 调用关系及生命周期 |
| --- | --- |
| `packages/permissions/src/approvals.ts` | `requestOperationApproval` 异步接收执行器提供的 `tool: string` 和可选 `approvalPolicy?: ToolMeta["approvalPolicy"]`。2026-12-25 起，command 服从命令审批模式，explicit 禁止自动模式和只读自动放行，仍检查临时授权。只有未传策略时才按 file_op、http_request 及对应 child 前缀回退。详见[工具接口](./2026-12-25-tool-runtime-baseline.md)。`grants` 是进程内 Map，组合键取自 userId、sessionId、tool 三个字符串。值保留三者和 `expiresAt: number` 毫秒时间戳。仅临时同意后创建，最长 30 分钟，取消时不写入，撤销、到期或重启失效。子工具名有 `child:` 前缀。 |
| `apps/server/src/routes/api/sessions/[id]/agent/controls/route.ts` | GET 和 DELETE 均异步检查身份和会话，调用同步的 `sessionGrants`、`activeTerminals`。DELETE 必须提供 tool 参数并调用 `revokeGrant`，无授予入口。未登录、会话不存在或不属于本人、缺少撤销参数分别返回 401、404、400。 |
| `packages/ui/src/lib/client.ts` 的 `SessionControls` | `grants: {tool: string, expiresAt: number}[]` 和 `terminals: {id: string, cwd: string, started: number, tty: boolean, stopping: boolean}[]` 必填，可为空。前者列有效授权，后者列活动终端。仅经 HTTP 到本会话菜单，不含命令正文。关闭菜单中止查询，切换会话重建组件。 |
| `packages/terminal-runtime/src/manager.ts` | `stopProcess(term: Terminal, source: string)` 异步等待退出，按用户或工具区分停止来源，不改写已自然退出的结果。`snapshot` 在错误分类后附 `note` 恢复提示，`input_ready` 仍由实际通道决定。 |
| `packages/terminal-runtime/src/output.ts` | `recentLogs(owner)` 同步按账号、会话及有效期读取最多 20 行，返回 log_id、created_at、final_status 和 log_dropped_chars。`list_terminal_logs` 只提供索引，正文由 `readLog` 重新核权。 |
| `packages/tool-runtime/src/types.ts`、`packages/protocol/src/lib/shared.ts` | `ToolContext.disabledTools?: Readonly<Record<string, string>>` 为本轮禁用原因，供加载器过滤。`ToolInfo.deferred?: boolean` 表示按需加载，缺失时沿用普通显示。`suggestedTools` 在进程内临时推荐工具，不能修改禁用表。 |
