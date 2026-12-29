---
title: 右侧工作台线程视图与写锁核对接入（历史档案）
domain: ui
kind: history
status: superseded
truth_source: false
superseded_by: docs/domains/ui/SPEC.md
packages: [packages/ui]
updated: 2026-12-26
---

# 右侧工作台线程视图与写锁核对接入

> 日期：2026-12-26（`7acf541 + dbb6121`） · 所属分支：`a-ai-feat-ui`
> 本篇抽离整合了原分散在 `subagent-01-entry.md`、`reference/subagent.md`、`reference/subagent-functions.md` 与 `reference/subagent-tests.md` 中关于右侧工作台线程视图、审批/写锁合并与人工核对解除锁定的全部内容。

## 一、工作台接入说明

### 2026-12-26 · 右侧工作台接入（7acf541 + dbb6121）

> **目标拆分归属**：本节记录的右侧工作台独立方框与独立线程会话能力，在 2026-12-29 目标定义中归属「体系 B：项目线程」（待后续源码按会话类型门控收敛）。

线程列表请求由 useSubagentSession 统一发起。GET 在会话鉴权后按逻辑线程代表任务 ID 合并审批、写锁与工作流。SubagentConsole 展示列表，ApprovalDock 读取审批明细。SubagentConversation 单独拉取当前任务详情，运行时刷新并通过 onSyncTask 同步当前页和历史页命中的记录。单文件核验提示、写锁核对入口可同时出现。点击解除锁定通过 PATCH 交给服务端核对，成功后刷新可见状态，不改磁盘文件。控制流见[工作台线程视图](./2026-12-28-subagent-console-and-composer-menu.md)。

---

## 二、数据字典：`SubagentThread`

### 2026-12-26 · 工作台线程视图（7acf541 + dbb6121）

`packages/subagent/subagent-recovery/src/ownership-claim.ts` 的 `SubagentThread` 扩展 `ReturnType<typeof listSubagentThreads>[number]`。会话授权后的 GET 在线程列表响应中装配下列可选属性。视图经过 HTTP 传递给当前会话的工作台，不回写任务记录，不进入模型上下文。新响应按任务 ID 替换前端快照，切换会话时清空。字段缺省不能视为操作授权。

| 字段 | TypeScript 类型 | 默认和用途 |
| --- | --- | --- |
| awaitingApproval | boolean | 服务端取 Boolean(pendingApproval)，无通知为 false。控制台显示待审批标记。 |
| pendingApproval | ApprovalNotice | 默认 undefined。来自当前运行时的 pendingApproval(owner, id)，工作台据此建立审批卡片。 |
| workflow | TaskWorkflowView | 默认 undefined。inspectWorkflowTasks 批量读取，缺失时 formatSubagentStatus 使用旧状态。 |
| writeReviewPending | boolean | 按 pendingWriteReviews 的 ID 集合求值，未命中为 false。交由用户核对，成功 PATCH 后为 false。 |

---

## 三、函数与组件索引

### 2026-12-26 · UI 合并（7acf541 + dbb6121）

- `apps/server/src/routes/api/sessions/[id]/agent/subagents/route.ts` 的 GET 异步处理线程查询，校验会话后按页批量装配工作流、锁和审批。分页游标与事件查询仍独立，失败沿用 requestFailure。
- `packages/ui/src/lib/subagent-store.ts` 的 useSubagentSession 返回 syncTask(record: TaskRecord)，同步安排当前会话两组分页状态更新。省略工作流或写锁的动作回执沿用列表旧值。刷新由 useEffect 的 AbortController 与定时器管理，切换会话清理。
- `packages/ui/src/components/subagent/SubagentConversation.tsx` 的 acknowledgeWrites() 返回 Promise<void>，用户操作后调用 api.acknowledgeSubagentWrites 并通知 onSyncTask，保留核验详情。错误进组件提示，finally 解除发送忙状态。SubagentConsole 与详情共用 SubagentTasks 的 formatSubagentStatus。

---

## 四、跨分支回归测试

### 2026-12-26 · 跨分支回归（7acf541 + dbb6121）

- `packages/subagent/test/subagents.test.mjs` 的 HTTP 子任务用例以合成审批通知检查 threads=1，确保审批标记、明细、写锁和 blocked 工作流同时返回。继续验证人工核对解锁以及重复操作冲突。
- `packages/ui/test/ui-logic.test.mjs` 模拟主题修改前后的两次 normalizeSettings，断言角色路由、并发额度、步数和颜色同时保留。
