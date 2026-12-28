# 04 · 能力范围、上下文与防循环

> 当前版本为 `feat/subagent-recovery` 的 `2d0e5a0` 加 2026-12-13 工作区修改。历史行号和 GitHub 链接对应 `f1b2dd3`，新增行为见[恢复与交付验收图](../diagrams/subagent/08-recovery-checks.svg)及[测试索引](../reference/subagent-tests.md)。

![执行护栏](../diagrams/subagent/04-guardrails.svg)

## 4.1 capabilityScope：最小权限交集

> 2026-12-25 · `429cc15` 本地集成。父层的 `resolvePath` 先将 `~\reports\a.txt` 展开到当前运行账户的主目录，再按真实路径检查工作区和授权目录。子任务还要通过自身的读写范围检查。路径写法变化不会增加权限，普通相对路径里的反斜杠在 Linux 和 macOS 上仍可作为文件名字符。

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

`boundedContext` 根据估算请求成本只压缩模型请求副本中的长工具回执；保留已有引文、分配 token 空间、按关键词权重选节，近期回执权重更高；不把原持久回执直接覆盖。`readEvidence` 仅从本任务 excerpts 取原文，接受 offset 或字面 query。2026-12-28（aeed17d 工作区）起，按 Unicode 码点最多回读 64000 个字符，将编号和 nextOffset 一同计入子模型单页预算，按实际返回长度继续。编号仍限当前任务。

`planChildCompaction` 与 `validateChildCompaction` 支持模型辅助历史压缩，并检查候选中的证据引用；执行发生在 child-maintenance。压缩/回读不扩大权限，且会消耗当前任务预算。

## 4.3 loop-guard

`StreamRepetition` 检查尾部重复（MIN_REPEAT_CHARS=96、MIN_REPEATS=4、TAIL_CHARS=2048、SAMPLE_INTERVAL=32）。`beforeRepeatedTail` 用于保留非重复片段。模型正文、推理、工具参数及输出可各自监控；命中后 watchdog.stopLoop。`ToolRepetition` 以结果键索引证据，`endStep` 检查连续六轮没有新结果；文件修改后结果键包含 changes，避免复用旧版本测试。

循环护栏降低无效消耗，不等于能检测所有死循环或保证模型完成任务；同步 CPU 阻塞时定时器不能抢占 JS 执行。

## 2026-12-28 · V2 同步说明（`c286e8f` 工作区）

- `capability-scope.ts` 改为基于 `resolveToolMeta`（直接自 `packages/tool-runtime/src/types.ts` 导入）的 `ToolMeta.effect` 自动继承父工具，叠加 `isSensitivePath` 与工作区边界校验。
- 为全部子智能体开放 `todo_write` 工具（从 `PARENT_ONLY_TOOLS` 移出，并在 `effect: "control"` 下显式放行），以支撑主/子对话统一的「任务规划清单」卡片。
- `writeScope` / `readScope` 支持目录与文件；`run_python` 与 `run_command` 均允许 `seatbelt` 与 `docker` 沙箱。
- `context-boundary.ts` 支持内联 `context` 文本继承，并简化 `validateChildCompaction`。
