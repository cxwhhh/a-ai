# 终端运行时 · 数据字典、函数与测试索引

基于 `main@7b764b5` 和 2026-12-25 本地整合改动。参见[执行链与生命周期](../architecture/terminal-runtime.md)。下文列出本轮涉及的类型、函数和 JSON 字段。内部对象均为结构类型，无继承关系。工具回执由 `ToolResult.content` 序列化，未定义属性不会出现在 JSON 中。

## 1. 执行上下文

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

## 2. 环境和能力回执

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

## 3. 后台终端与验证器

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

## 4. 函数索引

| 源码与函数 | 输入输出、调用关系、副作用 |
| --- | --- |
| terminal-runtime/src/directory.ts · executionKey、executionDirectory、commandDirectory、saveDir | 第一个同步生成归属键。两个异步目录函数接收上下文或根路径、目录、模式，返回上表对象或定位脚本，越界拒绝。saveDir 同步接收 ctx、root、finalDir，返回 shown 和 reset，更新进程缓存 |
| terminal-runtime/src/capabilities.ts · recordVersion、capability | 同步。前者接收 ctx、Location、命令和可选错误，匹配单条版本查询才记录，返回 void。后者接收 ctx、Location、程序名及两路发现标志，返回能力对象 |
| tools/src/run-command.ts、run-python.ts、get-environment.ts · run | 异步接收参数和 ToolContext，调用 runInSandbox 返回工具回执。命令保留审批，Python 清理脚本，探测超时或失败抛错 |
| sandbox/src/sandbox.ts · networkHint，terminal-runtime/src/output.ts · diagnose | 同步。前者接收输出和可选 SandboxInfo，返回建议或 undefined。后者根据命令、退出码、超时、输出与联网条件返回错误类别或 undefined |
| terminal-runtime/src/manager.ts · startTerminal、inputReady、snapshot、validateWait、read、write、stop | 启动接收 ctx、执行配置、审计信息、tty 与等待值，返回 Promise。就绪、快照、等待参数检查为同步操作。后三者按 ctx 和 ID 获取终端并返回 Promise，读取带分页，写入需要审批，停止等待 done |
| tools/src/terminals.ts、verifier/src/verify.ts | 工具入口向管理器传递请求。observe(call, result) 同步更新 pending 和 checks，check() 返回纠偏反馈或 null。只消费模型工具回执，不操作进程 |

表中路径相对 `packages/`。提示由 `agent-loop/src/env.ts` 与 `system-prompt/src/prompt.ts` 提供，前者使用异步探测快照，后者说明模型使用约束。

## 5. 测试索引

- `packages/permissions/test/approvals.test.mjs` 覆盖授权范围、过期、撤销、取消竞态和审计遮盖。`tests/sandbox-network.test.mjs` 联合验证会话归属和控制路由。
- `packages/context-engine/test/context.test.mjs` 在合并工具目录后复核请求预算，单条用户消息也执行最终裁剪。保留头尾及原始记录，不修改系统消息。

- `packages/terminal-runtime/test/terminal.test.mjs` 覆盖 Bash、Python、目录失效、分块回执、程序发现、版本查询、网络与 Seatbelt 诊断、日志和验证器。
- `tests/sandbox-network.test.mjs` 的 Docker 子进程夹具覆盖 stdin 源码、隔离参数、半包标记、未就绪输入、非法等待值、审批、网络取消、迟到停止和日志回读。
- `packages/terminal-runtime/test/docker.integration.mjs` 独立验收真实 Linux PTY、退出后输入关闭及标记过滤。此次未执行。

## 6. 会话工具控制与查询接口（2026-12-25）

| 入口或对象 | 调用关系及生命周期 |
| --- | --- |
| `packages/permissions/src/approvals.ts` | `requestOperationApproval` 异步接收执行器提供的 `tool: string` 和可选 `approvalPolicy?: ToolMeta["approvalPolicy"]`。2026-12-25 起，command 服从命令审批模式，explicit 禁止自动模式和只读自动放行，仍检查临时授权。只有未传策略时才按 file_op、http_request 及对应 child 前缀回退。详见[工具接口](tool-runtime.md)。`grants` 是进程内 Map，组合键取自 userId、sessionId、tool 三个字符串。值保留三者和 `expiresAt: number` 毫秒时间戳。仅临时同意后创建，最长 30 分钟，取消时不写入，撤销、到期或重启失效。子工具名有 `child:` 前缀。 |
| `apps/server/src/routes/api/sessions/[id]/agent/controls/route.ts` | GET 和 DELETE 均异步检查身份和会话，调用同步的 `sessionGrants`、`activeTerminals`。DELETE 必须提供 tool 参数并调用 `revokeGrant`，无授予入口。未登录、会话不存在或不属于本人、缺少撤销参数分别返回 401、404、400。 |
| `packages/ui/src/lib/client.ts` 的 `SessionControls` | `grants: {tool: string, expiresAt: number}[]` 和 `terminals: {id: string, cwd: string, started: number, tty: boolean, stopping: boolean}[]` 必填，可为空。前者列有效授权，后者列活动终端。仅经 HTTP 到本会话菜单，不含命令正文。关闭菜单中止查询，切换会话重建组件。 |
| `packages/terminal-runtime/src/manager.ts` | `stopProcess(term: Terminal, source: string)` 异步等待退出，按用户或工具区分停止来源，不改写已自然退出的结果。`snapshot` 在错误分类后附 `note` 恢复提示，`input_ready` 仍由实际通道决定。 |
| `packages/terminal-runtime/src/output.ts` | `recentLogs(owner)` 同步按账号、会话及有效期读取最多 20 行，返回 log_id、created_at、final_status 和 log_dropped_chars。`list_terminal_logs` 只提供索引，正文由 `readLog` 重新核权。 |
| `packages/tool-runtime/src/types.ts`、`packages/protocol/src/lib/shared.ts` | `ToolContext.disabledTools?: Readonly<Record<string, string>>` 为本轮禁用原因，供加载器过滤。`ToolInfo.deferred?: boolean` 表示按需加载，缺失时沿用普通显示。`suggestedTools` 在进程内临时推荐工具，不能修改禁用表。 |

## 7. 2026-12-28 · Linux `bwrap` 沙箱、统一联网开关与环境回执增补

- `SandboxMode` 扩展为 `"docker" | "seatbelt" | "bwrap" | "local"`；`bwrapBin()` 探测 `A_BWRAP`、`/usr/bin/bwrap`、`/bin/bwrap` 与 `PATH`。
- `bwrapArgs(workspace, info, opts)` 构造 `--unshare-user-try`、`--unshare-pid`、`--unshare-ipc`、`--unshare-uts`、`--new-session`、`--die-with-parent`、断网 `--unshare-net`、只读系统路径、工作区 `--bind`、授权目录 `:ro/:rw` 挂载及敏感子目录 `--tmpfs` 遮罩；支持 `A_SANDBOX_SECCOMP_BPF`（`--seccomp <fd>`）与 `A_SANDBOX_CGROUP=1`（`systemd-run --user --scope`）。
- `readSandboxNetworkEnabled()` 仅在数据库已打开或磁盘存在 `a.db` 时读库，否则回退环境变量 `A_SANDBOX_NETWORK`；`PUT /api/sandbox` 与 `SandboxPane` 联网开关扩展支持全部隔离模式（`docker` / `seatbelt` / `bwrap`）。
- `get_environment` 回执新增 `sandboxNetwork`、`webToolsAvailable: true` 与 `networkNote`，明确区分沙箱命令断网与宿主联网工具可用。
- `public-fetch.ts` 新增 `isFakeIpAddress`、`resolveProxyUrl`、`resolveHostProxyEnv`、`resetProxyCache`；非私有域名经 DNS 解析命中 `198.18.0.0/15` 时直连放行，字面量直连仍被拦截。
- 新增单测位于 `packages/terminal-runtime/test/terminal.test.mjs` 与 `packages/tools/test/tools-hardening.test.mjs`。
