# 终端运行时 · 执行目录、程序探测与后台终端

基准为 `main@7b764b5` 加 2026-12-25 本地整合改动。本文描述当前实现。[接口、字段及测试索引](../reference/terminal-runtime.md)。

![终端执行路径与状态变化](../diagrams/terminal-runtime/01-execution.svg)

[高清 PNG · 3840 × 2160](../diagrams/terminal-runtime/01-execution.png)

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

## 6. 2026-12-28 · Linux Bubblewrap（`bwrap`）与代理透传架构

- `sandboxInfo()` 在 `A_SANDBOX=auto` 下按 `macOS seatbelt → A_SANDBOX_IMAGE docker → Linux bwrap → local` 选择后端；`docker`、`seatbelt`、`bwrap` 均动态读取 `readSandboxNetworkEnabled()`，设置页「沙箱联网」开关对三者统一生效。
- `bwrapExec` 通过 `child_process.spawn` 直接派生 `bwrap`（可选经 `systemd-run --user --scope` 套 `cgroups v2` 及传入 `--seccomp` fd），宿主机 `$HOME` 与 `DATA_DIR` 根本不进入挂载命名空间；开启联网时 `sandboxEnv` 自动透传宿主机已探测代理（`HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`）。
- 实际 Linux 内核上的 `bwrap` 执行尚未在当前 macOS 宿主实测，当前由 `terminal.test.mjs` 验证 `bwrapArgs` 与 `networkHint` 契约。
