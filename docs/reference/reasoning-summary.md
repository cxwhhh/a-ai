# 思考摘要（Thinking Summary / CoT 压缩）参考文档

> 对应范围：`packages/protocol/src/lib/reasoning.ts`、`settings.ts`、`shared.ts`、`packages/llm/src/reasoning-summary.ts`、`packages/llm/src/index.ts`、`packages/llm/src/providers/*`、`packages/agent-loop/src/run.ts`、`packages/subagent/subagent-child/src/child-runner.ts`、`packages/conversation-trace/src/*`、`packages/application/{chat,usage}/src/*`、`apps/server/src/routes/api/sessions/[id]/agent/subagents/route.ts`、`apps/server/src/routes/api/usage/route.ts`、`packages/ui/src/components/{workspace,trace,settings}/*`。
> 源码事实源：当前工作区 TypeScript 源码。

## 一、数据字典

### 1.1 `ReasoningFormat` / `ReasoningMode` / `ReasoningSummarySource`

定义位置：`packages/protocol/src/lib/reasoning.ts`

| 类型 | 取值 | 含义 | 持久化/传输 |
| --- | --- | --- | --- |
| `ReasoningFormat` | `"raw" \| "summary"` | 上游思考流的真实语义形态：`raw` 为完整原始思维链（如 DeepSeek、Qwen3/QwQ），`summary` 为服务端已压缩摘要（如 OpenAI Responses、Claude） | 随 `StoredMessage.reasoningFormat` 与 `TracePreview` / `RequestResponse` 落盘，并通过 SSE 下发前端 |
| `ReasoningMode` | `"auto" \| "raw" \| "summary"` | L0 模型级显式覆写配置；`"auto"` 走四层自动识别 | 存于 `ModelEntry.reasoningMode`（`"auto"` 时省略） |
| `ReasoningSummarySource` | `"model" \| "heuristic" \| "passthrough"` | 最终展示摘要来源：专用小模型提炼 / 本地抽取降级 / 免压或原生直通透传 | 随 `StoredMessage.reasoningSummarySource` 与 `RequestResponse` 落盘 |
| `ReasoningSummaryEffort` | `"disabled" \| ReasoningEffort` | 专用摘要小模型的思考档位；`"disabled"` 表示关闭小模型自身思考 | 存于 `Settings.reasoningSummary.effort` |

### 1.2 `ReasoningSummaryConfig`

定义位置：`packages/protocol/src/lib/reasoning.ts`，挂载在 `Settings.reasoningSummary`。

| 字段 | 类型 | 必填 | 默认值 | 含义与约束 |
| --- | --- | --- | --- | --- |
| `enabled` | `boolean` | 是 | `true` | 是否启用原始思维链压缩摘要；关闭时全部思考直通透传；开启时对 `summary` 模型仍不二次压缩 |
| `model` | `string` | 否 | `undefined` | 专用压缩小模型（`"连接id/模型名"`，最长 180 字符）；留空时依次回退 `subagentModels.maintenance` → `subagentModels.fast` → 本地抽取降级 |
| `effort` | `ReasoningSummaryEffort` | 否 | `undefined` | 压缩模型思考档位；留空时 DeepSeek 预设优选 `"disabled"`，支持 `"low"` 的模型优选 `"low"`，其余 `"default"` |

### 1.3 `StoredMessage` 扩展字段

定义位置：`packages/protocol/src/lib/shared.ts`（随 `messages.data` JSON 持久化，无 SQLite 表结构迁移）。

| 字段 | 类型 | 语义 | 回传模型 | 展示与审计 |
| --- | --- | --- | --- | --- |
| `reasoning` | `string \| undefined` | 保持原语义：始终保存上游实际返回的思考正文 | 同轮工具调用回传给 DeepSeek（`sendReasoning`）；跨轮由 `context.ts` / `context-boundary.ts` 剥离 | 轨迹面板可展开查看完整原文 |
| `reasoningSummary` | `string \| undefined` | 面向用户的压缩思考摘要 | 不回传给主模型 | 主对话与子线程对话优先渲染 |
| `reasoningFormat` | `ReasoningFormat \| undefined` | 上游流判定形态 | 否 | 控制占位文案与轨迹标识 |
| `reasoningSummarySource` | `ReasoningSummarySource \| undefined` | 摘要生成来源 | 否 | 轨迹详情页标注来源 |

### 1.4 `AgentEvent` 新增事件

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

### 1.5 `StreamChunk` 与 `ModelRequestOptions` 扩展

定义位置：`packages/llm/src/types.ts`

- `StreamChunk` 的 `reasoning` 分支增加可选 `format?: ReasoningFormat`。
- `ModelRequestOptions` 白名单增加可选 `reasoningFormat?: ReasoningFormat | "unknown"`。

### 1.6 `UsageKind` / `UsageStats["byKind"]`

- 新增 `"reasoning_summary"` 统计类别，记录摘要小模型调用次数与 token 用量（与主对话分开核算）。

### 1.7 `conversation-trace` 扩展字段

- `TracePreview`: 增加 `reasoningSummary?: string`、`reasoningFormat?: ReasoningFormat`。
- `RequestResponse`: 增加 `reasoningSummary?: string`、`reasoningFormat?: ReasoningFormat`、`reasoningSummarySource?: ReasoningSummarySource`（`blocks` 中仍完整保留原始 `reasoning` 块）。
- `TraceRow`: 增加 `reasoningSummary?: string`、`reasoningFormat?: ReasoningFormat`、`reasoningSummarySource?: ReasoningSummarySource`。

### 1.8 关键运行时对象

| 对象 | 创建位置 | 生命周期与取消 | 并发边界 |
| --- | --- | --- | --- |
| `summarizer`（`createReasoningSummarizer` 返回） | `agent-loop/src/run.ts`、`subagent-child/src/child-runner.ts` 每步模型调用前 | 单步有效；`finish()` 幂等收尾并通过 `settled` + `stepAbort` 取消晚到请求；绑定主流程 `AbortSignal` | 内部 `inFlight: Promise<void> \| null` 保证单飞；不占用父连接 `capacity` 并发槽位 |
| `formatCache`（`Map<string, ReasoningFormat>`） | `packages/llm/src/reasoning-summary.ts` | 进程内有界 LRU/FIFO 缓存，上限 `MAX_CACHE_ENTRIES = 256` | 按 `connectionId:model` 键隔离 |
| `activeResponses`（`Map<string, { response; finished }>`） | `packages/conversation-trace/src/recorder.ts` | 单个 trace recorder 轮次内跟踪在途请求响应，流结束即删除 | 流未结束时附着内存，结束后补写 SQLite |

## 二、函数与接口索引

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

## 三、测试索引

| 测试文件 | 关键场景 |
| --- | --- |
| `packages/llm/test/reasoning-summary.test.mjs` | L0/L1/L2 判定与 OpenCode 聚合网关模型族谱；`OpenAICompatibleProvider` 解析 `reasoning_details`；`summary` 模型与短思考免压零调用；L3 运行时特征打分与缓存；小模型增量追加并忽略自身 `reasoning` 块；失败静默降级本地抽取；首分片 `onRawStart` 与 `maxOutputTokens`（256/1024）动态分配；`finish()` 超时降级后拒绝晚到结果污染 |
| `packages/agent-loop/test/reasoning-summary.test.mjs` | 主循环端到端两步 DeepSeek（长思考双份落盘/回传完整原文/短思考免压透传/Trace 双份记录）与 Claude `summary` 零调用 |
| `packages/llm/test/reasoning-effort.test.mjs` | `getReasoningSummaryProvider` 对 DeepSeek `disabled` 发 `thinking: "disabled"` 且关闭 `sendReasoning`、对 `low` 发 `thinking: "enabled" + reasoning_effort: "low"`、`enabled: false` 返回 `undefined` |
| `packages/subagent/test/reasoning-summary.test.mjs` | 子线程双份落盘（`reasoning` 原文 + `reasoningSummary` 摘要）；第二步工具调用回传完整原文；共享 `connectionId` 且 `maxConcurrency = 1` 下不死锁；异构 `summary` 子线程零二次压缩 |
| `packages/ui/test/ui-logic.test.mjs` | `coalesce` 合并连续 `reasoning_summary` 且不误合并 `replace: true`；`currentPhase` 优先展示摘要、`raw` 摘要到达前展示占位提示、短思考 `passthrough` 显示原文 |
