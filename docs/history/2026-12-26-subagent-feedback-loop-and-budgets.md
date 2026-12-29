---
title: 交付依赖、同批联调反馈与运行期额度优化（历史档案）
domain: subagent
kind: history
status: superseded
truth_source: false
superseded_by: docs/domains/subagent/SPEC.md
packages: [packages/subagent]
updated: 2026-12-26
---

# 交付依赖、同批联调反馈、403 可操作诊断与运行期额度优化

> 日期：2026-12-26（`703728f` 工作区） · 所属分支：`a-ai-feat-subagent-recovery`
> 本篇完整整合了 2026-12-26 的后端设计决策、编排联调反馈（READY/FIXED/FAIL/PASS/STOP）、运行期无固定输出上限与截断恢复、最小分工输入自动补边、协作字段字典、函数索引、以及 4 场景真实模型探针与回归记录。

## 一、架构决策：分离父轮等待方式与分支反馈

## 2026-12-26 · 分离父轮等待方式与分支反馈（已实施，703728f 工作区）

父轮可以一次性等齐并行任务。编码和测试仍需要在执行过程中交换版本事件。若把联调建成双向完成依赖会产生环，若由父模型逐条转发则每次都可能等待额外推理。采用同批一对一反馈，固定事件走专用内存槽，使用既有信箱表留痕。普通频道仍要求相同权限。优点是减少父轮参与和跨权限正文传播，代价是测试失败时编码端只能据已授权文件与本地验证定位，无法仅凭控制事件读取对方日志。暂不跨进程恢复联调。

---

## 二、编排与联调反馈机制

## 2026-12-26 · 交付依赖与版本反馈

基于 `703728f` 工作区。父轮提交 `dispatch=all` 可同步等待所有结果，分支模型流在并发配额内异步推进。配对任务与一般分支共用同一登记事务，TaskScheduler 为联调双方安装 endpoint，WorkflowEngine 以同一 workflowId 挂接两个运行句柄。all 下内部句柄不进入父轮异步待收列表。async 下也可以用 manage_agents 查询。

测试任务通过 feedbackTo 指向编码任务。两边都必须为独立 implementation、均有确切写目标、无频道和依赖。测试端需要命令或脚本执行能力，禁用 agent_signal 则拒绝配对。TaskBoard.sync 用工作流标识、双方短键及反向关系找到对端。launch 先于 attach，首次等待先让出一次微任务，避免在同批登记尚未结束时找不到对端。等待用 Promise、条件重查、AbortSignal 和超时，退出删除监听与定时器，不建立新的操作系统线程。每次通知都写 subagent_mail，实际领取才写 received_at。普通 send 无法写入内部 control 槽。

只有保存到磁盘的交付和真实执行回执能支撑验收。测试失败后编码分支在原任务修复，测试端能并行准备新断言。下一条命令在领取 FIXED 后才竞争命令槽。测试终态通过且末次命令成功，才给代码分支发 PASS。上限为首版加三版修复。跨重启不恢复内存握手，单边重试被拒绝，需要核对已有文件后成对重派。

联调上限在测试方请求再次修复之前检查。第四版仍失败时保留命令回执并返回 STOP，测试分支结算后唤醒编码方，不触发第五版写入。串行工具批次遇到协议异常后不再执行后续调用。全量同步回执中，全部通过且各分支有事实、没有写入时，tool-adapter 提醒父轮优先复用引文，保留冲突、缺证和独立复核的补读能力。

## 2026-12-26 · 运行期额度与恢复

`703728f` 工作区。默认不指定普通生成、维护复核和历史压缩的固定输出 Token 上限。单步工具参数、工具批次、上下文容量、显式额度、提供方协议和超时仍独立生效。推理与正文不再共用固定字符截断阈值。正文存储、摘要校验与重复输出检测保留。模型以 length 结束时不执行任何不完整调用，未交付且具备可用工具、步数和预算时最多两次恢复；已有只读证据的结构化收尾仍可无工具补证。

联调等待通过 suspend("message") 挂起看门狗并记录等待，finally 唤醒。发布和通过分别记录 changes 版本号。代码再次修改后旧 PASS 失效。测试若尚在等待修复、没有成功执行回执或修改后未验证则不能提交。详见[调度](./2026-12-24-subagent-async-delegation-and-recovery.md)。

## 2026-12-26 · 已接入的最小分工输入

基于 `703728f` 工作区。父模型把口语需求转成任务和材料（示例仅展示业务字段，模型工具另含通用 purpose），编译器只依据结构化字段补全。如下三项可一次提交，前两项并行，第三项等待第二项验收。路径从委派参数取得，工具仍执行权限、审批和写冲突检查。

```json
{"objective":"做待办应用","assignments":[
  {"task":"比较本地存储和状态管理","writePaths":["docs/research.md"]},
  {"task":"实现单文件待办","role":"implementation","writePaths":["output/todo.html"]},
  {"task":"核查键盘交互与无障碍","role":"review","paths":["output/todo.html"]}
]}
```

只在普通 review 的 paths/contextFiles 和同批 writePaths 精确匹配时补边。频道、阶段、备用、事实选择或外部依赖不自动推导。目录、自然语言路径和其他任务类型仍需明确声明。补边后执行入度检查和拓扑排序。持续反馈用测试分支 feedbackTo 指向同批代码 taskKey，不能添加成环的完成依赖。

---

## 三、联调时序图

## 2026-12-26 · 09 补充时序（703728f 工作区）

早期图件保留各自提交基线。当前联调时序如下。实线为调度，虚线为状态反馈。

```mermaid
flowchart LR
  subgraph I["Stage I · 计划"]
    U[口语目标] --> P[父模型] --> C[PlanCompiler]
  end
  subgraph II["Stage II · 同批联调"]
    C --> A[编码分支]
    C --> B[测试分支等待]
    A -. READY 或 FIXED .-> B
    B --> T[运行测试]
    T -. FAIL .-> A
  end
  subgraph III["Stage III · 结算"]
    T --> V[核验测试终态与退出码]
    V -. PASS .-> A
    A --> D[汇总两端验收]
    V --> D
    T -. 修复超限 .-> X[停止联调]
  end
  classDef input fill:#475569,color:#fff
  classDef plan fill:#4F46E5,color:#fff
  classDef check fill:#FDE68A,color:#78350F
  classDef run fill:#0D9488,color:#fff
  classDef result fill:#7C3AED,color:#fff
  classDef stop fill:#E11D48,color:#fff
  class U input
  class P plan
  class C,V check
  class A,B,T run
  class D result
  class X stop
```

---

## 四、协作字段字典、函数增量索引与测试回归

### 协作字段补充（2026-12-26，703728f 工作区）

| 对象与字段 | 类型与缺省 | 来源、所有权与生命周期 |
|---|---|---|
| delegate_tasks.assignments[].feedbackTo | `string`，可选 | 测试分支声明编码分支 taskKey。模型可见，编译器检查同批互异、可写、独立、无频道、非后台后构造双方 TaskAssignment.feedback。原始调用随父消息存储。 |
| TaskBoard 内部 Entry.control | `{ id: string; event: "READY" \| "FAIL" \| "FIXED" }`，可选 | 同批对端写、接收方清除。仅存进程内，不接受模型输入。事件与领取时间保存在 subagent_mail。PASS 由最终测试状态和命令回执判定。 |
| Entry.versions | `number`，可选，初始按 0 处理 | 编码端每次发布增加一，只允许首版与三次修复。随 TaskBoard 释放，不跨进程恢复。 |
| ResearchContext.collaboration.sync | `(action: "ready" \| "failed" \| "next", signal: AbortSignal) => Promise<"READY" \| "FAIL" \| "FIXED" \| "PASS" \| "STOP">`，可选 | 仅由配对 endpoint 注入。child-runner 在等待前挂起、结束后恢复。使用本任务取消信号，不进入模型工具列表。中断、对端失败或版本上限阻止联调成功。 |
| Settings.maxSteps | `number`，默认 128 | 由 normalizeSettings 限定 1 至 512，设置页更改后持久化，聊天入口传给主循环。仅用于父轮基础步数。 |

## 2026-12-26 · 703728f 工作区增量索引

| 源码和接口 | 调用与边界 |
|---|---|
| subagent-orchestration/src/plan-compiler.ts · parseDelegationPlan(raw) | 同步生成缺省字段、精确审阅依赖及 feedback 双向元数据。仅调整局部副本，冲突在登记前抛错。PlanCompiler.compile 同步检查禁用能力。 |
| subagent-orchestration/src/workflow-engine.ts · registerAssignments / startPlan | 事务内验证联调双方同批、同为新建或重放，权限冲突回滚。启动后把联调双方挂入 TaskBoard。 |
| subagent-orchestration/src/task-board.ts · resolveId(id: string): string | 工具适配器管理任务时先认真实 ID，再找唯一的本轮 async 短键。歧义报错，未识别的 ID 仍按原跨轮归属校验。 |
| 同文件 · sync(record, action, signal) | endpoint 绑定记录，异步返回事件，写入信箱并等待条件。对端结算触发通知，超时、取消均清理监听器。all 和 async 都可驱动。 |
| subagent-child/src/child-runner.ts · runSubagentTask / runSteps | 读写回执、命令状态和版本计数推动联调。等待下一版本在命令槽领取之前。对端退出和超限返回 dependency。校验失败不得转 completed。 |
| subagent-contract/src/role-budget.ts · budgetLimits / TokenBudget.reserve | 同步计算角色预留及显式限额，缺省免累计扣减。旧行仍沿已有 limits。 |
| agent-loop/src/guard.ts · CallGuard.disabled(name: string): boolean | 同步读取连续失败计数，run.ts 构造下一步工具表时撤下已熔断的委派工具。 |
| agent-loop/src/steer.ts · Progress.shouldClose | endStep 后同步判断连续无进展是否达到 12 轮，新增成功结果清零。 |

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
