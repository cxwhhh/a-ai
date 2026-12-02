# 04 · 能力范围、上下文与防循环

> 源码基线：`feat/subagent-recovery` · `f1b2dd3851311171dab35f1ef6bb667ade3ba3c4` · 2026-12-02（JST）。静态源码阅读，未执行项目测试。

![执行护栏](../diagrams/subagent/04-guardrails.svg)

## 4.1 capabilityScope：最小权限交集

输入 task、roleTools、workspace、disabled、registry、revisionFile、readOnlyFollowup、readOnlyFiles、priorTools。构建 targets Map、exactReads Set、读路径 roots、hosts、parentTools 与可用沙箱能力。工具 schema 要求父工具可用、未禁用、角色允许、旧权限允许、显式 tools 允许、资源约束满足；微调分支仅 read_file/edit_file。

- implementation 才允许 writePaths；只允许精确文件，不把目录或通配符当写授权。
- paths 缺省与 [] 有不同语义：显式空读范围在无其他精确许可时关闭文件读取；implementation 缺省读范围由 contextFiles 回退。
- readPath 统一调用 resolvePath、限制微调对象、拒绝敏感路径、检查 roots/targets/精确只读文件。
- writePath 再解析目标并比较完整路径与授权映射；微调路径变更需重新打开。
- hosts 指定后通用搜索禁用；checkUrl 限 http/https、无 URL 凭据、主机名精确匹配；重定向需由工具实现继续检查。
- run_python 子任务仅 Docker；run_command 允许 Docker/Seatbelt；Docker 可以受控提交 owned outputs。具体隔离由 sandbox/工具层实现，scope 本身不是 OS 沙箱。
- identity 将权限范围结构化，参与幂等指纹；find 再检查 disabled。

## 4.2 context-boundary：证据与原文分离

`selectContext` 仅使用明确引用的 contextMessages/contextArtifacts/contextFiles；当前会话缺失引用拒绝。消息/文本产物生成 C1、C2…，截取1500字符，保存 Evidence 与 excerpts；文件型产物/文件路径仅将获准路径加入文本，不能借产物绕过 readPath。`withDependencyContext` 生成 D1.1 等上游事实引用；权限仍由下游契约确定。执行回执生成 E<step>.<index>。

`boundedContext` 根据估算请求成本只压缩模型请求副本中的长工具回执；保留已有引文、分配 token 空间、按关键词权重选节，近期回执权重更高；不把原持久回执直接覆盖。`readEvidence` 仅从本任务 excerpts 取原文，offset/字面 query，片段1600字符，支持 nextOffset；不允许任意编号访问其他任务。

`planChildCompaction` 与 `validateChildCompaction` 支持模型辅助历史压缩，并检查候选中的证据引用；执行发生在 child-maintenance。压缩/回读不扩大权限，且会消耗当前任务预算。

## 4.3 loop-guard

`StreamRepetition` 检查尾部重复（MIN_REPEAT_CHARS=96、MIN_REPEATS=4、TAIL_CHARS=2048、SAMPLE_INTERVAL=32）。`beforeRepeatedTail` 用于保留非重复片段。模型正文、推理、工具参数及输出可各自监控；命中后 watchdog.stopLoop。`ToolRepetition` 以结果键索引证据，`endStep` 检查连续两轮没有新结果；文件修改后结果键包含 changes，避免复用旧版本测试。

循环护栏降低无效消耗，不等于能检测所有死循环或保证模型完成任务；同步 CPU 阻塞时定时器不能抢占 JS 执行。
