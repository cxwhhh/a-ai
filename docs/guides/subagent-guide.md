# A.ai Subagent 开发者参考文档

> 当前实现基线为 `feat/subagent-recovery@7b764b5` 加 2026-12-25 工作区改动。旧版外链指向对应历史源码。

## 多 Agent 工作流

从[运行路径图 14](../diagrams/subagent/14-runtime.svg)和[实施边界](../architecture/subagent-11-core.md#runtime)开始。新建任务默认使用工作流状态机，已有任务保留原登记方式。下列章节同时保留 12 月 24 日的设计目标，尚未开放的接口以实施边界为准。

1. [核心架构与迁移](../architecture/subagent-11-core.md) 分开工作流、任务、尝试和执行实例。
2. [任务状态机](../architecture/subagent-12-state.md) 规定何时可运行、由谁唤醒、暂停与取消何时生效。
3. [任务拆解](../architecture/subagent-13-planning.md) 从一项订单导出需求推导六个任务和八条依赖。
4. [契约与验收矩阵](../reference/subagent-design.md) 和 [S-013 设计取舍](../adr/subagent-core-v2.md) 给出落地边界。

## 当前实现

最新异步派发、容量管理、通信与后台执行见[编排分章](../architecture/subagent-02-orchestration.md)和[图 09](../diagrams/subagent/09-async-delegation.svg)、[图 10](../diagrams/subagent/10-workflow.svg)。

## 阅读与使用

- [架构总览与分章导航](../architecture/subagent.md)：先理解边界，再逐模块读源码。
- [字段数据字典](../reference/subagent.md)：查询接口、类型、必填性、来源、消费、状态生命周期。
- [函数索引](../reference/subagent-functions.md)覆盖 24 个实现文件及新增入口。
- [测试文件导航](../reference/subagent-tests.md)覆盖 18 个文件及本次受控回归。
- [设计决策记录](../adr/subagent-design-notes.md)：记录当前实现、设计收益与待验证边界。
- [高清架构图目录](../diagrams/subagent/README.md)：SVG 矢量与 PNG 高清图。

## 文档维护

以源码 TypeScript interface/type 和测试为事实源。类型或状态变化时，检查字段文档、图、消费方及持久化兼容性。不要将 Markdown 作为另一套独立 Schema；可在后续明确授权后接入 TypeDoc 自动生成 API 文档。本次没有安装工具或新增 CI。

范围：`packages/subagent/` 5 个功能子模块及统一门面；外部 Agent Loop/Runtime/SQLite/Sandbox/LLM 只作为必要接口与运行边界。静态阅读不是运行验证。设计动机为根据当前实现归纳的分析，不冒充历史 ADR。

## 2026-12-25 慢网关回归与压测（基于 `243ccba` 的工作区）

- 在设置 → 模型 → 模型服务 → 编辑 → 高级选项填写子 Agent 并发上限。默认 6，同一连接上的推理、压缩和复核共享。自建网关有 4 个槽位时可以先填 4。
- 每次取得槽位后，普通推理等待首个有效输出最多 90 秒。输出开始后连续 45 秒没有进展才会触发空闲超时。工作流和任务的总时限始终计时。
- 单分支诊断可用 `GET /api/sessions/<sessionId>/agent/subagents?workflowId=<workflowId>&taskId=<taskId>&after=0`，下一页传回 `nextAfter`。切换分支时重置游标。
- `evals/subagent-real.json` 保留日常基准。`evals/subagent-stress.json` 按已知失败场景重建 ST01–ST06，历史原题未入库，不能直接比较历史通过率。压测和轨迹校验方法见[测试索引](../reference/subagent-tests.md)。

## 2026-12-25 子任务跨批次管理与评测（基线 `cbfd0f0` 加本轮工作区修改）

同一会话的用户输入对应一个 `goalId`，一次派发仍独立生成工作流。可在服务进程配置 `A_SUBAGENT_GOAL_TASKS`、`A_SUBAGENT_GOAL_TOKENS`、`A_SUBAGENT_GOAL_STEPS` 和 `A_SUBAGENT_GOAL_TOOL_CALLS`。每项独立可选，填写正整数。系统按已授予子任务的预算上限累计，新批次超限整体退回。父模型账单不在这四项内。

需要从唯一只读上游取部分事实时，可在异步下游声明 `dependsOn: ["analysis1"]`、`requiredFactKeys: ["p99"]`。默认要求上游完整交付。适用条件见[规划说明](../architecture/subagent-13-planning.md)。SR02、ST03 现在检查领取顺序，ST06 需要单实例单连接的三个槽位。用已有实例时须提供对应 `--trace-db`。
