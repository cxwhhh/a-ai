---
title: 思考摘要（CoT 压缩）初版架构与参考（2026-12-29 历史档案）
domain: agent-loop
kind: history
status: superseded
truth_source: false
superseded_by: docs/domains/agent-loop/SPEC.md
packages: [packages/llm, packages/agent-loop, packages/conversation-trace]
updated: 2026-12-29
---

# 思考摘要（Thinking Summary / CoT 压缩）架构与接口参考

> 日期：2026-12-29 · 所属分支：`a-ai-main`（本体）
> 本篇由原 `docs/architecture/reasoning-summary.md` 与 `docs/reference/reasoning-summary.md` 于 2026-12-29 重构整合（内含四层渐进识别 Mermaid 流程图、数据字典、函数与测试索引）。
> 注：同日后续将思考摘要重构为「思考中零调用 + 结束后单次异步 120 字摘要」的逐文件明细见 [更新日志](../journal/更新日志/2026-12.md)。

> 对应源码状态：已实现（2026-12-29，覆盖普通对话、项目主控台、派发子 Agent / 工作线程及控制台独立线程）。

## 一、核心目标与三层解耦不变式

不同大模型的思考输出语义并不一致：DeepSeek 等模型在 `delta.reasoning_content` 中返回数千字的完整原始思维链（Raw CoT），而 Claude（`display: "summarized"`）与 OpenAI Responses（`reasoning_summary_text.delta`）返回的是服务端已提炼的思考摘要。

系统通过三层数据解耦保证「**原文回传模型、摘要展示给用户、双份落盘审计**」：

1. **协议回传通道（模型）**：`StoredMessage.reasoning` 保持原语义不变，始终存储上游返回的完整思考正文。DeepSeek 思考模式 + 工具调用时同轮原样回传 `reasoning_content`（并修复了此前 `subagent-child/src/child-runner.ts` 在 `messages.push` 中遗漏 `reasoning` 的缺陷）；跨轮后仍由 `context.ts` / `context-boundary.ts` 统一剥离。
2. **用户展示通道（UI）**：主对话（`ChatPane -> Trace`）与独立线程（`SubagentConversation -> ChatPane -> Trace`）共用 `displayReasoning(message)`，优先渲染 `reasoningSummary`，`raw` 流尚未产出首条摘要时仅展示「正在提炼思考要点…」占位提示。
3. **存储与审计通道（SQLite / Trace）**：`messages.data` JSON 与 `conversation_trace_entries` 同步留存 `reasoning`（原文）、`reasoningSummary`（摘要）、`reasoningFormat`、`reasoningSummarySource`，零 SQLite 表结构迁移，旧数据完全兼容。

## 二、四层渐进识别（防止对摘要模型二次压缩）

```mermaid
flowchart TD
  IN["模型思考流 (chunk.delta)"]
  L0["L0 模型级覆写 (ModelEntry.reasoningMode)"]
  L1["L1 协议与扩展字段 (Responses / Anthropic / reasoning_details)"]
  L2["L2 模型 ID 族谱映射 (inferModelReasoningFormat)"]
  L3["L3 运行时特征判定与缓存 (classifyReasoningText)"]
  DEC{"判定结果"}
  SUM["单飞增量摘要管道 (raw 且 >= 360 字)"]
  PASS["直通透传 (summary 或短思考)"]
  UI["前端对话流：仅展示摘要"]
  DB["SQLite / Trace：原文 + 摘要双份留存"]
  REPLAY["同轮协议回传：完整原文"]

  IN --> L0
  IN -.-> REPLAY
  L0 -->|auto| L1
  L0 -->|强制指定| DEC
  L1 -->|确定| DEC
  L1 -->|不确定| L2
  L2 -->|命中| DEC
  L2 -->|未知别名| L3
  L3 --> DEC
  DEC -->|raw 且超阈值| SUM
  DEC -->|summary 或短思考| PASS
  SUM --> UI
  PASS --> UI
  SUM -.-> DB
  PASS -.-> DB
```

- **L0（显式锁定）**：用户在连接高级选项中为单模型锁定 `raw` / `summary`，解决第三方中转魔改或无规律别名。
- **L1（协议与字段级）**：`OpenAIResponsesProvider`、`AnthropicProvider`、`MockProvider` 固定标注 `format: "summary"`；`OpenAICompatibleProvider` 解析第三方聚合网关（如 OpenRouter）的 `delta.reasoning_details[].type`（`reasoning.summary` vs `reasoning.text`）。
- **L2（模型 ID 族谱）**：针对 OpenCode 等单连接多模型聚合订阅，按 `modelId` 映射已知 `summary` 系（OpenAI `o1/o3/o4/gpt-5+/codex`、Gemini `2.5/3`、Claude `4+/5+`）与 `raw` 系（DeepSeek、Qwen3/QwQ、Kimi 思考、GLM 思考、MiniMax-M1、Ollama/vLLM）。
- **L3（运行时兜底与缓存）**：对未命中的未知别名先缓冲 `400` 字；若单步总长低于 `360` 字免压直出；否则结合第一人称回溯/试错词密度与 Markdown 加粗小标题结构打分判定，并写入上限 256 的进程内缓存（按 `connectionId:model` 隔离）。

## 三、单飞增量精炼与并发防死锁

1. **Append-only 增量提示词**：每次仅发送 `<existing_summary>`（截尾 1200 字）与 `<new_reasoning_chunk>`（封顶 4000 字），要求输出 1 条新增要点（`**短标题**：1-2 句进展/决策`）或 `NONE`，避免整段重写闪烁与输入 token 滚雪球。
2. **单飞队列 + 双阈值节流**：同一时刻最多 1 个摘要请求在途；新增原文 `>= 550` 字，或 `>= 240` 字且距上次触发 `>= 1800ms` 触发；`raw` 首个非空分片到达即通知 UI 进入占位态（短思考完成后由 `passthrough` 自动切回原文）。非思考小模型使用 `maxOutputTokens = 256`，开启思考（如 `low`）的小模型动态放宽至 `1024`。
3. **过滤小模型自身思考**：当用户为强制推理小模型选择 `low` 档时，摘要器只收集 `chunk.type === "text"`，严格忽略 `chunk.type === "reasoning"`，防止摘要小模型的草稿混入展示摘要。
4. **并发防死锁与异构隔离**：
   - `getReasoningSummaryProvider(settings)` 构造的摘要 `LLMProvider` 独立于 `task-scheduler.ts` 的 `ChildCapacity.bind` 并发池，即使 4–5 个并行工作线程共享 `maxConcurrency = 1` 的同一连接也不会互相死锁。
   - 每个子线程独立读取自身 `ctx.provider.requestOptions(...)` 的 `reasoningFormat` 与 `cacheKey`，主控用 Claude、子线程用 DeepSeek（或反向）时互不干扰。
5. **故障降级、取消传播与晚到隔离**：摘要请求绑定主流程 `AbortSignal` 与步级 `stepAbort`；单次超时 `12s`、步末收尾等待上限 `3.5s`、连续失败 2 次自动降级；`finish()` 收尾前统一置位 `settled = true` 并中止在途请求，防止超时降级后的晚到响应反向污染已定稿消息。无可用模型或超时报错时调用 `extractLocalReasoningSummary` 输出本地抽取摘要（标记 `source: "heuristic"`），绝不阻塞或中断主 Agent 与子线程执行。

## 四、控制流入口覆盖

| 入口 | 文件 | 注入方式 |
| --- | --- | --- |
| 普通对话 / 项目主控台 | `packages/application/chat/src/index.ts` | 构造 `reasoningSummary` 传入 `runAgent` |
| 主控台派发子 Agent / 工作线程 | `packages/agent-loop/src/run.ts` | `executeDelegation` 原样透传 `reasoningSummary` 进 `ResearchContext` |
| 控制台手动新建 / 续聊 / 重试线程 | `apps/server/src/routes/api/sessions/[id]/agent/subagents/route.ts` | 构造 `reasoningSummary` 注入 `context` |

---

## 五、接口参考、数据字典、函数与测试索引

> 对应范围：`packages/protocol/src/lib/reasoning.ts`、`settings.ts`、`shared.ts`、`packages/llm/src/reasoning-summary.ts`、`packages/llm/src/index.ts`、`packages/llm/src/providers/*`、`packages/agent-loop/src/run.ts`、`packages/subagent/subagent-child/src/child-runner.ts`、`packages/conversation-trace/src/*`、`packages/application/{chat,usage}/src/*`、`apps/server/src/routes/api/sessions/[id]/agent/subagents/route.ts`、`apps/server/src/routes/api/usage/route.ts`、`packages/ui/src/components/{workspace,trace,settings}/*`。
> 源码事实源：当前工作区 TypeScript 源码。

### 一、数据字典

#### 1.1 `ReasoningFormat` / `ReasoningMode` / `ReasoningSummarySource`

定义位置：`packages/protocol/src/lib/reasoning.ts`

| 类型 | 取值 | 含义 | 持久化/传输 |
| --- | --- | --- | --- |
| `ReasoningFormat` | `"raw" \| "summary"` | 上游思考流的真实语义形态：`raw` 为完整原始思维链（如 DeepSeek、Qwen3/QwQ），`summary` 为服务端已压缩摘要（如 OpenAI Responses、Claude） | 随 `StoredMessage.reasoningFormat` 与 `TracePreview` / `RequestResponse` 落盘，并通过 SSE 下发前端 |
| `ReasoningMode` | `"auto" \| "raw" \| "summary"` | L0 模型级显式覆写配置；`"auto"` 走四层自动识别 | 存于 `ModelEntry.reasoningMode`（`"auto"` 时省略） |
| `ReasoningSummarySource` | `"model" \| "heuristic" \| "passthrough"` | 最终展示摘要来源：专用小模型提炼 / 本地抽取降级 / 免压或原生直通透传 | 随 `StoredMessage.reasoningSummarySource` 与 `RequestResponse` 落盘 |
| `ReasoningSummaryEffort` | `"disabled" \| ReasoningEffort` | 专用摘要小模型的思考档位；`"disabled"` 表示关闭小模型自身思考 | 存于 `Settings.reasoningSummary.effort` |

#### 1.2 `ReasoningSummaryConfig`

定义位置：`packages/protocol/src/lib/reasoning.ts`，挂载在 `Settings.reasoningSummary`。

| 字段 | 类型 | 必填 | 默认值 | 含义与约束 |
| --- | --- | --- | --- | --- |
| `enabled` | `boolean` | 是 | `true` | 是否启用原始思维链压缩摘要；关闭时全部思考直通透传；开启时对 `summary` 模型仍不二次压缩 |
| `model` | `string` | 否 | `undefined` | 专用压缩小模型（`"连接id/模型名"`，最长 180 字符）；留空时依次回退 `subagentModels.maintenance` → `subagentModels.fast` → 本地抽取降级 |
| `effort` | `ReasoningSummaryEffort` | 否 | `undefined` | 压缩模型思考档位；留空时 DeepSeek 预设优选 `"disabled"`，支持 `"low"` 的模型优选 `"low"`，其余 `"default"` |

#### 1.3 `StoredMessage` 扩展字段

定义位置：`packages/protocol/src/lib/shared.ts`（随 `messages.data` JSON 持久化，无 SQLite 表结构迁移）。

| 字段 | 类型 | 语义 | 回传模型 | 展示与审计 |
| --- | --- | --- | --- | --- |
| `reasoning` | `string \| undefined` | 保持原语义：始终保存上游实际返回的思考正文 | 同轮工具调用回传给 DeepSeek（`sendReasoning`）；跨轮由 `context.ts` / `context-boundary.ts` 剥离 | 轨迹面板可展开查看完整原文 |
| `reasoningSummary` | `string \| undefined` | 面向用户的压缩思考摘要 | 不回传给主模型 | 主对话与子线程对话优先渲染 |
| `reasoningFormat` | `ReasoningFormat \| undefined` | 上游流判定形态 | 否 | 控制占位文案与轨迹标识 |
| `reasoningSummarySource` | `ReasoningSummarySource \| undefined` | 摘要生成来源 | 否 | 轨迹详情页标注来源 |

#### 1.4 `AgentEvent` 新增事件

```ts
{
  type: "reasoning_summary";
  messageId: string;
  createdAt: number;
  delta: string;
  replace?: boolean; // true 表示整段替换（例如步末本地降级摘要）
  format?: ReasoningFormat;
}
```

#### 1.5 `StreamChunk` 与 `ModelRequestOptions` 扩展

定义位置：`packages/llm/src/types.ts`

- `StreamChunk` 的 `reasoning` 分支增加可选 `format?: ReasoningFormat`。
- `ModelRequestOptions` 白名单增加可选 `reasoningFormat?: ReasoningFormat | "unknown"`。

#### 1.6 `UsageKind` / `UsageStats["byKind"]`

- 新增 `"reasoning_summary"` 统计类别，记录摘要小模型调用次数与 token 用量（与主对话分开核算）。

#### 1.7 `conversation-trace` 扩展字段

- `TracePreview`: 增加 `reasoningSummary?: string`、`reasoningFormat?: ReasoningFormat`。
- `RequestResponse`: 增加 `reasoningSummary?: string`、`reasoningFormat?: ReasoningFormat`、`reasoningSummarySource?: ReasoningSummarySource`（`blocks` 中仍完整保留原始 `reasoning` 块）。
- `TraceRow`: 增加 `reasoningSummary?: string`、`reasoningFormat?: ReasoningFormat`、`reasoningSummarySource?: ReasoningSummarySource`。

#### 1.8 关键运行时对象

| 对象 | 创建位置 | 生命周期与取消 | 并发边界 |
| --- | --- | --- | --- |
| `summarizer`（`createReasoningSummarizer` 返回） | `agent-loop/src/run.ts`、`subagent-child/src/child-runner.ts` 每步模型调用前 | 单步有效；`finish()` 幂等收尾并通过 `settled` + `stepAbort` 取消晚到请求；绑定主流程 `AbortSignal` | 内部 `inFlight: Promise<void> \| null` 保证单飞；不占用父连接 `capacity` 并发槽位 |
| `formatCache`（`Map<string, ReasoningFormat>`） | `packages/llm/src/reasoning-summary.ts` | 进程内有界 LRU/FIFO 缓存，上限 `MAX_CACHE_ENTRIES = 256` | 按 `connectionId:model` 键隔离 |
| `activeResponses`（`Map<string, { response; finished }>`） | `packages/conversation-trace/src/recorder.ts` | 单个 trace recorder 轮次内跟踪在途请求响应，流结束即删除 | 流未结束时附着内存，结束后补写 SQLite |

### 二、函数与接口索引

| 模块路径 | 函数 / 接口 | 职责与参数/返回值 | 执行方式 | 副作用与异常策略 |
| --- | --- | --- | --- | --- |
| `packages/protocol/src/lib/reasoning.ts` | `inferModelReasoningFormat(option, connection)` | 执行 L0 → L1 → L2 静态判定，返回 `ReasoningFormat \| "unknown"` | 同步纯函数 | 无 |
| `packages/protocol/src/lib/reasoning.ts` | `displayReasoning(message)` | 返回展示用文本（优先 `reasoningSummary`，否则 `reasoning`） | 同步纯函数 | 无 |
| `packages/protocol/src/lib/settings.ts` | `resolveReasoningSummaryModel(settings)` | 解析生效的摘要小模型与档位（显式 → `maintenance` → `fast`） | 同步纯函数 | 无 |
| `packages/llm/src/reasoning-summary.ts` | `classifyReasoningText(text)` | L3 运行时特征打分（回溯/犹豫密度 vs Markdown 标题结构） | 同步纯函数 | 无 |
| `packages/llm/src/reasoning-summary.ts` | `extractLocalReasoningSummary(raw, maxChars)` | 本地抽取式降级摘要器（过滤口语填充、保留决策/路径/符号） | 同步纯函数 | 无 |
| `packages/llm/src/reasoning-summary.ts` | `createReasoningSummarizer(opts)` | 单步思考摘要状态机，暴露 `push(delta, chunkFormat)`、`finish()`、`format`、`summary` | 同步入队 + 异步单飞调用 | 内部捕获所有模型错误并静默降级，绝不抛错阻断主流程 |
| `packages/llm/src/index.ts` | `getReasoningSummaryProvider(settings)` | 构造独立的摘要小模型 `LLMProvider`（关闭 `sendReasoning`，支持 `thinking: "disabled"`） | 同步 | 配置缺失或无效时返回 `undefined` |
| `packages/conversation-trace/src/store.ts` | `saveReasoningSummary(sessionId, id, info)` | 流收尾后补写 `meta.preview` 与压缩 `result` 中的思考摘要字段 | 同步 SQLite | 保留已有原始 `reasoning` 块 |
| `packages/conversation-trace/src/recorder.ts` | `recordReasoningSummary(id, info)` | 优先附着活跃响应，收尾后回退 `saveReasoningSummary` | 同步 | 写入失败仅告警，不中断模型流 |

### 三、测试索引

| 测试文件 | 关键场景 |
| --- | --- |
| `packages/llm/test/reasoning-summary.test.mjs` | L0/L1/L2 判定与 OpenCode 聚合网关模型族谱；`OpenAICompatibleProvider` 解析 `reasoning_details`；`summary` 模型与短思考免压零调用；L3 运行时特征打分与缓存；小模型增量追加并忽略自身 `reasoning` 块；失败静默降级本地抽取；首分片 `onRawStart` 与 `maxOutputTokens`（256/1024）动态分配；`finish()` 超时降级后拒绝晚到结果污染 |
| `packages/agent-loop/test/reasoning-summary.test.mjs` | 主循环端到端两步 DeepSeek（长思考双份落盘/回传完整原文/短思考免压透传/Trace 双份记录）与 Claude `summary` 零调用 |
| `packages/llm/test/reasoning-effort.test.mjs` | `getReasoningSummaryProvider` 对 DeepSeek `disabled` 发 `thinking: "disabled"` 且关闭 `sendReasoning`、对 `low` 发 `thinking: "enabled" + reasoning_effort: "low"`、`enabled: false` 返回 `undefined` |
| `packages/subagent/test/reasoning-summary.test.mjs` | 子线程双份落盘（`reasoning` 原文 + `reasoningSummary` 摘要）；第二步工具调用回传完整原文；共享 `connectionId` 且 `maxConcurrency = 1` 下不死锁；异构 `summary` 子线程零二次压缩 |
| `packages/ui/test/ui-logic.test.mjs` | `coalesce` 合并连续 `reasoning_summary` 且不误合并 `replace: true`；`currentPhase` 优先展示摘要、`raw` 摘要到达前展示占位提示、短思考 `passthrough` 显示原文 |
