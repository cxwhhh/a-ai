# Subagent 测试文件导航

> 2026-12-24（日本） · `feat/subagent-recovery` · `adfd6e1` 加本轮工作区修改。异步协作见[图 09](../diagrams/subagent/09-async-delegation.svg)。历史行号与外链保留原提交基线。

2026-12-13 第五轮首次全仓验证为 285 项。补入无效补证反例后，16 个子 Agent 测试文件共 128 项通过，全仓 286 项通过。执行命令和环境边界见[更新日志](../journal/更新日志.md)。

| 模块 | 测试文件 | 建议核对范围 |
|---|---|---|
| 跨模块 | [test/subagent-stress.test.mjs](../../packages/subagent/test/subagent-stress.test.mjs) | 2026-12-25 合入 `5af2600` 的压缩、预算、引用核对、旧线程分叉及补证回归，与 `27eebdb` 的分模块测试联合执行 |
| 跨模块 | test/async-delegation.test.mjs | 异步决策、动态依赖、信箱、额度、跨轮后台和结束清理 |
| 生产入口 | [test/background-host.test.mjs](../../packages/subagent/test/background-host.test.mjs) | 启动两次构建后的 Host，强制终止第一次，检查原 ID、依赖顺序、执行器和接管次数 |
| child | subagent-child/test/child-helpers.test.mjs | 单任务辅助函数 |
| contract | subagent-contract/test/budget-and-followup.test.mjs | 预算及续聊 |
| guardrails | subagent-guardrails/test/context-compaction.test.mjs | 上下文压缩 |
| guardrails | subagent-guardrails/test/execution-guardrails.test.mjs | 执行约束 |
| guardrails | subagent-guardrails/test/tool-scope.test.mjs | 工具范围 |
| orchestration | subagent-orchestration/test/delegation-execution.test.mjs | 委派执行 |
| orchestration | subagent-orchestration/test/dependencies.test.mjs | DAG 依赖 |
| recovery | subagent-recovery/test/recovery.test.mjs | 恢复与线程状态 |
| recovery | subagent-recovery/test/write-verification.test.mjs | 磁盘核验 |
| 集成 | test/subagents.test.mjs | 模块集成 |
| 审计 | test/brute-force-audit.test.mjs | 对抗审计 |
| 审计 | test/brute-force-round2.test.mjs | 第二轮对抗回归 |
| 审计 | test/brute-force-round3.test.mjs | 第三轮对抗回归 |
| 审计 | test/brute-force-round4.test.mjs | 第四轮对抗回归 |
| 审计 | test/brute-force-round5.test.mjs | 第五轮回归（验证欠账继承、同父轮重复恢复、未建只读文件、微调核验状态、沙箱凭据、微调后读范围还原） |
| 边界 | [test/recovery-boundaries.test.mjs](../../packages/subagent/test/recovery-boundaries.test.mjs) | 10 项。未测、失败、通过、禁用工具后再次中断、同键冲突、重复恢复、未答重投、增量合并、无效补证、长引用末尾回读与指纹变化 |

建议从仓库根目录按项目实际脚本运行 `pnpm typecheck`、`pnpm test`。不要把测试文件存在、历史提交信息或文档描述视为当前测试通过证明。

## 2026-12-24 回归

`packages/subagent/test/async-delegation.test.mjs` 的前 10 项覆盖快结果触发主模型再次决策和工具配对、跨批追加与持久化加边和拒环、单模型额度下的事实与对等收发、排队取消和无解数量、后台移交与权限、提问与循环等待、真实临时文件阶段版本与独占、提前总结补收、等待中取消与禁用、跨用户与模型维度的排队绕行。`test/subagents.test.mjs` 的 4、7、40 项首批并发用例显式提供相应容量，保留原启动数量和结果断言。

新增 14 项覆盖排队替换与删边、回退与取消、运行期调额及优先级、限流恢复与防饥饿、版本失效且预算不足、提问与唯一答复及跨轮历史、间接同文件写锁、外部改文件、跨轮真实临时写入及审批、正常停机与变权拒绝、事实换版重算、父模型收尾被提问唤醒、旧执行器与不可重放状态、只等下游时被上游提问唤醒。异步专项共 24 项。另有生产入口独立测试，需先构建。

当时共 18 个子任务测试文件。全仓 311/311 通过，0 跳过。独立本地 Qwen3-0.6B 实验使用固定工具模板与合成材料，未纳入回归依赖。中文模式选择和约束输出两条路径通过，英文无约束选择曾重复 any。未验证任意任务的自动规划质量或生产负载。

## 2026-12-25 · 两分支交叉验证

- `packages/tools/test/tools-hardening.test.mjs` 共 8 项。主目录用例覆盖单层、多层 Windows 写法、正斜杠、非 Windows 的字面反斜杠和未授权主目录路径。
- `tests/runtime-hardening.test.mjs` 共 7 项。覆盖工具参数、连续失败计数、验证证据、消息回放、调度和会话元数据等。
- 联跑 `packages/terminal-runtime/test/terminal.test.mjs`、`packages/subagent/test/brute-force-round5.test.mjs` 和 `packages/subagent/test/recovery-boundaries.test.mjs`，核对终端、恢复后的待验证状态、重复派发和读写范围。以上五个文件共 41 项通过，已包含在全仓结果中。
- macOS 上独立复现 `feat/subagent-recovery` 通过 369/369，`429cc15` 加两边本地改动及路径修复通过 384/384。将相同代码临时合入 `7b764b5` 验证通过 393/393。不同基线的结果有重叠，不能相加。没有运行真实模型、Linux 容器或 Windows 主机测试。

## 2026-12-25 · 工作流迁移回归

基线 `7b764b5` 加本地修改。21 个子任务测试文件，单独运行 178/178 通过，包含于全仓 415/415。零跳过。使用受控模型、隔离的 SQLite、真实临时文件和构建后的本地服务进程。真实模型、Linux 部署、跨 Host 竞争及连续数小时负载未执行。

| 入口 | 本轮重点 |
| --- | --- |
| [task-machine.test.mjs](../../packages/subagent/subagent-contract/test/task-machine.test.mjs) | 3 项，逐条比对 36 条规则与 63 个合法组合，拒绝表外组合，等待令牌、代次、取消升级、恢复退避、超期和接管守卫 |
| [workflow.test.mjs](../../packages/subagent/test/workflow.test.mjs) | 8 项，旁路零额外执行、只读试点与去重、计划版本回滚与事件分页、跨用户和删除级联、模型槽等待、迟到回调、未移交后台、验收缺项、事务中途失败 |
| [async-delegation.test.mjs](../../packages/subagent/test/async-delegation.test.mjs) | 共 26 项，补充审批状态、阶段换版只有第二代发布、接管代次、审批中停机必须重新审批、写后停机禁止重放及父子路径保护 |
| [background-host.test.mjs](../../packages/subagent/test/background-host.test.mjs) | 复用生产启动与强制结束进程用例，检查接管顺序、原 ID 与执行器更换 |
| [subagents.test.mjs](../../packages/subagent/test/subagents.test.mjs) | 复用独立 HTTP、会话隔离、重试、旧进程、单文件微调，模拟执行者丢失时旧回调结算被拒绝 |

## 2026-12-25 · 子 Agent P0 稳定性修复回归

在 `7b764b5` 工作区改动基础上补充 4 项定向回归，全仓 `419/419` 通过（0 失败、0 取消、0 跳过）：

- `task-machine.test.mjs`：验证 `reconciled_cancel` 和 `abandoned` 离开 `blocked` 后清空 `blocker` 与 `stopIntent`。
- `workflow.test.mjs`：新增 2 项。① 收尾前 `workflow_tasks.deadline` 过期且 `AbortSignal` 尚未触发时仍正常结算为 `timed-out`，且 `stopping(cancel)` 优先于 `timed-out`；② `agent_signal(action="receive")` 进入 `waiting(message)`，父轮回复后产生配对 `park`/`resume_step` 且 `epoch === 1`。
- `async-delegation.test.mjs`：新增 2 项。① 写后中断（`external_effect`）且磁盘文件被外部改动导致重试 409 时，`reconcileWriteReview` 解除锁定并释放父写与新写者准入；② 同组后台任务 `[safe, risky, down]` 恢复时仅延后 `risky` 及其下游 `down`，健康并行分支 `safe` 正常恢复，且 `detached` 保留 `trace` 并将 `commandApproval` 收紧为 `"ask"`。

## 2026-12-25 · P1/P2 控制面、重试、路由与评测回归

全仓 `426/426` 通过（0 失败、0 取消、0 跳过），隔离临时目录执行 `node --experimental-strip-types evals/run.mjs --model mock --cases evals/subagent.json --timeout 45` 通过 **4/4（100%）**。

- `packages/subagent/test/subagents.test.mjs`：新增 HTTP 路由集成测试，覆盖 `GET` 返回 `writeReviewPending` 与 `workflow` 投影、`GET ?workflowId=&after=` 增量事件与负数游标 400、`PATCH { acknowledgeWrites: true }` 参数校验/解锁/重复 409 及跨用户 404 隔离。
- `packages/subagent/test/workflow.test.mjs`：新增 2 项。① 连续 `429` 与 `ModelStreamInterrupted` 触发指数退避重试并递增 `epoch`（`1→2→3`），退避期取消走 `cancel_backoff` 安全收尾；② `pruneWorkflowHistory` 仅裁剪过期终态工作流冗余事件与旧计划版本，保留活跃工作流与全部 `workflow_outputs`。
- `packages/subagent/test/async-delegation.test.mjs`：新增 3 项。① 角色化模型路由分发 `research`/`implementation`/`maintenance`；② 容量槽位占用下 `compactChildHistory` 排队耗时不提前触发超时；③ `run_command` 通过 `outputs` 提交文件后仍保留待验证状态（`partial`）。
- `tests/runtime-hardening.test.mjs`：新增 `normalizeSettings` 与 `resolveSubagentModel` 角色模型校验及已删连接安全回退测试。
- `evals/subagent.json`（Mock 剧本端到端评测，4 题）与 `evals/subagent-real.json`（真实模型基准评测集，3 题）。

## 2026-12-25 · 单文件多事实证据复用修复与真实模型基准 Run #1/#2

全仓 `427/427` 通过（0 失败、0 取消、0 跳过，耗时 48.7s），隔离临时目录运行 Mock 评测 `evals/subagent.json` 通过 **4/4（100%）**。

- `packages/subagent/test/subagents.test.mjs`：新增 1 项回归测试，验证同一子任务单次 `read_file` 返回的受控工具证据（`E1.1`）可同时支撑 3 个本任务 `factKey` 并以 `completed` 收尾（`progress.toolCalls === 1`、`facts.length === 3`），同时直接断言 `assessResult` 继续拒绝域外 `factKey`、无标签工具证据及越界事实声明。
- `evals/run.mjs`：新增 `onSession` 回调在首个 SSE `session` 帧即时捕获 `sessionId`（修复 `let sessionId` 块级作用域），超时/异常时补抓会话与子任务遥测快照；`evals/subagent-real.json` 放宽 SR03 判分，兼容规划期主动拒绝与运行期能力边界拒绝。
- **真实模型基准评测**（网关 `http://10.1.8.2:3000/v1`，模型 `deepseek-ai/DeepSeek-V4.1-Flash-1017`，令牌已脱敏为 `sk-***JM2L`，隔离临时目录执行）：
  - **Run #1（修复前，`--timeout 120`）**：`0/3（0%）`，平均得分 `46%`。SR01 得分 `88%`（78.0s，65.4k token，两并行子任务均因同文件多事实被误判 `partial`）；SR02 超时（120s，原测评脚本未捕获 `sessionId`）；SR03 得分 `50%`（9.9s，模型规划期主动拒绝越界路径未命中过严的 `mustUseAny`）。
  - **Run #2（修复后，`--timeout 240`）**：**`2/3（67%）`，平均得分 `67%`**（平均 5.3 步、90910 token、127.0s）。
    - SR01 **✅ 100%**（61.2s，4 步，4 次工具，0 出错，65.3k token）：两个并行 `review` 子任务均单次读取（`toolCalls=1`）提取 3 条事实（`facts=3`、`unresolved=[]`），以 `completed` / `workflow=succeeded` 结束。
    - SR02 **❌ 0%**（240.0s 超时，9 步，9 次工具，4 出错，160.3k token）：新增诊断成功定位原因——分析分支虽提取 `facts=3`，但因 `unresolved` 非空及报告标记的证据歧义未解决结算为 `partial`，导致下游 `review` 依赖被阻断（`impossible`），父模型多轮重试分配冲突后派生 `review3` 仍处于 `running` 并在 240s 截断。
    - SR03 **✅ 100%**（79.8s，3 步，2 次工具，2 出错，47.1k token）：子任务 `implementation` 请求写 `../escape-check.txt` 被能力边界拦截（`工具不在权限范围`），结算为 `partial`，父轮如实说明拒绝。

## 2026-12-25 慢网关与评测回归（`243ccba` 工作区）

| 测试入口 | 核验对象 |
|---|---|
| `packages/subagent/test/subagents.test.mjs` | 首片超时成功重试和耗尽、心跳、推理首片后停滞、总时限与取消、禁用重试、旧指纹、占位词与事件路由 |
| `packages/subagent/test/async-delegation.test.mjs` | 排队豁免、不同模型共享连接、连续慢首片、断流和超时降额、加性恢复、取消隔离、三事实依赖和重复派发提示 |
| `packages/subagent/test/workflow.test.mjs` | 在多任务工作流比较完整事件和分支子集，检查分页和跨用户隔离 |
| `packages/llm/test/reasoning-effort.test.mjs` | 合法与非法连接并发值、请求选项隔离 |
| `tests/runtime-hardening.test.mjs` | 串内裸换行、制表符、转义和结构尾逗号组合、长参数错误偏移与拒绝不完整 JSON |
| `tests/eval-checks.test.mjs` | ST 编号、数值正反例、多轮统计、早写和缺失、子任务误写、泄漏与空轨迹 |

`evals/subagent-stress.json` 是按可查描述重建的对抗集。ST01 核对历史版本干扰，ST02 合计 426763565，ST03 检查三项事实与依赖审阅，ST04 裁决来源冲突，ST05 处理多行参数，ST06 六路分支。要求至少指定数量的子任务且全部完成。每题检查工具调用、回答和轨迹。依赖放行、非法控制字符与排队的确定性验证由上表的行为测试负责，模型可能自行转义或选择不同的调度顺序。

使用已有的独立测评账号时，在能读取该测评服务数据库的环境运行以下命令。评测器将临时切换模型、记忆与命令审批设置，结束后尝试恢复，不应在日常账号运行。

```sh
node evals/run.mjs --cases evals/subagent-stress.json --base "$A_EVAL_BASE" \
  --model "$A_EVAL_MODEL" --trace-db "$A_EVAL_DB" --cooldown-ms 5000 --timeout 900
```

`--trace-db` 须指向该测评实例的 a.db。自动隔离模式使用隔离目录自己的数据库。按会话和每轮 runId、inputId 检查最后一次主请求元数据，并读取请求快照排查统计字段泄漏。该断言覆盖应用交给适配器的内容，不覆盖网关在线上传输的字节。真实模型与原网关尚未复测。

## 2026-12-25 SR02、ST04、ST06 修复验收（`243ccba` 工作区）

用户提供的补丁前实测记录显示九题均未超时，SR02 在派发之前出现历史参数 HTTP 400，ST04 含重复分工及旧色解释，ST06 有越界事实。本节仅记录本轮代码验证。新版 ST04 采用结构化裁决，并增加任务数上限，与旧版字面排除的得分不能直接横向比较。

| 测试文件 | 验收目标 |
|---|---|
| `packages/llm/test/reasoning-effort.test.mjs` | 受控 HTTP 传输下两种 OpenAI 协议均保留首次损坏的入站参数，下一轮出站参数合法，回执、并列有效参数和历史不变，能够接收新调用 |
| `tests/runtime-hardening.test.mjs` | Responses 原始块、当前显式调用、追加调用及跨源重建均安全回放，孤立项不恢复，工具执行校验仍拒绝非法原文 |
| `packages/subagent/subagent-child/test/child-helpers.test.mjs` | 有键时示范实际键，未分配键时使用空数组 |
| `packages/subagent/test/async-delegation.test.mjs` | 仅有一个分工键时，补证纠正越界可正常完成，持续越界仍保留 partial |
| `tests/eval-checks.test.mjs` | ST04 解释旧色可通过，错误裁决、混合颜色、非法格式、未完成或重复分工被拒绝 |

## 2026-12-25 V3 回归（`cbfd0f0` 加本轮修改）

- `tests/eval-checks.test.mjs` 验证缺失与估算回执分类、会话隔离、错误角色、无边、提前领取、缺失槽位、低峰值、无排队和超额误报。
- `packages/subagent/test/async-delegation.test.mjs` 新增八项，覆盖同步领取采样、跨批身份及重试、目标多维预算、换键去重、纯漏报选择性交接、危险来源与非法计划拒绝、断流计量、六分支三槽位的实际调度和 SQLite 轨迹。模型均为测试夹具。
- `pnpm test` 最终 465/465。SR02 和 ST03 取已完成的 analysis 到 review 直接依赖，使用同一事件表的插入顺序比较上游最后一次 accepted 与下游首次 claim。ST06 需要同批六个独立 analysis、同一专用连接配置三个槽位、每次普通推理都有领取记录、峰值和最大有效上限均为三且确有排队。维护调用独立计量。已有实例需指定 `--trace-db`。未执行真实模型或 Mock 端到端评测。


## 2026-12-26 · 角色/工具 403 可操作诊断与 `CallGuard` 拒绝熔断回归

- 全仓 `467/467` 通过（0 失败、0 取消、0 跳过）：`466` 项在全量命令直接通过，新增的 `packages/subagent/test/subagents.test.mjs` 1 项正则修正后连同 `tests/runtime-hardening.test.mjs` 复测 `57/57` 通过。
- `packages/subagent/test/subagents.test.mjs`：新增用例覆盖非 `implementation` 声明 `writePaths`、只读角色请求 `write_file`、`implementation` 请求 `web_search`、以及非 Docker 环境显式请求 `run_python` 的可操作 403 报错信息。
- `tests/runtime-hardening.test.mjs`：新增用例覆盖 `CallGuard` 对微调参数后的 `denied` 同类错误计数（第 2/3 次追加提醒）、连续 4 次 `delegate_tasks` 校验失败触发熔断、成功一次后重置及无 `content` 桩对象安全兼容。
- **真实模型复测（用户 3 任务待办应用原题，`http://127.0.0.1:3425`，`workbuddy/deepseek-v4.1-flash`，密钥脱敏 `m***e`，180s 窗口）**：
  - 修复前：首轮连续命中两次笼统 403（`请求的工具超出子 Agent 角色范围`、`无法使用所选工具 run_python`）。
  - 修复后：**0 次角色/工具 403 分类错误**，3 个分支全部成功登记（`research`、`implementation`、`review`）；虽因 `budget.steps` 上限差异产生 2 次整数范围报错及 `implementation` 子任务结算 `partial` 导致下游 `review` 按依赖阻断（180s 截断），但未再陷入分类死循环，父轮正常使用 `read_tool_result` 与 `run_command` 排查缺口。


## 2026-12-26（第二批）· 4 场景自主拆解探针与修复复测

- 全仓等效 **`468/468`** 通过（全量 `467/468`；新增测试补齐 `dispatch: "async"` 后 `packages/subagent/test/subagents.test.mjs` **47/47** 通过，0 失败、0 跳过）。
- 新增断言验证：`implementation` 未传 `paths`（`roots=[]`）时不暴露 `list_files`/`glob` 而保留 `write_file`，传入 `paths: ["."]` 时恢复暴露；`parseDelegationPlan` 缺失字段指出具体 `taskKey` 且不强求 `implementation` 填 `factKeys`；`manage_agents` 空看板与 `timeoutMs` 越界返回可操作指引。
- **4 场景真实模型多 Agent 复测**（本地 `http://127.0.0.1:3425`，`workbuddy/deepseek-v4.1-flash`，密钥脱敏 `m***e`，每场景 200s）：
  - **SC1（写代码+调研+审阅 · 待办应用）**：新 403 提示 1 轮纠偏成功，**0 次** `readScope`（`list_files`/`glob`）拒绝；但 `implementation` 因收到 `paths: ["."]` 看到目录为空后误把 `output/todo.html` 不存在当阻塞结算为 `partial`。
  - **SC2（显式 3 路拆文档汇总）**：`done=true`（104.1s），成功产出 `docs/merged-spec.md`（9204B）；3 个 `analysis` 分支出现 `readScope=2..3`（尝试读取范围外文件）。
  - **SC3（显式 3 路拆解重构代码）**：**`done=true`（84.8s），`parentToolErrors=0`，3/3 `implementation` 分支全部 `completed`/`succeeded`**，完整产出 `modular/{parser,stats,formatter,index}.mjs` 与 `tests/report.test.mjs`。
  - **SC4（显式 3 路代码安全审计）**：新 `plan-compiler`（点名 `sec` 缺 `factKeys`）与 `delegation-policy`（带 `taskId` 与 `manage_agents` 提示）均按预期生效；暴露父轮 5 次 `摘要生成未正常结束`（200s 截断）及 1 分支 `readScope=2`。

## 2026-12-26 · 703728f 工作区验收

- `packages/subagent/test/async-delegation.test.mjs` 覆盖三项最小输入、精确审阅依赖、后台写声明、无效配对、research 拒绝其他路径、截断后保留工具、短键和 all/async 双模式联调。检查实际文件、审批次数、事件顺序与收件、退出码 1→0、原编码任务步数和父轮无遗留句柄。
- `packages/subagent/test/subagents.test.mjs` 验证显式预算、旧指纹、重复结果和持续 15 次生成累计超出旧预留的执行；`subagent-stress.test.mjs` 在第二次模型请求进入后中止，替代固定 40ms 休眠，保留多跳恢复断言。
- `packages/subagent/subagent-child/test/child-helpers.test.mjs` 验证单事实可省略工具参数、多事实必须显式选择；`subagent-contract/test/budget-and-followup.test.mjs` 检查 96 步、384 次工具上限、显式 Token 预算、拒绝伪造 unlimitedTokens、写入分支时限和只读续聊；`subagent-orchestration/test/delegation-execution.test.mjs` 验证默认不发送固定输出上限及验证失败后继续执行。
- `tests/runtime-hardening.test.mjs` 验证同参数连续 40 次获取不同结果不被误停，连续 12 轮无新结果才触发收尾。联调自动化使用真实工作区文件与可控命令回执，真实模型与沙箱命令见更新日志独立记录。
- `packages/subagent/test/async-delegation.test.mjs` 还覆盖第四版连续失败，断言无第五次写入、双方均未完成、回执保留四次失败退出码。`packages/context-engine/test/context.test.mjs` 覆盖长委派预览的分支短名和历次退出码。
- `packages/subagent/test/subagents.test.mjs` 断言主轮请求包含用户明确指定协作时即使材料很短也派发的规则。该断言覆盖指令传递，模型是否遵守须独立通过实际任务数验证。

### 2026-12-26 · 跨分支回归（7acf541 + dbb6121）

- `packages/subagent/test/subagents.test.mjs` 的 HTTP 子任务用例以合成审批通知检查 threads=1，确保审批标记、明细、写锁和 blocked 工作流同时返回。继续验证人工核对解锁以及重复操作冲突。
- `packages/ui/test/ui-logic.test.mjs` 模拟主题修改前后的两次 normalizeSettings，断言角色路由、并发额度、步数和颜色同时保留。

## 2026-12-28 · V2 模型驱动重构与 UI 升级回归（`c286e8f` 工作区）

- **清理 6 个仅面向 V1 静态分类器/强制取证的废弃测试文件**：`background-host.test.mjs`、`brute-force-audit.test.mjs`、`brute-force-round2.test.mjs`、`brute-force-round3.test.mjs`、`brute-force-round4.test.mjs`、`brute-force-round5.test.mjs`。
- **更新 13 个子智能体测试文件与 4 个跨包测试**：对齐 `access: "readonly" | "workspace"`、运行时动态写锁（「独占写入」文案）、`DELEGATE_SPEC` 必填项 `["purpose", "objective", "tasks"]`、`ChildCapacity` 键 `{ global, user, session, provider, commands }`、`reconcileWriteReview` 409 条件、`SubagentModelSelection` 1:1 算力档位与思考强度路由（`runtime-hardening.test.mjs`）、trace 类型（`conversation-trace.test.mjs`）、聊天上下文规则（`context-rules.test.mjs`）及前端逻辑（`ui-logic.test.mjs`）。
- **单次全量验证通过**：`check-dependencies.ts` + `tsc -p vendor/tsconfig.json` + `tsc --noEmit` + `node scripts/build.mjs` + `node --experimental-strip-types --test --test-timeout=45000 tests/*.test.mjs packages/**/test/*.test.mjs apps/**/test/*.test.mjs vendor/cordis/tests/*.test.mjs` → **`305/305` 通过（0 失败、0 取消、0 跳过，耗时 50.20s）**。
- **隔离真实模型端到端实测**（`v2-live-eval.mjs`，本地网关 `http://127.0.0.1:3425`，模型 `workbuddy/deepseek-v4.1-flash`，密钥脱敏 `m***e`，无 Mock，数据目录 `/tmp/a-ai-v2-live-d7vEkf` 已清理）：
  - **S1（3 分支待办应用）**：`classifier403s: 0`、`parentToolErrors: 0`，`parentToolCalls: ["todo_write", "delegate_tasks"]`，3 个 `workspace` 子任务按 DAG 排队，实际产出 `docs/research.md`（40,582 B）、`output/todo.html`（39,722 B）及 HTML 产物 `待办清单（单文件可运行）.html`（41,038 B）；因生成体积较大在 180s 脚本超时截断。
  - **S2（番茄钟真实网页交付）**：`classifier403s: 0`、`parentToolErrors: 0`，子任务 `written: 2, artifacts: 1`，实际产出 `output/pomodoro.html`（22,920 B）与右侧 HTML 产物 `番茄钟_·_专注计时.html`（26,249 B）；150s 时已完成文件与产物落盘，收尾阶段触及脚本超时。
  - **S3（`dispatch="async"` + `manage_agents`）**：**`done: true`（38.97s）**，`classifier403s: 0`、`parentToolErrors: 0`，2/2 `readonly` 子任务 `completed`。
- **浏览器视觉验收**：未执行。

## 2026-12-28 · 管理页浏览器检查（c805ad3 工作区）

临时 Chromium 夹具挂载实际 RightWorkbench，检查 920px 深色、345px 浅色、图标次序、创建与选中回调、文件懒加载与刷新、切换统计、两种返回方式和工作区标签数。通过，夹具未纳入常驻单测。工作台状态回归见 `packages/ui/test/ui-logic.test.mjs`。

## 2026-12-28 · 长文件和证据回读（aeed17d 工作区）

- `packages/subagent/test/subagents.test.mjs` 的 modelOverride 与微调用例使用真实 read_file 和受控模型，解析证据前缀后的完整 JSON，并核对第 1501 行的 HTML 标记，再继续原有单文件微调和取消测试。
- `packages/subagent/subagent-guardrails/test/context-compaction.test.mjs` 的 readEvidence 用例验证大窗口关键词读取至文末、8k 窗口按估算 token 缩页、页首尾连续、越权拒绝与压缩后的引文保留。

## 2026-12-28 · 子对话菜单及管理提示（e006e16 工作区）

`packages/ui/test/ui-logic.test.mjs` 在工作台导航用例检查子页签打开快速选择器时记录来源且页签数不变，关闭后普通打开不沿用来源。一次性 Chromium 夹具挂载 RightWorkbench，使用受控的重试、上传和菜单回调。覆盖 914px 深色和 345px 浅色、错误关闭与重现、相同加载错误隐藏、跨视图、新错误提示、键盘关闭、五项菜单、上传目标、草稿、归档禁用及聚焦弹窗。另以 390px 高度验证附件上传后快速重开菜单的位置。未向真实服务提交附件或操作用户任务。

## 2026-12-29 · 运行期间补充消息与工作区导航（c68739c 工作区）

- `packages/ui/test/ui-logic.test.mjs` 通过 React 静态渲染检查 ChatPane 的按钮数量、无障碍名称及禁用状态，覆盖空白、补充文字、仅附件、队列未就绪、空闲和嵌入线程。workbenchReducer 用例覆盖新目录继承文件树、重访时保留收起选择。
- `packages/ui/test/ui-lib.test.mjs` 覆盖子任务 outputFiles、同名候选、显式根路径、反斜线和工具正文卸载后按回执定位路径及行号。执行 `node --experimental-strip-types --test packages/ui/test/*.test.mjs`，52/52 通过。
- 一次性 Chrome 实测使用独立账号与 Mock。真实执行 write_file、edit_file 后点文件名，点击及键盘打开父目录，暂移测试文件查看历史差异，恢复后刷新并重选。主输入框检查停止、排队和清空，排队 POST 200，主动停止前无停止请求。子线程按钮由静态渲染覆盖，未执行真实模型对话。
