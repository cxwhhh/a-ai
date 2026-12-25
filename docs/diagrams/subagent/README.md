# Subagent 高清架构图册

> 源码基线：`feat/subagent-recovery` · `f1b2dd3851311171dab35f1ef6bb667ade3ba3c4` · 2026-12-02（JST）。静态源码阅读，未执行项目测试。

SVG 可无损放大；PNG 为 3600 像素宽。图内字段与调用来自本版本源码，箭头为标注的主要流程，非完整 AST 或运行 trace。

| 编号 | SVG | PNG | 分辨率 |
|---|---|---|---|
| 00-overview | [SVG](00-overview.svg) | [PNG](00-overview.png) | 3600 × 4324 |
| 01-entry | [SVG](01-entry.svg) | [PNG](01-entry.png) | 3600 × 3650 |
| 02-orchestration | [SVG](02-orchestration.svg) | [PNG](02-orchestration.png) | 3600 × 3789 |
| 03-contract | [SVG](03-contract.svg) | [PNG](03-contract.png) | 3600 × 3184 |
| 04-guardrails | [SVG](04-guardrails.svg) | [PNG](04-guardrails.png) | 3600 × 3859 |
| 05-child | [SVG](05-child.svg) | [PNG](05-child.png) | 3600 × 3859 |
| 06-recovery | [SVG](06-recovery.svg) | [PNG](06-recovery.png) | 3600 × 3859 |
| 07-data-model | [SVG](07-data-model.svg) | [PNG](07-data-model.png) | 3600 × 3928 |
| 08-recovery-checks | [SVG](08-recovery-checks.svg) | [PNG](08-recovery-checks.png) | 3600 × 2520 |
| 09-async-delegation | [SVG](09-async-delegation.svg) | [PNG](09-async-delegation.png) | 3600 × 2520 |
| 10-workflow | [SVG](10-workflow.svg) | [PNG](10-workflow.png) | 3600 × 2520 |

图 08 对应 `2d0e5a0` 加 2026-12-13 的本地实现。图 00 至 07 保留原有版本，恢复与验收细节以图 08 为准。

图 09 与图 10 对应 `adfd6e1` 加 2026-12-24 工作区的异步协作实现。旧图中的整批收件箱适用于默认同步模式。图 10 详列恢复、阶段核对和动态调度。

## 目标设计，尚未接入运行时

基于 `b7a2098` 的 2026-12-24 设计提案。图 12 仅展示主要路径，完整条件以[转换表](../../architecture/subagent-12-state.md)为准。

| 编号 | SVG | PNG | 分辨率 |
|---|---|---|---|
| 11 核心架构 | [SVG](11-core.svg) | [PNG](11-core.png) | 3600 × 2520 |
| 12 任务状态机 | [SVG](12-state.svg) | [PNG](12-state.png) | 3600 × 2520 |
| 13 任务拆解 | [SVG](13-planning.svg) | [PNG](13-planning.png) | 3600 × 2520 |
