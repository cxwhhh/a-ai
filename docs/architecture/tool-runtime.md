# 工具运行时与主轮派发

2026-12-25 · 基于 `main@5fec41a` 的本地实现。配套[类型和函数索引](../reference/tool-runtime.md)及[矢量图](../diagrams/tool-runtime/01-dispatch-pipeline.svg)。

![从声明、派发到结果核验](../diagrams/tool-runtime/01-dispatch-pipeline.png)

## 01　注册与可见性

`packages/tools/src/` 下的 37 个内置工具和 `makeLoadTools` 生成的加载器由 `packages/tool-runtime/src/index.ts` 组装。`prepare` 在服务端同步检查元数据，给模型说明书增加 `purpose` 并包装异步执行函数。`Tool.meta` 是声明工具行为的统一入口。模型只收到 `ToolSpec`，不能通过参数覆盖执行策略。没有迁移的旧工具保留原有默认行为。

`AgentTools.register` 用 Cordis 的 `ctx.effect` 将登记与插件生命周期绑定。每个实例都有独立 Map。复制说明书和兼容键数组，保留路径回调引用。卸载只删除当初登记的条目。加载器在运行时重查当前实例的目录，避免旧加载器继续公布已卸载的工具。这里信任服务端插件代码，声明校验不能隔离恶意插件。

每次请求先用 `loadedNames` 从历史调用恢复直接用过或请求加载过的工具，再用 `explainSuggestedTools` 从最近一次非反馈用户输入和此后的后台命令推荐内置工具。`toolsFor` 过滤禁用项、按登记顺序输出说明书。插件的按需项经历史加载后出现。目录隐藏和执行禁用分别在注册表与 `execTool` 检查。预载只改变可见的说明书，模型仍自行选择。

## 02　执行、写入协调与审批

1. `packages/agent-loop/src/run.ts` 中 `executeTurn` 处理流式响应，`toBatches` 将允许并行的调用分组。普通写工具独占一批，委派工具另有调度规则。异步重叠来自 JavaScript 等待 I/O 时继续处理事件，分批本身不会创建操作系统线程。命令和 Python 的进程及容器边界见[终端运行时](terminal-runtime.md)。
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

## 04　2026-12-28 · 宿主联网与沙箱网络双层解耦

- **宿主联网工具层**（`web_search` / `web_fetch` / `download_file` / `http_request`）在 Node 服务端直接通过 `public-fetch.ts` 发起出站请求，自动复用系统/环境变量 HTTP(S) 代理并兼容 TUN Fake-IP（字面量私有 IP 仍严格拦截），不受沙箱断网策略限制。
- **`web_search` 搜索链**：Agent 工具默认无 Key 时先试 Google（`parseGoogleHtml`），遇超时、网络错误、反爬验证或空结果自动切换百度（`parseBaiduHtml`），不再绕过验证码。
- **工作台网页浏览**（2026-12-28，c805ad3 工作区）改由 [右栏浏览器](browser.md) 调用 POST /api/browser。原 GET /api/web-search 仍提供结构化搜索接口，右栏不再调用它。
- **沙箱执行层**（`run_command` / `run_python`）支持 `docker`、`seatbelt`、`bwrap` 三种隔离后端统一读取设置页「沙箱联网」策略；断网时通过 `sandboxPrompt`、`networkHint` 与 `get_environment.networkNote` 显式提醒模型宿主联网工具仍可用。

## 05　读取、内联与回读（2026-12-28，aeed17d 工作区）

主轮将模型窗口经 ExecCtx 和 ToolContext 传给工具。文件 I/O 仍异步执行，拿到内容后在当前 JavaScript 调用栈同步切页。文件优先按完整行分页，只有第一行本身超限才使用列偏移。文档在解析后分页，历史结果先核验会话再按码点和匹配行分页。候选页包含最终行号、JSON 转义及续读位置，超预算会重新渲染较短前缀。常规整页只尝试一次。具体阈值见[读取工具字典](../reference/tool-runtime.md)。

```mermaid
flowchart LR
  subgraph I["Stage I · 读取"]
    A["主轮或子任务窗口"] --> B["readPageBudget"]
    B --> C["fitReadPage 生成回执"]
  end
  subgraph II["Stage II · 主轮"]
    C --> D{"describeToolResult"}
    D -->|内联| E["正文进入请求"]
    D -->|超限| F["原文与指针元数据同存"]
    F -.按需回读.-> G["read_tool_result"]
    G --> E
  end
  subgraph III["Stage III · 子任务"]
    C --> H["证据与原文"]
    H --> J["boundedContext"]
    J -.节选后回读.-> K["read_evidence"]
  end
  classDef source fill:#475569,color:#fff
  classDef core fill:#4F46E5,color:#fff
  classDef check fill:#D97706,color:#fff
  classDef run fill:#0D9488,color:#fff
  classDef state fill:#7C3AED,color:#fff
  class A source
  class B,J core
  class D check
  class C,G,K run
  class E,F,H state
  style I stroke-dasharray:5 3
  style II stroke-dasharray:5 3
  style III stroke-dasharray:5 3
```

图中主轮判定适用于受卸载管理的工具。历史回读本身走内联白名单。两条路径都保留原有总预算检查。多个大页并行返回或历史接近窗口时，主轮仍可能压缩，子轮仍可能被裁成节选。分页控制的是模型输入，原文件仍整份读入内存，未引入后台线程、跨进程缓存或独立存储。
