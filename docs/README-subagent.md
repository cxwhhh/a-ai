# A.ai Subagent 开发者参考文档

> 当前实现基线为 `feat/subagent-recovery@b7a2098`。旧版外链指向对应历史源码。

## 下一版多 Agent 设计提案

2026-12-24 的提案尚未接入运行时。建议按下列顺序阅读。

1. [核心架构与迁移](architecture/subagent-11-core.md) 分开工作流、任务、尝试和执行实例。
2. [任务状态机](architecture/subagent-12-state.md) 规定何时可运行、由谁唤醒、暂停与取消何时生效。
3. [任务拆解](architecture/subagent-13-planning.md) 从一项订单导出需求推导六个任务和八条依赖。
4. [契约与验收矩阵](reference/subagent-design.md) 和 [S-013 设计取舍](adr/subagent-core-v2.md) 给出落地边界。

## 当前实现

最新异步派发、容量管理、通信与后台执行见[编排分章](architecture/subagent-02-orchestration.md)和[图 09](diagrams/subagent/09-async-delegation.svg)、[图 10](diagrams/subagent/10-workflow.svg)。

## 阅读与使用

- [架构总览与分章导航](architecture/subagent.md)：先理解边界，再逐模块读源码。
- [字段数据字典](reference/subagent.md)：查询接口、类型、必填性、来源、消费、状态生命周期。
- [函数索引](reference/subagent-functions.md)覆盖 24 个实现文件及新增入口。
- [测试文件导航](reference/subagent-tests.md)覆盖 18 个文件及本次受控回归。
- [设计决策记录](adr/subagent-design-notes.md)：记录当前实现、设计收益与待验证边界。
- [高清架构图目录](diagrams/subagent/README.md)：SVG 矢量与 PNG 高清图。

## 文档维护

以源码 TypeScript interface/type 和测试为事实源。类型或状态变化时，检查字段文档、图、消费方及持久化兼容性。不要将 Markdown 作为另一套独立 Schema；可在后续明确授权后接入 TypeDoc 自动生成 API 文档。本次没有安装工具或新增 CI。

范围：`packages/subagent/` 5 个功能子模块及统一门面；外部 Agent Loop/Runtime/SQLite/Sandbox/LLM 只作为必要接口与运行边界。静态阅读不是运行验证。设计动机为根据当前实现归纳的分析，不冒充历史 ADR。
