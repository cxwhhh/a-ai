# Subagent 测试文件导航

> 2026-12-24（日本） · `feat/subagent-recovery` · `adfd6e1` 加本轮工作区修改。异步协作见[图 09](../diagrams/subagent/09-async-delegation.svg)。历史行号与外链保留原提交基线。

2026-12-13 第五轮首次全仓验证为 285 项。补入无效补证反例后，16 个子 Agent 测试文件共 128 项通过，全仓 286 项通过。执行命令和环境边界见[更新日志](../更新日志.md)。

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

当前共 18 个子任务测试文件。全仓 311/311 通过，0 跳过。独立本地 Qwen3-0.6B 实验使用固定工具模板与合成材料，未纳入回归依赖。中文模式选择和约束输出两条路径通过，英文无约束选择曾重复 any。未验证任意任务的自动规划质量或生产负载。

## 2026-12-25 · 两分支交叉验证

- `packages/tools/test/tools-hardening.test.mjs` 共 8 项。主目录用例覆盖单层、多层 Windows 写法、正斜杠、非 Windows 的字面反斜杠和未授权主目录路径。
- `tests/runtime-hardening.test.mjs` 共 7 项。覆盖工具参数、连续失败计数、验证证据、消息回放、调度和会话元数据等。
- 联跑 `packages/terminal-runtime/test/terminal.test.mjs`、`packages/subagent/test/brute-force-round5.test.mjs` 和 `packages/subagent/test/recovery-boundaries.test.mjs`，核对终端、恢复后的待验证状态、重复派发和读写范围。以上五个文件共 41 项通过，已包含在全仓结果中。
- macOS 上独立复现 `feat/subagent-recovery` 通过 369/369，`429cc15` 加两边本地改动及路径修复通过 384/384。将相同代码临时合入 `7b764b5` 验证通过 393/393。不同基线的结果有重叠，不能相加。没有运行真实模型、Linux 容器或 Windows 主机测试。
