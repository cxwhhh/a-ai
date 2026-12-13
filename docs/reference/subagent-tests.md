# Subagent 测试文件导航

> 当前版本为 `feat/subagent-recovery` 的 `2d0e5a0` 加 2026-12-13 工作区修改。历史行号和 GitHub 链接对应 `f1b2dd3`，新增行为见[恢复与交付验收图](../diagrams/subagent/08-recovery-checks.svg)。

2026-12-13 第五轮首次全仓验证为 285 项。补入无效补证反例后，16 个子 Agent 测试文件共 128 项通过，全仓 286 项通过。执行命令和环境边界见[更新日志](../更新日志.md)。

| 模块 | 测试文件 | 建议核对范围 |
|---|---|---|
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
