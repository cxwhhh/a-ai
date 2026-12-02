# Subagent 架构决策记录（源码反向整理）

> 源码基线：`feat/subagent-recovery` · `f1b2dd3851311171dab35f1ef6bb667ade3ba3c4` · 2026-12-02（JST）。静态源码阅读，未执行项目测试。

这些 ADR 风格条目根据当前实现归纳，不宣称是作者当时的原始决策记录。每项列出可观察行为、合理推断的理由及需要验证的边界；未修改源码。

| ID | 当前实现 / 依据 | 设计收益（分析） | 代价 / 需验证 |
|---|---|---|---|
| S-001 | 门面导出，5 个子模块；src/subagent.ts | 稳定公共入口、内部职责拆分 | 非安全边界，需检查跨模块依赖 |
| S-002 | Host 编排器 + 每任务 Promise；orchestrator.ts, runtime-types.ts | 复用服务、低成本 I/O 并发 | 共享内存、同步阻塞、模型限流 |
| S-003 | 登记事务 + fingerprint/dedupe_key；prepare/registerTask | 整批同成同败、避免重复执行 | 兼容默认值与权限变化；不等同外部副作用 exactly-once |
| S-004 | DAG 验收后释放依赖；delegation-policy/dependency-context | 明确分工输入，避免错误级联 | 阻塞传播；排队保留写目标 |
| S-005 | 精确文件能力、同会话双向写锁；capability-scope/write-lock | 降低并发覆写和权限扩大 | 跨会话/跨进程/外部修改不由内存锁覆盖 |
| S-006 | 明确引用 + 原文回读；context-boundary | 降低无关上下文、证据可追溯 | 节选不完整、token 估算和复核并非绝对正确 |
| S-007 | 独立预算、idle 与总时限；role-budget/progress-blockers | 约束消耗、避免长时间无进展 | 取消协作式；不能抢占同步计算 |
| S-008 | 写入前指纹 + 当前磁盘核验 + 新尝试；ownership-claim/write-verification | 崩溃后保留已做工作，拒绝不确定覆盖 | 不是真正文件回滚；哈希核验有 TOCTOU 边界 |
| S-009 | 实时完成通知、最终顺序稳定；delegation-inbox | UI 及时、工具协议顺序一致 | 回调异常和未结算任务可能影响整批等待 |
| S-010 | batchStatus 与工具 status 分离；tool-adapter | 部分结果不丢失 | 父模型需理解 partial/缺失事实，不把 ok 等同全部完成 |

## 后续验证建议（非已确认缺陷）

检查大批量 DAG 的并发上限与模型限流；测试 callback 抛错与 finished 拒绝；测试多会话共享文件、外部修改、不同 executor 同时活跃的部署场景；检查预算默认值与显式上限一致性；检查恢复核验到写入的时序窗口；验证取消后沙箱子进程和网络连接清理。先读对应测试再提出修改，不把静态推测标记为已复现 Bug。
