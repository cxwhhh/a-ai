---
title: ADR-0003 · 模型驱动极简子 Agent V2 与 1:1 模型强度路由
domain: subagent
kind: adr
status: current
truth_source: true
packages: [packages/subagent, packages/llm, packages/ui, packages/protocol]
updated: 2026-12-28
---

# ADR-0003 · 模型驱动极简子 Agent V2 与 1:1 模型强度路由

> 状态：`accepted`（现行，替代 [ADR-0001](./ADR-0001-subagent-core-foundations.md)）。完整重构记录与 305/305 回归见 [V2 历史档案](../history/2026-12-28-subagent-v2-detail.md)。

## 背景

旧版 4 角色静态分类器（`research` / `review` / `analysis` / `implementation`）与强制结构化取证 JSON 频繁触发合法工具 403、死循环和单一 `.md` 交付偏好；且主子模型/思考强度配置割裂。

## 决策

1. **极简权限模型**：废弃 4 角色白名单与强制 JSON 验收，收敛为 `access: "readonly" | "workspace"`，按 `ToolMeta.effect` 自动继承父工具，叠加 `isSensitivePath`、工作区边界、运行时动态写锁与护栏。
2. **父工具面收敛为 3 个正交工具**：`delegate_tasks`、`manage_agents`（`status`/`wait`/`cancel`/`send`）、`recover_subagent_tasks`。移除 `research`、`agent_signal`、`channel`、`feedbackTo`、`startWhen`、`fallbackKey`、`requiredFactKeys`、`background` 与跨分支只读去重阻断。
3. **真实交付物与自由摘要**：子智能体接入真实 `emitArtifact` 与 `projectId`，支持 HTML/代码/应用产出与最高 16,000 字符自由摘要。
4. **1:1 模型与思考强度路由**：定义 `SubagentModelSelection = { model, effort }` 与 4 档位（`default`/`fast`/`strong`/`maintenance`），主对话与右侧线程面板 1:1 复用 `ModelPicker.tsx`。

## 取舍

- 收益：显著消除分类 403 与结构化格式阻断，支持异构主/子模型协作与真实网页交付。
- 代价：放弃强制 JSON 事实核对，转为提示引导与自然语言摘要。保留 SQLite 历史枚举兼容读。
