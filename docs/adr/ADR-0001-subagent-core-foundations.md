---
title: ADR-0001 · Subagent 初版基础决策（S-001 至 S-012）
domain: subagent
kind: adr
status: superseded
truth_source: false
superseded_by: docs/adr/ADR-0003-model-driven-v2.md
packages: [packages/subagent]
updated: 2026-12-24
---

# ADR-0001 · Subagent 初版基础决策（S-001 至 S-012）

> 状态：`superseded` → 已被 [ADR-0003](./ADR-0003-model-driven-v2.md)（V2 模型驱动极简内核）替代；历史原文见 [V1 架构总览](../history/2026-12-02-subagent-v1-overview.md) 与 [异步委派与恢复档案](../history/2026-12-24-subagent-async-delegation-and-recovery.md)。

## 决策摘要

- **S-001 ~ S-003**：门面统一导出 + Host 单进程编排（每任务 Promise，复用服务）+ SQLite 登记事务与 `fingerprint`/`dedupe_key` 幂等。
- **S-004 ~ S-007**：DAG 验收后释放依赖、精确文件能力与双向写锁、明确引用与原文回读、独立预算与空闲看门狗。
- **S-008 ~ S-010**：写前指纹 + 磁盘核验安全恢复、实时完成通知与稳定回执顺序、`batchStatus` 与工具状态分离。
- **S-011 ~ S-012（2026-12-24）**：保留默认 `all` 并增加 `async`；按实际模型请求做容量限流，支持可修改依赖与后台移交。

## 替代原因

静态 4 角色白名单、强制 JSON 取证及过多协作原语（`research`/`agent_signal`/`channel`/`feedbackTo`）导致频繁 403 误拒与 `.md` 交付偏好，由 [ADR-0003](./ADR-0003-model-driven-v2.md) 收敛。
