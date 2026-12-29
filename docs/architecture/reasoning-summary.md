# 思考摘要（Thinking Summary / CoT 压缩）架构说明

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
