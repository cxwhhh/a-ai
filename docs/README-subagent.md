# A.ai Subagent 开发者参考文档

> 源码基线：`feat/subagent-recovery` · `f1b2dd3851311171dab35f1ef6bb667ade3ba3c4` · 2026-12-02（JST）。静态源码阅读，未执行项目测试。

本目录是可合并到原仓库 `docs/` 的独立文档包。仅新增文件，不替换已有学习笔记、更新日志或项目规则。未提交/推送 GitHub，也未安装 TypeDoc。

## 阅读与使用

- [架构总览与分章导航](architecture/subagent.md)：先理解边界，再逐模块读源码。
- [字段数据字典](reference/subagent.md)：查询接口、类型、必填性、来源、消费、状态生命周期。
- [函数索引](reference/subagent-functions.md)：定位 21 个实现文件及主要符号。
- [测试文件导航](reference/subagent-tests.md)：按模块定位 14 个测试文件；未运行测试。
- [设计决策记录](adr/subagent-design-notes.md)：记录当前实现、设计收益与待验证边界。
- [高清架构图目录](diagrams/subagent/README.md)：SVG 矢量与 PNG 高清图。

## 文档维护

以源码 TypeScript interface/type 和测试为事实源。类型或状态变化时，检查字段文档、图、消费方及持久化兼容性。不要将 Markdown 作为另一套独立 Schema；可在后续明确授权后接入 TypeDoc 自动生成 API 文档。本次没有安装工具或新增 CI。

范围：`packages/subagent/` 5 个功能子模块及统一门面；外部 Agent Loop/Runtime/SQLite/Sandbox/LLM 只作为必要接口与运行边界。静态阅读不是运行验证。设计动机为根据当前实现归纳的分析，不冒充历史 ADR。
