# A.ai 文档总导航

> 2026-12-29 整理：按「核心技术文档 / 全局指南 / 开发记录 / 归档沉淀 / 静态资产」收敛为 8 个子目录，保留全部 5 个分支归档目录与原有 `architecture/`、`reference/`、`adr/`、`diagrams/` 结构。

## 目录总览

| 目录 | 职责 |
| --- | --- |
| [`architecture/`](architecture/) | 模块职责、源码结构、调用链、数据流、状态机与底层运行机制 |
| [`reference/`](reference/) | 接口参考、字段数据字典、函数索引、测试索引 |
| [`adr/`](adr/) | 架构决策记录（背景、方案取舍、适用边界） |
| [`diagrams/`](diagrams/) | 模块架构图、调用链图、时序图、状态机图（SVG / PNG / Mermaid） |
| [`guides/`](guides/) | 全局指南、架构总览、改进路线图、评测用例与 Subagent 导读 |
| [`journal/`](journal/) | 持续追加的开发变更日志与技术学习笔记 |
| [`archives/`](archives/) | 非实时事实源的只读参考（按分支保留的对话归档、外部调研、UI 实验产出） |
| [`assets/`](assets/) | 统一视觉与静态资产（README 截图、UI 图标库、全景架构图、外部研究大图） |

## 1. 核心技术文档（按模块索引）

| 模块 | 架构说明 | 接口 / 数据字典 | 架构决策 | 架构图 |
| --- | --- | --- | --- | --- |
| **Subagent / 工作流** | [总览](architecture/subagent.md) · [01 入口](architecture/subagent-01-entry.md) · [02 编排](architecture/subagent-02-orchestration.md) · [03 契约](architecture/subagent-03-contract.md) · [04 护栏](architecture/subagent-04-guardrails.md) · [05 执行](architecture/subagent-05-child.md) · [06 恢复](architecture/subagent-06-recovery.md) · [11 核心](architecture/subagent-11-core.md) · [12 状态机](architecture/subagent-12-state.md) · [13 规划](architecture/subagent-13-planning.md) | [数据字典](reference/subagent.md) · [函数索引](reference/subagent-functions.md) · [测试索引](reference/subagent-tests.md) · [目标契约](reference/subagent-design.md) | [设计笔记](adr/subagent-design-notes.md) · [Core V2](adr/subagent-core-v2.md) | [高清图册](diagrams/subagent/README.md) |
| **Browser（右栏真实网页）** | [browser.md](architecture/browser.md) | [browser.md](reference/browser.md) | [browser.md](adr/browser.md) | [browser.md](diagrams/browser.md) |
| **Terminal Runtime** | [terminal-runtime.md](architecture/terminal-runtime.md) | [terminal-runtime.md](reference/terminal-runtime.md) | — | [01-execution.svg](diagrams/terminal-runtime/01-execution.svg) |
| **Tool Runtime** | [tool-runtime.md](architecture/tool-runtime.md) | [tool-runtime.md](reference/tool-runtime.md) | — | [01-dispatch-pipeline.svg](diagrams/tool-runtime/01-dispatch-pipeline.svg) |
| **Reasoning Summary** | [reasoning-summary.md](architecture/reasoning-summary.md) | [reasoning-summary.md](reference/reasoning-summary.md) | — | — |

## 2. 全局指南与规划（`guides/`）

- [architecture-overview.md](guides/architecture-overview.md) — A.ai 项目全景与架构指南
- [harness-roadmap.md](guides/harness-roadmap.md) — Harness 改进路线图
- [agent-evaluation.md](guides/agent-evaluation.md) — Agent 评测方法与综合测试用例
- [subagent-guide.md](guides/subagent-guide.md) — Subagent 开发者参考文档

## 3. 开发记录（`journal/`）

- [更新日志.md](journal/更新日志.md) — 每次实际代码变更的逐文件详情、原因与验证结果
- [学习笔记.md](journal/学习笔记.md) — 技术原理、设计思路、模块配合与问题复盘

## 4. 归档与沉淀（`archives/`）

### 按分支保留的对话归档（`archives/conversations/`）

- `a-ai-feat-Security/`（分支归档目录）
- `a-ai-feat-subagent-recovery/`
  - [2026-12-25-Subagent-Code-Review-and-Architecture-Analysis.md](archives/conversations/a-ai-feat-subagent-recovery/2026-12-25-Subagent-Code-Review-and-Architecture-Analysis.md)
  - [2026-12-28-Multi-Agent-Tests-and-Acceptance-Criteria.md](archives/conversations/a-ai-feat-subagent-recovery/2026-12-28-Multi-Agent-Tests-and-Acceptance-Criteria.md)
- `a-ai-feat-ui/`
  - [2026-12-25-Right-Panel-Subagent-And-Outputs-UX-Review.md](archives/conversations/a-ai-feat-ui/2026-12-25-Right-Panel-Subagent-And-Outputs-UX-Review.md)
- `a-ai-main/`
  - [2026-12-24-Long-Running-Autonomous-Agent.md](archives/conversations/a-ai-main/2026-12-24-Long-Running-Autonomous-Agent.md)
- `a-ai-scan_entire_project/`（分支归档目录）

### 外部调研与复盘（`archives/research/`）

- [DSH项目全景分析与Agent能力研究.md](archives/research/DSH项目全景分析与Agent能力研究.md)
- [Subagent暴力测试10道经典Bug面试题与解决方案.md](archives/research/Subagent暴力测试10道经典Bug面试题与解决方案.md)

### UI 实验产出（`archives/ui-experiments/`）

- `artifacts-apple-preview.html`
- `毛玻璃分类卡片/`

## 5. 静态视觉资产（`assets/`）

- `assets/readme/` — 根 `README.md` 引用的工作区与轨迹截图（`workspace.webp`、`session-trace.webp`）
- [assets/icons/agent-icons/](assets/icons/agent-icons/README.md) — 50 个 Agent 内容图标库（SVG / sprite / JSON）
- `assets/architecture/` — A.ai 全景架构图（Draw.io / SVG / PNG）
- `assets/dsh-research/` — DSH 外部研究大图与 PDF 图册
