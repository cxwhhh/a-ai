---
title: ADR-0002 · 工作流纯状态机与交付责任分层（S-013）
domain: subagent
kind: adr
status: current
truth_source: true
packages: [packages/subagent, packages/storage]
updated: 2026-12-25
---

# ADR-0002 · 工作流纯状态机与交付责任分层（S-013）

> 状态：`accepted`（现行）。详细历史推演见 [P0 规划档案](../history/2026-12-24-subagent-p0-workflow-and-planning.md) 与 [工作流落地档案](../history/2026-12-25-subagent-workflow-rollout-and-slow-gateway.md)；权威状态转换表见机器生成的 [subagent-transitions.md](../_generated/subagent-transitions.md)。

## 背景

单一 `running` 枚举无法区分模型排队、等待审批、工具执行与等待最终输入；同时跨批增补与重启接管需要稳定交付责任与执行代次隔离。

## 决策

1. **分离四层概念**：Workflow（批次目标）、Task（稳定交付责任）、Attempt（单次执行与 `epoch` 代次）、子 Agent 运行实例（进程内内存对象）。
2. **纯状态机驱动**：`packages/subagent/subagent-contract/src/task-machine.ts` 维护 12 个状态与 36 条转换规则（含 `transitionNotes`），`WorkflowStore` 在单一 SQLite 事务内同步写入新表与旧兼容投影，不引入分布式锁或外部队列。
3. **代码驱动文档**：转换规则表由 `scripts/generate-docs.ts` 从源码直接生成，测试不再反向解析 Markdown。

## 取舍

- 收益：状态合法性可穷举测试，重启/迟到回调通过 `taskVersion` 与 `epoch` 严格拒收。
- 代价：同时维护新工作流表与旧 `subagent_tasks` 兼容投影；仅支持单 Host 进程独占数据库。
