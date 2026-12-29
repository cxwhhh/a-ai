---
title: Subagent 暴力测试 28 道经典 Bug 与四轮修复复盘
domain: subagent
kind: postmortem
status: archived
truth_source: false
packages: [packages/subagent]
updated: 2026-12-02
---

# Subagent 暴力测试：10 道经典工程 Bug 面试题与解决方案

> 整理日期：2026-11-30
> 来源项目：A.ai `packages/subagent` 对抗性暴力测试（复现套件：`packages/subagent/test/brute-force-audit.test.mjs`）
> 适用岗位：AI Agent 工程师 / Agent Harness / LLM 应用架构师 / 后端系统工程

---

## 面试开场总述（STAR 讲法参考）

> “在做多 Agent（Subagent）执行与恢复系统时，常规单测（227 项）虽然全绿，但大多验证的是‘快乐路径’。于是我针对状态机组合路径、唯一索引幂等键、磁盘文件指纹恢复、只读降权权限边界、数值正则防幻觉验收、小窗口上下文压缩、运行中用户插话与模型输出解析，专门写了一套 13 组对抗性暴力测试，一次性挖出了 **10 个高价值真实缺陷（4 个 P0、4 个 P1、2 个 P2）**。这些坑恰恰是真实上线跑大模型和多轮中断恢复时最致命的边界问题。”

---

## 快速总览表

| 编号 | 级别 | 考察方向 | 缺陷核心一句话 | 核心修复思路 |
| --- | --- | --- | --- | --- |
| Q1 | **P0** | 状态机 / 历史兼容 | 旧兼容逻辑 `isFileRevision()` 把调用了 `edit_file` 的 `implementation` 分支误判成单文件微调，导致恢复全链路瘫痪 | 显式区分 `role === "implementation"` 与旧微调记录；新任务落库显式写入 `assignment.mode` |
| Q2 | **P0** | 数据库唯一键 / 幂等设计 | `followup`（续聊）与 `retry`（恢复）共用 `dedupe_key = retry:<id>`，续聊一次直接锁死原任务恢复 | 拆分命名空间：`retry:<id>` 只给重试，续聊改为 `followup:<id>:<runId>`（或按 `mode` 区分），并修复 `latestTaskRetry()` 查询 |
| Q3 | **P0** | 崩溃恢复 / 磁盘一致性 | 二段恢复再次中断后，新任务未继承前次 `fileWrites` 哈希基线，外部修改磁盘不再拦截 | `execute()` 启动时将上一次已核验安全的 `fileWrites` 继承进当前 `fileWrites` Map，持久化到新检查点 |
| Q4 | **P0** | 权限安全 / 最小权限 | `implementation` 降权为只读续聊时复用同一布尔开关，顺手把 `.env` 敏感文件拦截关掉了 | 安全规则直接按 `isSensitivePath()` / 角色独立判定，绝不绑定到会因降权翻转的复合布尔值 |
| Q5 | **P1** | 幻觉防线 / 正则边界 | `matchesMeasurement()` 缺少词边界与符号边界，把 `200ms` 认成 `200m`、把 `2026-05-12` 认成 `-5` | 数值前加非数字/连字符边界，英文单位后加 `(?![a-z])` 负向前瞻，杜绝前缀和日期误匹配 |
| Q6 | **P1** | 上下文压缩 / Token 预算 | 小窗口下 `compactChildHistory()` 把折叠段全塞进单条 `user` 消息，而 `boundedContext()` 只裁 `tool`，导致压缩永久跳过 | 构造压缩请求时按剩余预算主动裁剪/截断 `plan.part` 序列化输入，不依赖只裁 `tool` 的裁剪器 |
| Q7 | **P1** | Steering / 压缩信息保真 | 子任务压缩把 `【用户直接补充】` 划进折叠区间，摘要模型一旦漏写，用户硬约束永久丢失 | 在 `planChildCompaction()` 中提取折叠区间内的 `【用户直接补充】` 单独钉在工作态之后（与主 Agent `note` 对齐） |
| Q8 | **P1** | 执行质量兜底 / 闭环一致性 | `implementation` 改代码后硬抗 2 次提醒、0 次测试仍被终态标为 `completed` | 终态兜底与步内提醒口径统一：当 `hasRunner && changes > 0 && verification.length === 0` 时同样降级为 `partial` |
| Q9 | **P2** | LLM 鲁棒性 / 解析容错 | `readReviewDecision()` 不剥代码围栏，全链路不剥推理模型的 `<think>...</think>` | 统一抽出 `extractJsonText()` 助手：先剥 `<think>...</think>`，再剥 Markdown 代码围栏，复用到全部 JSON 解析点 |
| Q10 | **P2** | 数据迁移 / 双口一致性 | 旧版单文件检查点 `snapshot.fileWrite` 未映射到 `writeAttempts`，导致恢复入口提前短路跳过核验 | `read()` 统一从 `fileWrites ?? (fileWrite ? [fileWrite] : [])` 派生 `writeAttempts`，与 `getInterruptedWrites()` 口径对齐 |

---

## 逐题深度拆解（面试问答 + 解决方案）

---

### Q1【P0 · 状态机与历史兼容】：旧版兼容逻辑反噬新角色，导致 `implementation` 恢复全链路瘫痪

#### 1. 面试题
> “我们的系统以前只有‘单文件微调（revision）’功能，旧数据库记录里没有 `mode` 字段，因此写了一个兼容函数：如果 `mode` 为空且历史消息里出现过 `edit_file`，就认为它是单文件微调。后来我们新增了多文件代码执行角色 `implementation`（支持中断后按磁盘哈希核验并受控恢复）。结果测试里只用了 `write_file` 全绿，上线后只要执行分支用了一次 `edit_file` 就无法恢复。你如何定位和根治？”

#### 2. 真实现象与代码定位
- 源码位置：`packages/subagent/subagent-recovery/src/ownership-claim.ts`（`isFileRevision`）、`packages/subagent/subagent-orchestration/src/orchestrator.ts`（`prepare`）
- 复现用例：`brute-force-audit.test.mjs` → 暴力测试 1
- 问题代码：
```ts
// ownership-claim.ts
export function isFileRevision(task: TaskRecord) {
  return task.assignment?.mode === "revision" || (!task.assignment?.mode &&
    !!task.messages?.some(({ toolCalls }) => toolCalls?.some(({ name }) => name === "edit_file")));
}
```
- 链式爆炸过程：
  1. `delegate_tasks` 派出全新的 `implementation` 分支时，`assignment.mode` 为 `undefined`。
  2. 该分支一旦调用 `edit_file` 修改源码并中断，`isFileRevision(saved)` 立即返回 **`true`**。
  3. 后续 5 处逻辑集体误判：`recoverTasks()` 跳过磁盘核验、`recoverable()` 直接判不可恢复、`prepare()` 抛 409 拒绝重试、`POST retryTaskId` 丢掉 `verifiedWrites`、`settleInterrupted()` 写出错误的“文件微调已中断”提示。

#### 3. 解决方案
1. **收紧旧记录兼容条件**：旧版单文件微调只可能出现在**非 `implementation` 且有 `retryOf`**（因为微调是从已有线程续出来的，旧版压根没有 `implementation` 角色，也没有 `writePaths`）的记录上：
   ```ts
   export function isFileRevision(task: TaskRecord) {
     if (task.assignment?.mode) return task.assignment.mode === "revision";
     // 仅兼容历史上未记录 mode 的旧版微调：旧版不存在 implementation 角色与 writePaths，且必为 retry_of 续出。
     return task.role !== "implementation" && !task.contract.writePaths?.length && Boolean(task.retryOf) &&
       !!task.messages?.some(({ toolCalls }) => toolCalls?.some(({ name }) => name === "edit_file"));
   }
   ```
2. **新数据显式落盘 `mode`**（可选加固）：对初次委派/独立任务也可以给 `assignment.mode` 设显式值（如 `"delegate"` / `"standalone"`），彻底消除新数据走入“无 `mode` 启发式推断”的可能。

#### 4. 面试加分追问
- **追问**：为什么单测没测出来？
  **答**：原恢复测试只用 `write_file` 构造写入检查点，没覆盖真实编码场景最高频的 `edit_file`。这提醒我们在做“启发式向后兼容”时，一定要给**历史数据特征加排他边界**（例如限定角色、版本号或时间/字段特征），不能用宽泛的“工具名出现过”去猜测业务类型。

---

### Q2【P0 · 唯一约束与幂等设计】：`followup` 续聊与 `retry` 恢复共用 `dedupe_key`，导致恢复永久锁死

#### 1. 面试题
> “我们在 SQLite 的 `subagent_tasks` 表上建了 `UNIQUE(session_id, dedupe_key)` 防止重复提交。重试任务时 `dedupe_key` 设为 `retry:${prior.id}`。结果出现一个诡异线上问题：一个子任务失败后，用户在子线程里随口问了一句‘刚才为什么失败了？’；之后主 Agent 查恢复列表显示 `canRecover: true`，但一点恢复就报 409 冲突，这个任务再也恢复不了了。为什么？怎么修？”

#### 2. 真实现象与代码定位
- 源码位置：`packages/subagent/subagent-orchestration/src/orchestrator.ts`（`prepare` 去重键）、`packages/subagent/subagent-recovery/src/ownership-claim.ts`（`latestTaskRetry`）
- 复现用例：`brute-force-audit.test.mjs` → 暴力测试 2
- 根因拆解：
  1. `prepare()` 写的是：`const key = prior ? \`retry:${prior.id}\` : ...` —— 无论这次是**恢复重试（`retry`）**、**普通续聊（`followup`）**还是**单文件微调（`revision`）**，只要传了 `retryOf = prior.id`，全都抢同一个 `dedupe_key = "retry:${prior.id}"`！
  2. 用户先发了一句续聊 `T2`（`retry_of = T1.id`，`mode = "followup"`），占走了 `retry:T1`。
  3. 主 Agent 调用恢复时，`latestTaskRetry()` 遇到 `T2.mode !== "retry"` 直接 `break`，返回 `latest = T1` 并报告 `canRecover: true`。
  4. 真正执行恢复时，`prepare()` 用 `retry:T1` 去插库，命中 `ON CONFLICT(session_id, dedupe_key) DO NOTHING`，再比对 `fingerprint` 不一致 → 抛 409！
  5. **隐藏连锁坑**：即便解开了 `dedupe_key`，`latestTaskRetry()` 里的 SQL `SELECT t.* FROM subagent_tasks t WHERE ... AND retry_of=?` 用 `.get()` 只取第一行、没过滤 `mode` 也没 `ORDER BY`，一旦 `T1` 同时有 `followup` 子节点 `T2` 和 `retry` 子节点 `T3`，`.get()` 命中 `T2` 就会提前 `break` 漏掉 `T3`！

#### 3. 解决方案
1. **按业务语义拆分 `dedupe_key` 命名空间**：
   - 真正的重试恢复（`!followup`）：保留 `retry:${prior.id}`（保证对同一失败尝试的并发重试仍严格幂等、不重复启动）。
   - 普通续聊 / 单文件微调（`followup`）：改为 `followup:${prior.id}:${origin.runId}`（或若需要防止双击重发，使用前端/调用方 `idempotencyKey` 或 `revision:${prior.id}:${origin.runId}`），绝不抢占 `retry:${prior.id}`。
2. **修复 `latestTaskRetry()` 的子节点查询**：
   - 将 `next.get(...)` 改为 `next.all(...)`（并按 `created_at DESC, id DESC` 排序），从中筛选属于真正重试（`assignment?.mode === "retry"` 或合法 `legacyRetry`）的记录继续向后追踪，跳过同父节点下的 `followup` / `revision` 分支。
3. **同步检查 `listSubagentThreads()`**：确认当一个父任务同时分叉出 `followup` 和 `retry` 时，线程列表展示和 `setSubagentChatActive()` 是否符合预期（或者禁止对已有 `retry` 节点的旧尝试再发起续聊）。

#### 4. 面试加分追问
- **追问**：幂等键设计最容易踩什么坑？
  **答**：**把两种不同生命周期的操作塞进同一个唯一键空间**。重试（`retry`）是“同一份契约的幂等续跑”，每个失败节点最多分叉出一条重试链；续聊（`followup`）是“同一线程上追加的新对话轮次”。两者共用主键语义必然互相污染。

---

### Q3【P0 · 崩溃恢复与磁盘一致性】：二段恢复再次中断丢失前次 `fileWrites` 基线，外部修改被静默覆盖

#### 1. 面试题
> “我们的代码执行 Agent 在写文件前会记录 `{ path, beforeHash, expectedHash }` 作为检查点。中断恢复前先比对磁盘当前哈希：如果被用户手工改过（`changed`），就拒绝自动恢复以免覆盖用户代码。现在出现一个场景：第 1 次执行写完 `out.txt` 后中断；第 2 次恢复核验通过后只读了文件没重写，又被中断；接着用户在编辑器里手工改了 `out.txt`；第 3 次恢复居然直接放行覆盖了用户的文件！原因是什么？”

#### 2. 真实现象与代码定位
- 源码位置：`packages/subagent/subagent-child/src/child-runner.ts`（`fileWrites` 跨代继承）、`packages/subagent/subagent-orchestration/src/orchestrator.ts`（`recoverTasks`）
- 复现用例：`brute-force-audit.test.mjs` → 暴力测试 3
- 根因：
  - `T2` 启动时：
    ```ts
    const fileWrites = new Map<string, TaskFileWrite>();
    const writtenPaths = new Set<string>(verifiedWrites?.filter(({ status }) => status === "matches-expected").map(({ path }) => path) ?? []);
    ```
  - `writtenPaths` 继承了前次已落盘的路径，但 **`fileWrites` 是空的**！
  - `T2` 没再调用写工具就中断 → `T2` 的快照里 `fileWrites` 为 `undefined` → `T2.writeAttempts` 为 `undefined`。
  - 第 3 轮恢复时，`latest` 是 `T2`，`recoverTasks()` 判断 `if (latest.writeAttempts?.length ...)` 为 `false` → **直接跳过磁盘核验，误以为从未动过磁盘，返回 `canRecover: true`**！

#### 3. 解决方案
1. **跨代继承未收敛的写入检查点基线**：
   - 在 `execute()` 初始化 `fileWrites` 时，如果 `!followup && prior && !isFileRevision(prior)`，先从 `getInterruptedWrites(ctx, prior.id)` 读取前代全部写入检查点：
     - 凡是在本次核验中已确认落盘（`matches-expected`）或仍处于未完成写入范围的检查点，直接预填进当前 `fileWrites` Map（后续若本代重新写同一文件，新检查点会自然覆盖旧条目）。
   - 同时把首次检查点在启动或首次 `checkpoint()` 时落库，确保即便 `T2` 在第 1 步模型返回前就中断，`T2` 的快照里依然完整保留着 `out.txt` 的哈希基线。
2. **明确“已落盘基线”的状态转换**：
   - 对于 `matches-expected` 的文件，继承后的基线中 `beforeHash` 和 `expectedHash` 均指向已核验的 `expectedHash`（或保留原 `{ beforeHash, expectedHash }`）；这样一旦外部修改了磁盘，第 3 轮核验必定检出 `changed` 并阻断恢复！

#### 4. 面试加分追问
- **追问**：为什么分布式/长任务恢复特别强调“传递不变式（Inductive Invariant）”？
  **答**：恢复不能只保证“中断 1 次安全”，必须保证“中断 N 次后状态机仍保持与中断 1 次相同的安全不变式”。任何用于安全决策的元数据（如文件指纹基线），在创建子尝试时若没有随上下文一起继承落盘，就会在第 2 次中断时出现状态断层。

---

### Q4【P0 · 安全与权限收敛】：`implementation` 普通只读续聊意外关闭 `isSensitivePath` 敏感文件拦截

#### 1. 面试题
> “为了安全，我们把代码执行 Agent（`implementation`）的终态普通续聊降权为只读模式（`readOnlyFollowup = true`），禁用了写文件和执行命令。但渗透测试发现：降权之后，模型反而能用 `read_file` 读出工作区里的 `.env` 密钥文件，而原执行模式是读不到的！为什么‘降权’反而导致了‘提权’？”

#### 2. 真实现象与代码定位
- 源码位置：`packages/subagent/subagent-guardrails/src/capability-scope.ts`（`capabilityScope`）
- 复现用例：`brute-force-audit.test.mjs` → 暴力测试 7
- 问题代码：
```ts
const implementation = task.role === "implementation" && !readOnlyFollowup;
...
function readPath(requested?: string) {
  const resolved = resolvePath(workspace, requested, "read");
  if (revisionFile && resolved.full !== revisionFile.full) throw new Error("只能读取所选微调文件");
  if (implementation && isSensitivePath(resolved.full)) throw new Error("子任务不能读取敏感文件");
```
- 根因：同一个局部变量 `implementation` 既承担了“是否允许写/跑命令”（降权时应变为 `false`），又承担了“是否拦截敏感文件”（降权时绝不能变为 `false`）！再加上 `resolvePath()` 对工作区内部文件默认不拦截 `.env`（仅授权外部目录拦截），导致降权后防线直接出现洞口。

#### 3. 解决方案
1. **职责解耦**：把“是否允许执行写入”和“是否禁止读取敏感文件”拆成两个独立判断：
   ```ts
   const canImplement = task.role === "implementation" && !readOnlyFollowup;
   // 敏感文件隔离只取决于角色本身（甚至建议对所有子 Agent 角色统一拦截工作区内的敏感凭据文件）
   const blockSensitive = task.role === "implementation"; // 或直接对所有 subagent 一律禁止 isSensitivePath(resolved.full)
   ```
2. **统一原则**：在权限系统里，**降权（attenuation）必须是单调递减的**——子作用域允许的集合必须是父作用域的子集，绝不能出现 `attenuatedScope` 比原 `scope` 多出权限的情况。如果希望所有子 Agent 都不碰 `.env` / 私钥，直接去掉角色判断，统一 `if (isSensitivePath(resolved.full)) throw ...`（先确认没有现有测试需要子 Agent 读 `.env`）。

#### 4. 面试加分追问
- **追问**：权限设计中还有什么类似陷阱？
  **答**：布尔标志复用（一个 `isAdmin` / `isWriteMode` 同时控制正向能力和负向约束）。最佳实践是把 **Allow-list（能力开放）** 与 **Deny-list（安全红线）** 完全分开评估，且红线永远不随模式降级而跳过。

---

### Q5【P1 · 幻觉防线与正则边界】：`matchesMeasurement()` 单位前缀碰撞与连字符负数欺骗

#### 1. 面试题
> “为了防止 LLM 幻觉篡改数据，我们在子 Agent 验收层做了数值+单位回检：要求模型提交的 `value` 必须在引文 `quote` 中找到同一处数值和单位。结果测试发现，引文写的是 `接口平均延迟 200ms`，模型交 `200m`（200 米）居然过了；引文写 `版本 2026-05-12`，模型交 `-5` 也过了；引文写 `气温区间 10-20°C`，模型交 `-20°C` 也过了！正则出了什么问题，怎么改？”

#### 2. 真实现象与代码定位
- 源码位置：`packages/subagent/subagent-contract/src/result-contract.ts`（`matchesMeasurement`）
- 复现用例：`brute-force-audit.test.mjs` → 暴力测试 4
- 问题代码：
```ts
const numberPattern = "([-+]?\\d+(?:\\.\\d+)?)";
const unitPattern = "(°\\s*[CF]?|摄氏度|华氏度|度|%|mm|cm|km|m|kg|g)";
const readings = normalizeQuote(quote).matchAll(new RegExp(`${numberPattern}\\s*${unitPattern}?`, "gi"));
```
- 两个正则漏洞：
  1. **缺少右侧词边界**：`m` 和 `g` 后面没有 `(?![a-z])`，导致 `200ms` 匹配成 `200` + `m`，`50GB` 匹配成 `50` + `g`，`10min` 匹配成 `10` + `m`！
  2. **缺少左侧边界**：`[-+]?` 前面没有断言，导致 `2026-05-12` 里的 `-05`、`10-20°C` 里的 `-20°C`、`v1-2` 里的 `-2` 全部被当成合法负号切出来！

#### 3. 解决方案
1. **给数值左侧与英文单位右侧补齐严格边界**：
   - 数值左边界：使用负向后瞻 `(?<![\\d.])` 防止截断小数/长数字，且对符号 `[-+]` 额外要求前面不能紧挨数字或字母（例如 `(?<![\\p{L}\\p{N}.])`），这样 `10-20°C` 与 `2026-05-12` 中的 `-` 不会被当作负号，只有独立出现的 `-20°C`（如 `"最低 -20°C"`、`"(-5)"`、`":-5"`）才识别为负数。
   - 数值右边界（无单位时）：`(?![\\d.])`，防止从版本号 `1.2.3` 或小数 `12.345` 中误截。
   - 英文单位右边界：将 ASCII 字母单位拆出并加负向前瞻 `(?![a-z])`：
     ```ts
     const asciiUnit = "(?:mm|cm|km|kg|m|g)(?![a-z])";
     const symbolUnit = "(?:°\\s*[CF]?|摄氏度|华氏度|度|%)";
     const unitPattern = `(${symbolUnit}|${asciiUnit})`;
     ```
2. **补充数值与区间语义考量**：对于 `"10-20°C"`，正则仍能安全提取出正数 `10` 和 `20°C`（因为 `-` 不再被吞进 `-20`，`20°C` 作为正数正常匹配），而虚假负数 `"-20°C"` 会被精准拦截！

#### 4. 面试加分追问
- **追问**：为什么不能只靠“让另一个 LLM 复核”来代替程序正则验收？
  **答**：LLM 复核成本高、延迟大且存在同源幻觉；确定性规则验收（来源 ID 存在、引文子串归一化核对、数值单位绑定）是零延迟、零成本的硬底线，LLM 复核只适合做开放式的口径歧义裁决。两者是互补关系。

---

### Q6【P1 · 上下文压缩与预算】：小窗口下 `compactChildHistory()` 因裁剪器不匹配导致永久哑火

#### 1. 面试题
> “我们给子 Agent 做了独立的上下文压缩，触发条件是估算 token 超过窗口的 72%。在大窗口（128k）下工作正常，但切到小窗口模型（如 4096）跑 6 步长文件读取时，压缩一次都没触发过，日志里也没报错。排查思路是什么？怎么修复？”

#### 2. 真实现象与代码定位
- 源码位置：`packages/subagent/subagent-child/src/child-maintenance.ts`（`compactChildHistory`）、`packages/subagent/subagent-guardrails/src/context-boundary.ts`（`boundedContext`）
- 复现用例：`brute-force-audit.test.mjs` → 暴力测试 6
- 根因：
  - `compactChildHistory()` 把 `plan.part` 整段序列化进一条 `role: "user"` 消息（每条内容最多 `2,000` 字，4 步就是 8 条消息、上万字符）：
    ```ts
    const compactMessages: ChatMessage[] = [
      { role: "system", content: CHILD_COMPACTION_PROMPT },
      { role: "user", content: `任务目标：${contract.task}\n\n较早执行记录：\n${JSON.stringify(...)}` },
    ];
    const prepared = boundedContext(compactMessages, undefined, Math.min(window - 256, budget.inputRoom));
    const reserved = prepared.tokens <= window - 256 ? budget.reserve(prepared.tokens, ...) : null;
    if (!reserved) return false;
    ```
  - 然而 `boundedContext()` 的核心过滤条件是 `if (message.role !== "tool" ...) return [];`——**它根本不会裁剪 `role: "user"` 消息**！
  - 结果 `prepared.tokens` 原封不动地大于 `4096 - 256`，`reserved` 为 `null`，`compactChildHistory()` 静默 `return false`——**窗口越小、越需要压缩的时候，压缩反而越永远失效**！

#### 3. 解决方案
1. **按压缩输入预算主动装配转录文本**（与主 Agent `transcript(part, allowance)` 同源思路）：
   - 先算本次压缩请求真正可用的输入额度：`const inputLimit = Math.min(window - 512, budget.inputRoom - 512);`（预留系统提示和输出空间）。
   - 扣除 `CHILD_COMPACTION_PROMPT` 和任务目标后的剩余字符预算，按消息条数均分或保头尾截断（单条上限随 `allowance` 动态收紧，整体超出时优先保留证据编号头和头尾片段），确保 `estimateRequest(compactMessages) <= inputLimit`。
2. **输出预算同步兜底**：小窗口下 `maxOutputTokens` 按 `Math.min(1_024, Math.max(256, Math.floor(window / 4)))` 动态分配，避免单次压缩输入/输出互相挤爆窗口。

#### 4. 面试加分追问
- **追问**：压缩请求本身失败了该怎么处理？
  **答**：① 先保证压缩请求自身的输入严格有界、不会自爆窗口；② 允许有限降级（压缩失败回退到请求级证据节选 `boundedContext` + `read_evidence` 按编号回读），但需要把跳过原因记进 trace/日志，避免“静默失效永远发现不了”。

---

### Q7【P1 · Steering 与压缩保真】：子任务压缩把运行中 `【用户直接补充】` 折叠丢失

#### 1. 面试题
> “我们的子 Agent 支持运行中途接收用户实时补充消息（steering，以 `【用户直接补充】` 前缀注入对话）。后来加上了子任务轮内上下文压缩，发现只要压缩触发，用户在第 2 步发来的‘严禁修改旧字段’这类硬约束就可能凭空消失，模型第 5 步直接违背了用户要求。原因是什么？怎么修？”

#### 2. 真实现象与代码定位
- 源码位置：`packages/subagent/subagent-guardrails/src/context-boundary.ts`（`planChildCompaction`）、`packages/subagent/subagent-child/src/child-maintenance.ts`（`compactChildHistory`）
- 复现用例：`brute-force-audit.test.mjs` → 暴力测试 11
- 根因：
  - `sendMessage()` 注入的 `【用户直接补充】` 是作为普通 `role: "user"` 消息追加到 `messages` 里的（`subagent-child/src/child-runner.ts`）。
  - 后续触发 `planChildCompaction(messages, prefixCount)` 时，它机械地把 `[prefixCount, keepFrom)` 全部划入 `plan.part` 交给摘要模型折叠。
  - 一旦摘要模型漏写了这条补充（真实模型非常常见），原消息被 `messages.splice(...)` 替换掉，用户的实时硬约束就彻底消失了！对比主 Agent 的 `buildContext()`，主 Agent 是明确豁免 `m.feedback?.kind === "note"` 不被折叠的。

#### 3. 解决方案
1. **在 `planChildCompaction()` 中显式提取并保留所有用户补充**：
   ```ts
   const preservedGuidance = part.filter(
     (m) => m.role === "user" && m.content.startsWith("【用户直接补充】")
   );
   ```
2. **重建 `candidateMessages` 时钉在阶段工作态之后**：
   ```ts
   const candidateMessages = [...plan.prefix, stateMessage, ...preservedGuidance, ...plan.tail];
   ```
3. **边界控制**：运行中 `sendMessage` 本身已限流最多 20 条，可在极端长补充时对单条做有界截断或保留最近 N 条，确保既不丢约束，也不会反超压缩前 token 数。

#### 4. 面试加分追问
- **追问**：上下文工程中哪些信息“绝不能完全交给摘要模型自由发挥”？
  **答**：四类高权重锚点必须**确定性保留**而非仅靠摘要转述：① 原始系统与权限约束；② 用户最新显式补充 / `/任务要求`；③ 文件写入与验证状态的客观事实；④ 可回读的原始证据 ID 索引。

---

### Q8【P1 · 验证闭环与终态兜底】：`implementation` 改代码后硬抗 2 次提醒、0 次测试仍被标为 `completed`

#### 1. 面试题
> “为了防止写代码的子 Agent 改完文件不跑测试就交差，我们在循环里加了提醒：如果改过文件且存在可用测试工具但没跑测试，就发回一条提醒让它先测试，最多提醒 2 次防止死循环。结果遇到偷懒的模型，它连续无视 2 次提醒直接回复‘已完成’，系统最后竟然把任务状态标成了 `completed`！怎么补这个口子？”

#### 2. 真实现象与代码定位
- 源码位置：`packages/subagent/subagent-child/src/child-runner.ts`（步内提醒与终态兜底 `unverifiedEdit`）
- 复现用例：`brute-force-audit.test.mjs` → 暴力测试 13
- 根因：
  - 步内提醒（876 行）考虑了 3 种未验证情况：
    1. `executionFailed`（最近一次执行失败）
    2. `verification.length > 0 && lastCheckedChange < changes`（验证之后又改了文件）
    3. `changes > 0 && verification.length === 0 && hasRunner`（改过文件且有测试工具但从未验证）
  - 但循环结束后的**终态兜底**（650 行）只写了前 2 种，**漏掉了第 3 种**：
    ```ts
    if (status === "completed" && record.role === "implementation" && (executionFailed || (verification.length && lastCheckedChange < changes))) {
      status = "partial"; ...
    }
    ```
  - 所以只要模型硬抗完 2 次提醒（`verificationReminded === 2`），第 3 次直接跳出循环，终态判定放行成 `completed`！

#### 3. 解决方案
1. **让终态兜底与步内提醒保持完全一致的判定条件**：
   - 把 `const hasRunner = Boolean(scope.find("run_command") || scope.find("run_python"));` 提升到 `execute()` 外层（与 `changes`、`verification` 同级）。
   - 在 650 行补齐第 3 个分支（仅针对非 `followup`、非 `revision` 的 `implementation` 执行分支）：
     ```ts
     const unverifiedEdit = !followup && !scope.revisionPath && record.role === "implementation" &&
       changes > 0 && verification.length === 0 && hasRunner;
     if (status === "completed" && record.role === "implementation" &&
         (executionFailed || (verification.length && lastCheckedChange < changes) || unverifiedEdit)) {
       status = "partial";
       blocker = {
         code: "acceptance",
         detail: executionFailed ? "最近一次执行未通过，仍需修复或重新验证"
           : unverifiedEdit ? "已修改文件但尚未运行可用的测试或验证工具"
           : "测试之后还有文件改动，仍需重新验证",
       };
     }
     ```
2. **注意兼容无沙箱/纯写文件场景**：当 `hasRunner === false`（例如 `run_command`/`run_python` 未启用或未授权）时，`unverifiedEdit` 为 `false`，不会误伤只需生成文件的正常任务。

#### 4. 面试加分追问
- **追问**：为什么需要“步内提醒有上限 + 终态降级 `partial`”两层配合？
  **答**：只做无限提醒会导致死循环烧光预算；只做有限提醒不做终态降级会被偷懒模型骗过 `completed`。**有界纠偏 + 诚实降级（fail-honest）**才是可靠的 Agent Harness 闭环。

---

### Q9【P2 · 真实模型输出容错】：`readReviewDecision()` 不剥代码围栏，全链路不兼容 `<think>` 思考块

#### 1. 面试题
> “我们的子 Agent 在本地 Mock 模型下 100% 通过，一换上 DeepSeek-R1 / Claude 等真实模型，收尾复核和子任务压缩经常无故失败降级。日志里模型明明给出了正确的 JSON，只是外面包了 ```` ```json ... ``` ```` 或者前面带了一段 `<think>...</think>`。怎么系统性解决？”

#### 2. 真实现象与代码定位
- 源码位置：`packages/subagent/subagent-contract/src/result-contract.ts`（`unwrapJsonOutput`、`readReviewDecision`）、`packages/subagent/subagent-guardrails/src/context-boundary.ts`（`validateChildCompaction`）
- 复现用例：`brute-force-audit.test.mjs` → 暴力测试 5
- 根因：
  - 同一套代码里解析口径不统一：`readResultBody()` 和 `validateChildCompaction()` 剥了代码围栏，`readReviewDecision()` 直接裸调 `JSON.parse(text.trim())`；
  - 三个解析函数全都没有像主 Agent `packages/context-engine/src/summary.ts` 那样先剥离 `<think>[\s\S]*?</think>`。

#### 3. 解决方案
1. **抽象统一的严格清洗函数**（比如放在 `result-contract.ts` 或共享 helper 中）：
   ```ts
   export function unwrapJsonOutput(raw: string) {
     const withoutThink = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
     const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(withoutThink);
     return (fenced ? fenced[1] : withoutThink).trim();
   }
   ```
2. **`readResultBody()`、`readReviewDecision()`、`validateChildCompaction()` 全部复用 `unwrapJsonOutput()`**。
3. **坚持“容错包装、不放松内容校验”**：只剥离 `<think>` 和代码围栏外壳，里面的字段结构、枚举值（`accept | revise | stop`）、引文原文核对依然严格执行。

#### 4. 面试加分追问
- **追问**：如果模型在 JSON 前后还说了自然语言废话，要不要用正则暴力提取第一个 `{...}`？
  **答**：要谨慎。对 `review` 这种简单单层对象可以适度宽松，但对带引文和验收的复杂结构，如果全文出现多个 `{...}` 或截断残片，盲目截取容易解析出半截对象；优先剥 `<think>` 和明确代码围栏，并在提示词和模型侧 `response_format` 配合约束。

---

### Q10【P2 · 历史数据兼容与双口一致性】：旧版单文件检查点 `fileWrite` 未映射进 `writeAttempts`

#### 1. 面试题
> “数据库快照从单文件字段 `fileWrite` 升级成了多文件数组 `fileWrites`。我们在底层读取函数 `getInterruptedWrites()` 里很细心地写了兼容：`if (snapshot.fileWrites?.length) return snapshot.fileWrites; return snapshot.fileWrite ? [snapshot.fileWrite] : [];`。但对老数据测试时，核验依然被完全跳过了。为什么？”

#### 2. 真实现象与代码定位
- 源码位置：`packages/subagent/subagent-recovery/src/ownership-claim.ts`（`read`）、`apps/server/src/routes/api/sessions/[id]/agent/subagents/route.ts`
- 复现用例：`brute-force-audit.test.mjs` → 暴力测试 8
- 问题代码：
```ts
// ownership-claim.ts:89-100
const { ..., fileWrites } = JSON.parse(String(row.snapshot)) as Checkpoint;
...
writeAttempts: fileWrites?.map(({ path }) => path),
```
- 根因：`read()` 反序列化时漏解构了旧字段 `fileWrite`，导致老记录的 `task.writeAttempts` 是 `undefined`。而外层 `mayHaveWritten(task)`、`verifyWrites()`、`recoverTasks()`、`POST retryTaskId` 全都先用 `if (!task.writeAttempts?.length) return;` 短路了，**根本没走到写了兼容逻辑的 `getInterruptedWrites()`**！

#### 3. 解决方案
1. **在单一真相源 `read()` 中完成新旧字段归一化**：
   ```ts
   const { progress, evidence, messages, pendingMessages, unansweredMessages, interruptedFrom, fileWrite, fileWrites } = JSON.parse(String(row.snapshot)) as Checkpoint;
   const recordedWrites = fileWrites?.length ? fileWrites : fileWrite ? [fileWrite] : undefined;
   ...
   writeAttempts: recordedWrites?.map(({ path }) => path),
   ```
2. **数据演进铁律**：Schema 字段升级（单数变复数）时，**兼容映射必须放在最底层的反序列化/读模型出口（Single Source of Truth）**，而不是只在某个下游工具函数里补救，否则所有依赖读模型做短路判断的上游入口都会漏判。

---

## 附：顺带验证通过的 3 组高强度压测防线（面试可一并展示）

在面试中除了讲“找出了什么 Bug”，还可以强调**哪些硬核机制经受住了压测**：
1. **17 节点混合 DAG 并发压测**（测试 9）：12 个并行只读叶子 + 1 个失败上游级联阻塞下游 + 3 级串联接力写同一文件，终态精准、无 `running` / `activeWriteOwner` 内存泄漏。
2. **安全与鲁棒性模糊测试**（测试 10）：原型污染键（`__proto__` / `toString`）、非法浮点/无穷预算、Unicode NFKC 事实键碰撞（`A:1` vs `Ａ:1`）、50 节点 DAG 循环依赖、9 类恶意写路径穿越与敏感路径、emoji UTF-16 代理对复读截断、越界 `readEvidence` 与 `TokenBudget` 透支全部安全拦截。
3. **运行中消息洪峰限流**（测试 12）：并发灌入 30 条 `sendMessage`，精确接收前 20 条、后 10 条及收尾后稳定返回 409，检查点不损坏。


---

## 第二轮深水区暴力测试新增 9 道经典面试题（Q11–Q19）

> 复现套件：`packages/subagent/test/brute-force-round2.test.mjs`（9/9 复现并全部修复，全量回归 249/249 通过）
> 聚焦领域：**跨模块集成接缝、并发竞态、SQL 树状投影、多入口锁一致性、跨平台路径安全与看门狗心跳**

### 第二轮快速总览表

| 编号 | 级别 | 底层原理 / 考察方向 | 缺陷核心一句话 | 核心修复思路 |
| --- | --- | --- | --- | --- |
| Q11 | **P0** | 角色语义与并发共享读（Read-Share） | 两个并行 `implementation` 分支同读 `src/types.ts` 被 `DelegatedLookups` 互相拦截导致开发卡死 | `executeScopedTool` 按角色放行 `implementation` 的本地共享只读，去重仅约束调研/查证类角色 |
| Q12 | **P0** | 多入口互斥完整性（Complete Mediation） | 主对话 `file_op(delete/move)` 绕过 `trackParentWrite`，直接删掉子任务独占文件 | 将主循环写占位从 `WRITE_TOOLS` 扩展到 `file_op` 与 `archive`，并支持目录前缀冲突检测 |
| Q13 | **P0** | 规范化后再拦截（Canonicalize-then-Check） | Windows 反斜杠 `sub\.npmrc` 绕过 `split("/")` 黑名单，把含 Token 的 `.npmrc` 复制进沙箱 | 统一 `\` → `/` 归一化，并在 `readPath()` 解析出真实路径后对 `item.full` / `item.shown` 二次拦截 |
| Q14 | **P0** | 树状拓扑投影与防重复计费（DAG/Tree Aggregation） | 失败任务先续聊再恢复后，`listSubagentThreads` 分裂成 2 条线程并双倍累计 `T1` 的 token/步数 | 用递归 CTE 按根任务 `root_id` 分组取最新/活跃代表行，再从 `root_id` 向下汇总整棵尝试树 |
| Q15 | **P0** | 旁路分支可观测性一致性（Observability Parity） | 父轮委派的子任务走 `ctx.confirm` 时未登记 `pendingApprovals`，前端“待审批”红点恒为 `false` | `ctx.confirm` 分支同步登记/清理 `pendingApprovals`（按引用匹配防并发误删） |
| Q16 | **P1** | 协程心跳与看门狗防误杀（Liveness Heartbeat） | `reviewCandidate()` / `compactChildHistory()` 流式输出期间未喂狗，被 `idleTimeoutMs` 误杀 | 在内部流式循环收到非空白文本/推理片段时持续调用 `watchdog.progress()` |
| Q17 | **P1** | 展示元数据与权限路径解耦（Metadata Separation） | `grep` 省略 `path` 时把搜索模式 `../secret` 存进 `proof.source`，恢复时被 `scope.readPath` 误删合法证据 | `resultSource()` 对 `FILE_TOOLS` 统一记录实际搜索路径 `args.path ?? "."`，绝不拿 `pattern` 冒充路径 |
| Q18 | **P1** | 异步状态机竞态持久化（State Persistence across Interrupts） | `reviewCandidate()` 返回 `accept` 期间收到 `sendMessage`，`continue` 丢弃结论且 `reviewed=true` 导致强降 `partial` | 显式维护 `reviewAccepted` 状态位；`accept` 与 `revise` 结论在响应插话前先落状态，不再被吞 |
| Q19 | **P1** | 诚实降级与故障可诊断性（Fail-Honest & Diagnostics） | 子任务已有有效证据/写入，末步模型返回空串却直接记无原因 `failed` 并抹掉已有 `summary` | 空正文先置明确 `model` blocker，且按 `evidence.length || summary || writtenPaths.size` 保留为 `partial` |

---

### Q11【P0 · 并发读共享 vs 调研去重】：并行 `implementation` 分支同读共享头文件被 `DelegatedLookups` 互相拦截

- **面试题**：为了避免两个调研子 Agent 重复搜索同一个问题浪费成本，你加了同轮只读查询去重表 `DelegatedLookups`。后来接入了并行写代码角色 `implementation`（模块 A 改 `a.ts`，模块 B 改 `b.ts`，但两者都要读公共类型 `src/types.ts`），结果模块 B 一读 `types.ts` 就报“已有其他子任务负责同一查询”。为什么？怎么改？
- **源码与复现**：`packages/subagent/subagent-child/src/scoped-tool-executor.ts`（`executeScopedTool`）；`brute-force-round2.test.mjs` → 二轮暴力测试 1。
- **底层原理**：**读写锁语义（RWLock）与业务语义错配**。多个并行写代码分支读同一份公共上下文属于天然的 **共享只读（Shared Read）**，而 `DelegatedLookups` 原本针对的是 `research` 的“重复劳动防重”，并用 `factKey` 区分同一原文的不同事实。`implementation` 没有 `factKey`，导致共享读被降级成了互斥排他。
- **解决方案**：将 `role` 传入 `executeScopedTool`，对 `role === "implementation"` 放行本地共享读（不参与跨分支去重抢占）；`research`/`review`/`analysis` 仍保留原有去重策略。
- **进阶思考（加分项）**：更优演进是把 `DelegatedLookups` 从“拒绝第 2 个分支”升级为 **Read-Through 共享只读缓存**——第 1 个分支拉完结果直接缓存给第 2 个分支复用，既省外部调用又不报错打断模型。

---

### Q12【P0 · 多入口互斥完整性】：主对话 `file_op(delete/move)` 绕过 `trackParentWrite` 删除子任务独占文件

- **面试题**：你做了主循环和子任务的文件写冲突协调（`trackParentWrite`），用 `write_file` / `edit_file` 测过完全没问题。但为什么生产环境里子任务正在写 `src/owned.ts`，主循环还能把 `src/owned.ts` 甚至整个 `src/` 目录直接删掉？
- **源码与复现**：`packages/agent-loop/src/run.ts`、`packages/subagent/subagent-orchestration/src/write-lock.ts`（`WriteLockCoordinator`）；`brute-force-round2.test.mjs` → 二轮暴力测试 4。
- **底层原理**：安全工程中的 **完全中介原则（Complete Mediation）**——锁/访问控制如果只挂在部分写入口（`WRITE_TOOLS`），而漏掉其他能破坏同一资源的入口（`file_op` 删除/移动/复制、`archive` 解压覆盖）以及**父目录级联破坏**（删 `src/` 等于删 `src/owned.ts`），互斥不变式形同虚设。
- **解决方案**：在 `run.ts` `execTool()` 中把 `file_op`（`delete`/`move`/`copy`）和 `archive`（`extract`/`zip`）全部纳入 `trackParentWrite` 占位保护；并在 `SubagentOrchestrator.activeWriteOwner()` 中增加 `includeDescendants` 参数，删除/移动目录时连带检查目录下所有子任务独占路径。

---

### Q13【P0 · 规范化后再检查】：Windows 反斜杠 `sub\.npmrc` 绕过沙箱项目副本黑名单

- **面试题**：为了防止子任务沙箱偷读 `.git`、`.npmrc`、`.git-credentials`，你在复制项目副本前写了 `requested.split("/").some(p => reserved.has(p.toLowerCase()))`。在 Linux/macOS 下测试全过，为什么在 Windows 上传 `sub\.npmrc` 直接把含私服 Token 的 `.npmrc` 复制进了沙箱？
- **源码与复现**：`packages/tools/src/isolated-command-workspace.ts:12,70`；`brute-force-round2.test.mjs` → 二轮暴力测试 5。
- **底层原理**：安全校验铁律 **Canonicalize-then-Check（先规范化再检查）**。在原始用户输入字符串上按单一平台分隔符 `/` 做黑名单切分，必然被跨平台分隔符（`\`）、相对跳转或别名绕过。
- **解决方案**：先统一 `target.replace(/\\/g, "/").split("/")` 做预检，更关键的是在 `readPath(requested)` 解析出真实路径和规范 `item.shown` 后，再对 `item.full` 和 `item.shown` 执行一次强制黑名单 + `isSensitivePath` 二次拦截。

---

### Q14【P0 · 树状拓扑投影与指标去重】：`followup` + `retry` 分叉后线程列表分裂且双倍统计开销

- **面试题**：在修完“续聊与重试共用去重键”之后，同一个失败任务 `T1` 现在可以同时拥有一个续聊子节点 `T2` 和一个恢复重试子节点 `T3`。但前端线程列表突然多出了一条重复线程，而且 `T1` 消耗的 token 和步数被统计了两遍！SQL 投影出了什么问题？
- **源码与复现**：`packages/subagent/subagent-recovery/src/ownership-claim.ts`（`listSubagentThreads`、`threadAttemptsByRoot`）；`brute-force-round2.test.mjs` → 二轮暴力测试 2。
- **底层原理**：**数据结构从链（Linked List）演进成树（Tree）时，依赖“叶子数量 = 实例数量”的查询必然失效**。原来 `NOT EXISTS (next.retry_of = t.id)` 默认每条线程是一条单链（只有一个叶子）；分叉后一棵树有两个叶子，叶子回溯祖先的 CTE 会把公共祖先 `T1` 重复聚合两遍。
- **解决方案**：改用递归 CTE 先为每条记录找到其根任务 `root_id`（`retry_of IS NULL` 的祖先），用窗口函数 `ROW_NUMBER() OVER (PARTITION BY root_id ORDER BY active_first, created_at DESC, id DESC)` 保证**每棵树只投影 1 行代表记录**；统计指标则从 `root_id` 向下遍历整棵树，所有节点仅计入一次。

---

### Q15【P0 · 旁路分支可观测性一致】：父轮委派子任务等待审批时前端“待审批”红点全盲

- **面试题**：前端线程列表里有一个 `awaitingApproval` 状态灯，用独立子任务接口测过完全正常；为什么主对话 `delegate_tasks` 派出的子任务卡在等待用户审批时，列表里永远显示 `awaitingApproval: false`？
- **源码与复现**：`packages/subagent/subagent-child/src/child-runner.ts`（`confirm` 审批登记）、`packages/subagent/subagent-orchestration/src/orchestrator.ts`（`pendingApproval`）；`brute-force-round2.test.mjs` → 二轮暴力测试 3。
- **底层原理**：**双路径旁路（Dual-Path Drift）导致的可观测性缺口**。独立任务走内置 `requestOperationApproval`，在 `opened/closed` 回调里维护了 `pendingApprovals` Map；父轮委派任务走注入的 `ctx.confirm` 旁路直接 `return`，漏掉了同一套状态登记。
- **解决方案**：在 `ctx.confirm` 分支外围同样用 `try / finally` 维护 `this.pendingApprovals.set(id, pendingNotice)`，并在 `finally` 中按引用比对清理（避免并行审批互相误删）。

---

### Q16【P1 · 协程心跳与看门狗】：压缩与收尾复核持续流式输出时被空闲看门狗误杀

- **面试题**：子任务有 `TaskWatchdog` 检测 `idleTimeoutMs` 防模型卡死。为什么在配置较短空闲时限或长文本复核/压缩时，模型明明正在源源不断地流式吐 token，子任务却报 `idle-timeout` 死了？
- **源码与复现**：`packages/subagent/subagent-child/src/child-maintenance.ts`（`compactChildHistory`、`reviewCandidate`）；`brute-force-round2.test.mjs` → 二轮暴力测试 6。
- **底层原理**：**活性探测（Liveness Heartbeat）必须覆盖所有长耗时子协程**。主循环流式消费时每收到非空白片段都调用 `advance()` 喂狗，但 `compactChildHistory()` 与 `reviewCandidate()` 这两个内部子流只读 chunk 不喂狗，在看门狗眼里等同于“死寂无响应”。
- **解决方案**：在 `compactChildHistory()` 与 `reviewCandidate()` 启动时及收到非空白 `text` / `reasoning` chunk 时持续调用 `watchdog.progress()`——既保护正常流式输出不被误杀，又在真正卡死时仍保留超时兜底。

---

### Q17【P1 · 展示元数据与权限路径解耦】：`grep` 证据恢复时因 `proof.source` 存了搜索模式被误删

- **面试题**：子任务在 `paths: ["."]` 下调用 `grep({ pattern: "../secret" })` 查到了证据 `E1.1`，随后中断并恢复。为什么恢复后检查点里的 `availableEvidenceIds` 变成了空的，明明权限范围一点都没变？
- **源码与复现**：`packages/subagent/subagent-child/src/child-runner.ts`（历史证据复检）、`packages/subagent/subagent-child/src/scoped-tool-executor.ts`（`resultSource`）；`brute-force-round2.test.mjs` → 二轮暴力测试 7。
- **底层原理**：**把“UI 展示字段”当成“安全校验输入”的语义混用**。`resultSource()` 在没传 `path` 时兜底存了 `args.pattern`（`"../secret"`）给界面展示；恢复阶段 `FILE_TOOLS.has(proof.tool)` 却把 `proof.source` 原样喂给 `scope.readPath()` 做路径越界检查，结果把搜索关键字当成路径穿越直接抛错丢弃证据。
- **解决方案**：`resultSource()` 对 `FILE_TOOLS`（`grep`/`glob`/`list_files` 等）严格只记录真实文件/目录路径 `args.path ?? "."`，绝不混入搜索模式 `pattern`，既保住合法证据复用，又维持恢复时的严格目录范围校验。

---

### Q18【P1 · 异步竞态与状态持久化】：`reviewCandidate` 返回 `accept` 时恰逢 `sendMessage`，结论被丢弃强降 `partial`

- **面试题**：收尾复核模型刚刚返回 `{"action":"accept"}`，同一毫秒用户发来一条 `sendMessage` 插话。子任务去回复用户插话后，下一步居然被强制降级成 `partial`（报“证据歧义尚未解决”）！怎么回事？
- **源码与复现**：`packages/subagent/subagent-child/src/child-runner.ts`（`runSteps` 收尾复核与 `reviewAccepted`）；`brute-force-round2.test.mjs` → 二轮暴力测试 8。
- **底层原理**：**异步等待后的多条件分支顺序错误（Race Condition on Ephemeral State）**。代码在 `await reviewCandidate()` 之后先判 `if (chat.pending.length) continue;`，直接把刚拿到的局部变量 `decision` 扔进了垃圾桶，同时外部标志 `reviewed` 却已被置成 `true`——下一轮既不知道已经 `accept`，又不被允许重新 `review`，落入死胡同。
- **解决方案**：引入持久化状态位 `reviewAccepted`；先处理 `decision`（`accept` 先置 `reviewAccepted = true`，`revise` 先把补证要求写入 `messages`），再决定是否因为 `chat.pending` 继续下一轮；外层入口改为 `if (!concern || reviewAccepted) return "completed"`。

---

### Q19【P1 · 诚实降级与可诊断性】：已有有效证据时末步模型返回空正文，直接无原因记 `failed`

- **面试题**：子任务前几步已经读到有效证据（甚至写完了文件），最后一步模型偶发返回纯空白字符串（`finishReason: "stop"`）。系统直接标成 `status: "failed"` 且 `blockers: []`，这有什么问题？
- **源码与复现**：`packages/subagent/subagent-child/src/child-runner.ts`（`runSteps` 末步空正文分支）；`brute-force-round2.test.mjs` → 二轮暴力测试 9。
- **底层原理**：**终态状态机一致性与可诊断性**。异常、超时、截断路径都会保留已有进展（有证据/写入则判 `partial`）并写明 `blocker`；唯独空正文路径直接覆盖 `summary = ""` 且无 blocker 返回 `failed`，导致父 Agent 误以为“一无所获”并看不到失败根因。
- **解决方案**：在覆盖 `summary` 前先检测 `!text.trim()`，写入明确 `blocker = { code: "model", detail: "模型在收尾阶段返回了空内容" }`，并按 `evidence.length || summary || writtenPaths.size ? "partial" : "failed"` 一致结算。


---

## 第三轮深水区暴力测试新增面试题（Q20–Q28，2026-12-01）

> 复现套件：`packages/subagent/test/brute-force-round3.test.mjs`（8 组运行时对抗测试 + 1 处 UI 状态审计，已全部修复并通过 257/257 全量回归）

| 编号 | 级别 | 考察方向 | 缺陷核心一句话 | 核心修复思路 |
| --- | --- | --- | --- | --- |
| Q20 | **P0** | 端到端动作句柄闭环 | 父轮委派子任务等待审批时，`pendingApproval.approvalId` 为拼接假 ID，子线程点“允许”调 `answerApproval` 恒 404 | `ResearchContext.confirm` 增加 `onPending` 回调，由 `run.ts` 透传 `requestOperationApproval` 生成的真实 UUID |
| Q21 | **P0** | 树状状态一致性 | 失败任务续聊分叉 `T2` 后被用户暂停，`recover_subagent_tasks` 只看旧链末 `T1` 导致忽略暂停强行恢复 | `ownership-claim.ts` 新增 `threadHead()` 与 `isTaskExplicitlyPaused()`，同时检查原重试链末与线程代表尝试的显式 `chat_active = 0` |
| Q22 | **P0** | 跨入口策略一致与三态语义 | 显式暂停的任务可被 `POST { retryTaskId }` 绕过；同时修复时若误把 `chat_active IS NULL` 当暂停会误杀中断恢复 | 严格区分 SQLite `chat_active` 三态：`0`（用户显式暂停）拦截全部续聊/恢复/独立重试，`NULL`（中断/取消）仍允许受控恢复与重试，`1` 全部放行 |
| Q23 | **P0** | 全角色零信任防线 | `research` / `review` / `analysis` 只读子 Agent 绕过 `isSensitivePath`，在 `paths: ["."]` 下可直接 `read_file` 读出 `.env` 与 `id_rsa` | `capabilityScope.readPath()` 移除 `blockSensitive` 角色限制，全角色统一拦截 `isSensitivePath` |
| Q24 | **P1** | DAG 预检与执行期同构 | 上游 `A` 因外部改盘不可恢复时，`recover_subagent_tasks({})` 预检仍把下游 `B` 标为 `canRecover: true` | 在预检阶段加入带记忆化和环保护的 `canRecoverTransitive()`，沿 `dependencyIds` 向上传递不可恢复状态 |
| Q25 | **P1** | 并发锁双向对称 | 主循环对目录 `src` 持 `includeDescendants` 写占位期间，`checkWrites()` 仅精确查键放行了子任务写 `src/app.ts` | `parentWrites` 升级为 `{ exact, tree }` 计数结构，`hasParentWriteConflict()` 双向校验精确路径与祖先目录 `tree > 0` |
| Q26 | **P1** | 锁粒度与真实执行一致 | 主循环 `archive({ action: "unzip", path: "uploads/pack.zip" })` 省略 `to` 时误锁 `"."`，误拦无冲突子任务 | `run.ts` 复用 `archive.ts:77` 口径，解压默认目标推导为 `path.replace(/\.zip$/i, "")` |
| Q27 | **P1** | 树状分叉并发防篡改 | 线程分叉产生新代表尝试 `T3` 后，`setSubagentChatActive()` 仍允许旧标签页改写已过期分叉节点 `T2` | 废弃单链叶子条件 `NOT EXISTS (next.retry_of = t.id)`，改用 `threadHead()` 校验 `head.id === id` |
| Q28 | **P1** | 前端乐观合并状态保真 | `SubagentConversation.tsx` 点“恢复对话”后覆写 `task` 只保留 `revisionVerification`，丢失 `writeVerifications` 致重试按钮消失 | `setChatActive(true)` 同步保留 `writeVerifications: current?.writeVerifications`，并将 `canRetryInThread` 与暂停语义对齐 |

---

### Q20【P0 · 端到端动作句柄闭环】：父轮委派子任务 `pendingApproval.approvalId` 为假 ID，前端放行恒 404

- **面试题**：第二轮修完“父轮委派任务可见 `pendingApproval`”后，为什么用户在子线程弹窗里点“允许”按钮还是报 404，子任务一直卡死？
- **源码与复现**：`packages/subagent/subagent-child/src/child-runner.ts`、`packages/subagent/subagent-recovery/src/runtime-types.ts`、`packages/agent-loop/src/run.ts`；`brute-force-round3.test.mjs` → 三轮暴力测试 1。
- **底层原理**：**Action Handle（动作句柄）的跨层身份错配**。`child-runner.ts` 自己拼了 `${taskId}:${call.id}` 放进 `pendingApprovals`，但真正把 Promise `resolve` 注册进内存 Map（`approvals.ts`）的是父轮 `requestOperationApproval()`，它生成的是 `crypto.randomUUID()`。只测“对象非空”测不出句柄脱节，必须做“透出句柄 → 调 `answerApproval` 放行 → 任务落终态”的端到端闭环测试。
- **解决方案**：给 `ResearchContext.confirm` 增加可选第 5 参数 `onPending?: (notice: ApprovalNotice | undefined) => void`；`run.ts` 在 `requestOperationApproval` 的 `opened`/`closed` 回调里把真实 `ApprovalNotice`（含真实 UUID）回传给 `child-runner.ts` 更新 `pendingApprovals`；未实现 `onPending` 的测试替身仍保留兜底占位。

---

### Q21 & Q22【P0 · 树状暂停一致性与 SQLite 三态语义】：续聊分叉暂停失效、独立重试绕过暂停，以及 `NULL` vs `0` 误杀陷阱

- **面试题**：失败任务 `T1` 续聊出 `T2` 后用户在界面点了暂停；同时系统支持独立重试 `POST /subagents { retryTaskId }`。为什么 `recover_subagent_tasks` 和独立重试都绕过了暂停？更进一步，修复时如果直接写 `if (!prior.chatActive) throw 409`，为什么反而把所有正常的中断恢复全打挂了？
- **源码与复现**：`packages/subagent/subagent-recovery/src/ownership-claim.ts`、`packages/subagent/subagent-orchestration/src/orchestrator.ts`；`brute-force-round3.test.mjs` → 三轮暴力测试 2、3；回测捕获见 `brute-force-audit.test.mjs` 测试 1、3。
- **底层原理**：两个经典系统设计原则叠加：
  1. **树状模型读写口径一致**：`listSubagentThreads()` 已按根任务 `root_id` 选代表节点（`T2`），暂停态检查也必须沿 `threadHead()` 覆盖代表节点。
  2. **三态字段（Nullable Boolean）不可坍缩为二态**：`subagent_tasks.chat_active` 在库里有 `0`（用户显式暂停）、`1`（用户显式恢复）、`NULL`（从未操作）三种状态。`read()` 把 `cancelled/interrupted + NULL` 映射为 `chatActive = false`，只是为了让 UI 输入框提示先点“恢复对话”再发自由续聊；如果恢复/重试也去判断 `!prior.chatActive`，就会把“进程崩了但用户从未暂停（`NULL`）”误判成“用户显式暂停（`0`）”，导致受控恢复全线瘫痪。
- **解决方案**：抽出 `isTaskExplicitlyPaused(owner, id)` 精确检查当前节点及 `threadHead()` 在 DB 中是否为显式 `chat_active = 0`；`followup` 继续要求 `prior.chatActive`，而 `!followup`（`recover_subagent_tasks` 与 `POST retryTaskId`）统一校验 `!isTaskExplicitlyPaused(ctx, prior.id)`；前端 `canRetryInThread` 使用 `task.chatActive || task.status === "interrupted"`。

---

### Q23【P0 · 全角色零信任边界】：只读子 Agent 在 `paths: ["."]` 下用 `read_file` 读出 `.env` 与私钥

- **面试题**：`implementation` 分支已经禁止读取 `.env` 与 `id_rsa`，`grep`/`glob` 也跳过了敏感路径。为什么把角色换成 `research` / `review` / `analysis` 后，模型调一次 `read_file(".env")` 就能把工作区密钥整份读进 Prompt？
- **源码与复现**：`packages/subagent/subagent-guardrails/src/capability-scope.ts`；`brute-force-round3.test.mjs` → 三轮暴力测试 4。
- **底层原理**：**安全不变量不能按角色“只防最危险的那个”**。此前 `capabilityScope()` 仅在 `task.role === "implementation"` 时启用 `isSensitivePath` 检查，形成了典型的“木桶短板”：主 Agent 委派 `research` 调研仓库时默认放开 `paths: ["."]`，提示词注入或误判即可通过只读子 Agent 渗出敏感凭据。
- **解决方案**：移除 `blockSensitive` 的角色分支，在 `capabilityScope().readPath()` 中对全部子 Agent 角色（`research` / `review` / `analysis` / `implementation` / `revision` / `followup`）无条件拦截 `isSensitivePath(resolved.full)`。

---

### Q24【P1 · DAG 预检传递闭包】：上游 `A` 不可恢复时，预检接口仍对下游 `B` 撒谎 `canRecover: true`

- **面试题**：DAG 任务 `A → B` 中断，用户在外部手工修改了 `A` 写过的文件。为什么父 Agent 调用 `recover_subagent_tasks({})` 查看列表时，看到 `A.canRecover = false`，却看到 `B.canRecover = true`，选了 `B` 去恢复又直接撞 409？
- **源码与复现**：`packages/subagent/subagent-orchestration/src/tool-adapter.ts`（`runSubagentTool` → `canRecoverTransitive`）；`brute-force-round3.test.mjs` → 三轮暴力测试 5。
- **底层原理**：**预检（Dry-run / Inspect）必须与执行期（Commit）保持语义同构**。执行期 `recoverTasks()` 会沿 `dependencyIds` 递归校验上游（`dependencyIssue(dep)` 为真则要求上游一起可恢复），但预检只算了本节点局部的 `recoverable()`，导致主 Agent 被错误元数据误导、浪费整轮推理并触发 409 报错。
- **解决方案**：在 `recover_subagent_tasks({})` 预检中实现带缓存与 `visiting` 环检测的 `canRecoverTransitive(id)`：若某上游 `dependencyIssue(dep.latest)` 为真且上游不可传递恢复，则同步将下游标为 `canRecover: false`。

---

### Q25 & Q26【P1 · 双向对称目录锁与精确锁粒度】：主循环目录占位漏拦子任务 + 解压省略 `to` 误锁整个工作区

- **面试题**：主循环与子任务通过 `SubagentOrchestrator` 做文件写入冲突协调。为什么出现了一边漏拦（主循环删/移 `src` 目录时子任务仍获准写 `src/app.ts`）、一边误拦（主循环解压 `uploads/pack.zip` 省略 `to` 时被写 `src/owned.ts` 的子任务拦住）？
- **源码与复现**：`packages/subagent/subagent-orchestration/src/write-lock.ts`、`packages/agent-loop/src/run.ts`；`brute-force-round3.test.mjs` → 三轮暴力测试 6、7。
- **底层原理**：
  1. **并发锁必须双向对称**：`activeWriteOwner`（主检查子）处理了目录级联，但 `checkWrites`（子检查主）只查了 `activeParent.has(k)` 精确键，导致目录级占位单向失效。
  2. **锁目标推导必须与工具真实落盘路径同源**：`archive.ts:77` 在 `unzip` 省略 `to` 时实际解压到 `src.shown.replace(/\.zip$/i, "")`，而 `run.ts` 粗暴回退锁了 `"."`（带 `includeDescendants: true`），把整棵工作区树全锁死。
- **解决方案**：将 `parentWrites` 升级为 `Map<string, { exact: number; tree: number }>`，新增 `hasParentWriteConflict(owner, filePath)` 同时检测精确键与祖先目录 `tree > 0`；在 `run.ts` 中对齐 `archive.ts` 的默认目标推导（`unzip` 去掉 `.zip` 后缀，`zip` 补默认 `.zip` 路径）。

---

### Q27 & Q28【P1 · 分叉防篡改与前端乐观合并保真】：过期分叉节点被旧标签页改写 + 恢复对话后丢失 `writeVerifications`

- **面试题**：1) 线程 `T1` 分叉出 `T2(followup)` 后又恢复出新代表 `T3(retry)`，旧标签页拿着 `T2.id` 调暂停/恢复接口为什么居然返回 200 改了库？2) 用户在带多文件核验的 `implementation` 线程点“恢复对话”，为什么页面上的“恢复任务”按钮瞬间消失？
- **源码与复现**：`packages/subagent/subagent-recovery/src/ownership-claim.ts`、`packages/ui/src/components/SubagentConversation.tsx`；`brute-force-round3.test.mjs` → 三轮暴力测试 8。
- **底层原理**：
  1. `setSubagentChatActive()` 仍用 `NOT EXISTS (next.retry_of = t.id)` 判断“最新节点”，在树状分叉后多个叶子都会满足该条件；必须统一改用 `threadHead()` 与 `listSubagentThreads()` 对齐。
  2. `PATCH /subagents` 返回的 `task` 不重算昂贵的磁盘哈希 `writeVerifications`，前端 `setTask` 乐观合并时只保留了旧字段 `revisionVerification` 而漏掉了新字段 `writeVerifications`，导致依赖该字段的 `writesSafe` 瞬间变 `false`。
- **解决方案**：`setSubagentChatActive()` 先查 `threadHead(owner, id)` 且要求 `head.id === id` 才允许更新；`SubagentConversation.tsx` 在 `setChatActive(true)` 中同步保留 `writeVerifications: current?.writeVerifications`。

## 第四轮缺陷修复与验收（2026-12-02）

在 `feat/subagent-recovery` 上用 `packages/subagent/test/brute-force-round4.test.mjs` 验收。修复前 8 项均复现，修复后 8 项全部通过。

| 用例 | 已实施的修复 | 受控验收 |
| --- | --- | --- |
| 1 · 同毫秒代表节点 | 线程列表与代表查询共用活跃状态、时间、深度、UUID 的排序 | 选中 `T2` 并暂停成功，旧 `T1` 无法修改线程状态 |
| 2 · 旧页面续聊 | 登记前查询线程的显式暂停状态 | 使用祖先 ID 新建续聊收到 409 |
| 3 · `blocked` 写入核验 | 资格判定、检查点读取和指纹核验共用可恢复终态 | 按已保存哈希得到 `matches-expected` |
| 4 · 结算保留落盘结果 | 执行异常的降级分支合用部分结果判定 | 继承已落盘文件后遇模型拒答仍结为 `partial` |
| 5 · 只声明 `writePaths` 的续聊 | 原精确目标随子线程持久化为只读范围 | 连续两轮能读原文件，写入及执行工具不可用，邻近文件被拒绝 |
| 6 · 凭据隔离 | 受限读取、微调和命令项目副本共用凭据判定 | 四类凭据路径的受限读取与微调均被拒绝 |
| 7 · 写锁路径别名 | 冲突查询和占位共享规范化路径键 | 同一文件与目录的等价表示命中写锁 |
| 8 · 同线程并发 | 新尝试登记前检查当前代表的排队或运行状态 | 运行中的线程拒绝旧页面续聊和独立重试 |
