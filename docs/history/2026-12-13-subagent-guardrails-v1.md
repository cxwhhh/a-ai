---
title: Subagent V1 能力范围、上下文边界与防循环护栏（历史档案）
domain: subagent
kind: history
status: superseded
truth_source: false
superseded_by: docs/domains/subagent/SPEC.md
packages: [packages/subagent]
updated: 2026-12-13
---

# 能力范围、上下文边界与防循环护栏

> 日期：2026-12-13（基于 `2d0e5a0` 基线及本地修改） · 所属分支：`a-ai-feat-subagent-recovery`
> 本篇由原 `docs/architecture/subagent-04-guardrails.md` 基线 4.1–4.3 节重构。2026-12-25 `resolvePath` 主目录展开增补见 [2026-12-25-工作流引擎落地稳定化慢网关与跨批目标治理.md](./2026-12-25-subagent-workflow-rollout-and-slow-gateway.md)，2026-12-28 `readEvidence` 预算回读见 [2026-12-28-读取工具内联预算与上下文回读机制.md](./2026-12-28-read-budget-and-evidence-readback.md)，2026-12-28 V2 自动继承见 [2026-12-28-模型驱动极简子AgentV2与1比1模型强度路由.md](./2026-12-28-subagent-v2-detail.md)。
> 关联高清图件：[04-guardrails.svg](../diagrams/subagent/04-guardrails.svg) · [PNG](../diagrams/subagent/04-guardrails.png)（3600 × 3859） | [08-recovery-checks.svg](../diagrams/subagent/08-recovery-checks.svg) · [PNG](../diagrams/subagent/08-recovery-checks.png)（3600 × 2520）。

![恢复与交付验收图](../diagrams/subagent/08-recovery-checks.svg)

> 当前版本为 `feat/subagent-recovery` 的 `2d0e5a0` 加 2026-12-13 工作区修改。历史行号和 GitHub 链接对应 `f1b2dd3`，新增行为见[恢复与交付验收图](../diagrams/subagent/08-recovery-checks.svg)及[测试索引](./2026-12-02-subagent-v1-api-baseline.md)。

![执行护栏](../diagrams/subagent/04-guardrails.svg)

## 4.1 capabilityScope：最小权限交集


输入 task、roleTools、workspace、disabled、registry、revisionFile、readOnlyFollowup、readOnlyFiles、priorTools。构建 targets Map、exactReads Set、读路径 roots、hosts、parentTools 与可用沙箱能力。工具 schema 要求父工具可用、未禁用、角色允许、旧权限允许、显式 tools 允许、资源约束满足；微调分支仅 read_file/edit_file。

- research 和 implementation 可声明 writePaths，普通续聊关掉写权限；只允许精确文件，不把目录或通配符当写授权。
- paths 缺省与 [] 有不同语义：显式空读范围在无其他精确许可时关闭文件读取；implementation 缺省读范围由 contextFiles 回退。
- readPath 统一调用 resolvePath、限制微调对象、拒绝敏感路径、检查 roots/targets/精确只读文件；对精确只读清单内尚未落盘的 `ENOENT` 文件放行至文件工具，以相对路径报错且不泄露宿主机绝对路径（若目标已变为目录仍拒绝）。
- writePath 再解析目标并比较完整路径与授权映射；微调路径变更需重新打开。
- hosts 指定后通用搜索禁用；checkUrl 限 http/https、无 URL 凭据、主机名精确匹配；重定向需由工具实现继续检查。
- run_python 子任务仅 Docker；run_command 允许 Docker/Seatbelt；Docker 可以受控提交 owned outputs。具体隔离由 sandbox/工具层实现，scope 本身不是 OS 沙箱。
- identity 将权限范围结构化，参与幂等指纹；find 再检查 disabled。

## 4.2 context-boundary：证据与原文分离

`selectContext` 只接受当前会话明确引用的消息、产物和文件。消息与文本产物按顺序生成 C1、C2 等编号。首轮预览上限 `EXCERPT_CHARS = 1_500`，按 JavaScript UTF-16 码元计数。长引用全文留在本任务的 `excerpts` 中，普通工具步骤可按编号回读。独立文件和文件型产物仍只传 `readPath` 核验后的路径。上游事实使用 D 编号，工具回执使用 E 编号。

`boundedContext` 根据估算请求成本只压缩模型请求副本中的长工具回执；保留已有引文、分配 token 空间、按关键词权重选节，近期回执权重更高；不把原持久回执直接覆盖。`readEvidence` 仅从本任务 excerpts 取原文，接受 offset 或字面 query。编号仍限当前任务。

`planChildCompaction` 与 `validateChildCompaction` 支持模型辅助历史压缩，并检查候选中的证据引用；执行发生在 child-maintenance。压缩/回读不扩大权限，且会消耗当前任务预算。

## 4.3 loop-guard

`StreamRepetition` 检查尾部重复（MIN_REPEAT_CHARS=96、MIN_REPEATS=4、TAIL_CHARS=2048、SAMPLE_INTERVAL=32）。`beforeRepeatedTail` 用于保留非重复片段。模型正文、推理、工具参数及输出可各自监控；命中后 watchdog.stopLoop。`ToolRepetition` 以结果键索引证据，`endStep` 检查连续六轮没有新结果；文件修改后结果键包含 changes，避免复用旧版本测试。

循环护栏降低无效消耗，不等于能检测所有死循环或保证模型完成任务；同步 CPU 阻塞时定时器不能抢占 JS 执行。
