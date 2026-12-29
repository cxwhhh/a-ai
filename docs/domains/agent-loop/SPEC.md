---
title: Agent Loop 与思考摘要（CoT 压缩）工程规范
domain: agent-loop
kind: spec
status: current
truth_source: true
packages: [packages/agent-loop, packages/llm, packages/verifier, packages/conversation-trace, packages/application, packages/skills]
updated: 2026-12-30
---

# Agent Loop 与思考摘要（CoT 压缩）工程规范

## 1. 职责边界、非目标与依赖红线

- **核心职责**：
  1. 主对话单轮/多步执行循环（`packages/agent-loop/src/run.ts`）、流式工具参数容错与修复（`args.ts`）、环境前缀快照（`env.ts`）、重复失败熔断（`guard.ts`）、停滞检测与收尾引导（`steer.ts`）。
  2. 多厂商 LLM 流式适配与 Thinking Summary（CoT 压缩，`packages/llm/src/reasoning-summary.ts`）。
  3. 轮内文件变更与测试命令 SHA-256 验证证据闭环（`packages/verifier/src/verify.ts`）。
  4. 对话轨迹、容量领取样本与用量统计（`packages/conversation-trace/src/`）。
  5. 内置技能注册、英文别名匹配与任务后技能学习（`packages/skills/src/`）。
  6. 聊天业务入口装配与项目总控台开关（`packages/application/chat/src/index.ts`）。
- **非目标**：子任务 DAG 编译、写锁与工作流状态机归 [Subagent SPEC](../subagent/SPEC.md)；底层工具实现、沙箱隔离与终端 PTY 归 [Runtime SPEC](../runtime/SPEC.md)；SQLite Schema 与 HTTP 路由归 [Storage SPEC](../storage/SPEC.md)。
- **依赖红线**：上述包均为服务端专用代码，严禁被 `packages/ui`、`apps/web` 或 `packages/protocol` 引用。

## 2. 文件级源码地图

| 源码路径 | 核心导出 / 职责 | 关键依赖与边界 |
| --- | --- | --- |
| `packages/application/chat/src/index.ts` | `submitChat()` | 核验会话归属/归档/修订冲突（409），按 `Boolean(project)` 注入 `projectOrchestrator`，装配 `reasoningSummary`、`multiAgent`、命令权限与 SSE 回调 |
| `packages/application/chat/src/agent-session.ts` | `openChatAgent()` | 通过 `AgentRegistry` 获取或创建会话 `Agent` 实例 |
| `packages/application/chat/src/agent-plugins.ts` | 会话级插件装配 | 按会话选择挂载可扩展插件 |
| `packages/agent-loop/src/run.ts` | `runAgent()`、`executeTurn()`、`toBatches()`、`executeDelegation()`、`execTool()` | 主推理循环：前缀快照、工具可见性、流式消费、读写分批、写目标预占、委派转发、Verifier 复核、轮末摘要宽限等待 |
| `packages/agent-loop/src/args.ts` | `parseToolArgs()`、`normalizeArgs()` | JSON 语法修复、精确错误偏移计算（左右各 80 UTF-16 码元）；无法修复时保留原文供历史与错误回执使用 |
| `packages/agent-loop/src/env.ts` | 环境前缀快照 | 按工作区/临时模式/联网开关缓存（30 分钟有效期），提供隔离 Python 包与只读 `PATH` |
| `packages/agent-loop/src/guard.ts` | `CallGuard` | 统计连续失败工具调用，重复失败两次后拦截，委派工具连续失败四次后从后续工具表撤下熔断 |
| `packages/agent-loop/src/steer.ts` | `Progress` | 按工具结果判定停滞：连续 3 轮无新信息提示（最多 2 次），连续 12 轮无新结果进入无工具收尾 |
| `packages/llm/src/index.ts` | `getProvider()`、`getReasoningSummaryProvider()`、`makeSubagentResolver()` | 构造主模型、独立摘要小模型（绕过 `ChildCapacity` 池）与按档位解析的子模型提供方 |
| `packages/llm/src/types.ts` | `LLMProvider`、`ChatRequest`、`StreamChunk`、`ModelRequestOptions` | 统一流式块契约（含 `reasoningFormat` 与 `onCapacity` 采样回调） |
| `packages/llm/src/stream.ts` | 流式工具函数 | 流消费与超时/取消辅助 |
| `packages/llm/src/reasoning-summary.ts` | `createReasoningSummarizer()`、`sampleReasoningForSummary()`、`extractLiveReasoningHint()`、`cleanSummary()`、`classifyReasoningText()`、`extractLocalReasoningSummary()` | 2026-12-29 重构后的单次异步摘要状态机与 `Promise.race` 超时双保险 |
| `packages/llm/src/providers/openai-compatible.ts` | `OpenAICompatibleProvider`、`replayArguments()` | 兼容 OpenAI Chat 协议、解析 `reasoning_details`、出站副本非法参数占位 `"{}"` |
| `packages/llm/src/providers/openai-responses.ts` | `OpenAIResponsesProvider` | 兼容 Responses API（原生 `summary` 格式，共用 `replayArguments`） |
| `packages/llm/src/providers/anthropic.ts` | `AnthropicProvider` | 兼容 Anthropic Messages API（原生 `summary` 格式） |
| `packages/llm/src/providers/provider-fetch.ts` | 底层 HTTP 流请求 | 封装模型网关连接与取消信号 |
| `packages/llm/src/providers/mock.ts` | `MockProvider` | 隔离测试与端到端剧本评测用确定性模型 |
| `packages/verifier/src/verify.ts` | `Verifier`（`begin`/`observe`/`check`/`snapshot`） | 轮内文件版本引用追踪、命令回执与验证反馈预算 |
| `packages/verifier/src/workspace.ts` | `workspaceVerification()` | 同步 `fd` 分块 SHA-256 哈希计算（单文件上限 20 MiB） |
| `packages/conversation-trace/src/recorder.ts` | `createConversationTrace()`、`recordReasoningSummary()`、`recordToolSelection()` | 单轮请求/响应/思考摘要/容量样本/工具选用统计采集 |
| `packages/conversation-trace/src/store.ts` | `saveReasoningSummary()`、`saveToolSelection()` | 同步 SQLite 补写轨迹元数据 |
| `packages/conversation-trace/src/projection.ts` | 轨迹视图投影 | 按轮次与条目格式化轨迹展示数据 |
| `packages/conversation-trace/src/analysis.ts` | 轨迹分析 | 耗时、token 与失败模式汇总 |
| `packages/conversation-trace/src/types.ts` | `TracePreview`、`RequestResponse`、`ToolSelectionStats`、`RequestMetrics` | 轨迹与指标类型定义 |
| `packages/skills/src/builtin-skills.ts` | `BuiltinSkill`（含可选 `aliases`） | 内置技能库（如 `网页设计` 含 `web-design` / `frontend-design` 等别名） |
| `packages/skills/src/skills.ts` | `activeSkills()`、`skillsPrompt()` | 激活技能筛选与提示词注入 |
| `packages/skills/src/learn.ts` | `learnSkills()` | 轮末后台从成功任务总结可复用技能 |

## 3. 架构拓扑与端到端流程图

### 图 1 · 主循环 `executeTurn` 控制流、分批与熔断架构图

```mermaid
flowchart TB
  subgraph S1["Stage I · 轮次初始化 (application/chat → runAgent)"]
    SUB["submitChat\n(校验 409 / 注入 projectOrchestrator)"] --> PREP["装配提示词 + 工具可见表\n(toolsFor + loadedNames + suggested)"]
    PREP --> PO{"projectOrchestrator?"}
    PO -->|是| TIGHT["收紧只读工具 + 委派工具\n跳过无条件 selfCheck()"]
    PO -->|否| FULL["完整工具面 + selfCheck()"]
  end

  subgraph S2["Stage II · 推理步循环 (executeTurn)"]
    TIGHT --> STEP["构建请求副本\n(replayArguments 安全占位)"]
    FULL --> STEP
    STEP --> STREAM["provider.stream(req)\n(SSE 推送 text / reasoning / tool_call)"]
    STREAM --> GUARD{"CallGuard / Progress\n是否触发停滞或熔断?"}
    GUARD -->|停滞提示 ≤2 次| STEP
    GUARD -->|12 轮无进展| CLOSE["无工具强制收尾"]
    GUARD -->|正常产生 toolCalls| BATCH["toBatches 分批\n(只读并发 / 写与终端串行)"]
    BATCH --> EXEC["execTool\n(写目标预占 → 审批 → 执行 → finally 释放)"]
    EXEC --> VER["Verifier.observe()\n(SHA-256 哈希绑定)"]
    VER -->|有剩余步数| STEP
  end

  subgraph S3["Stage III · 收尾与后台学习"]
    STREAM -->|无 toolCalls| CHECK{"Verifier.check()\n(非项目含 selfCheck)"}
    CHECK -->|有待验欠账| STEP
    CHECK -->|通过/达上限| WAIT["宽限等待在途思考摘要 (≤3.5s)"]
    CLOSE --> WAIT
    WAIT --> BG["后台 reflect / learnSkills\n(仅显式配置 maintenance 才换小模型)"]
    WAIT --> DONE["输出 done + recordToolSelection"]
  end

  classDef src fill:#475569,color:#fff
  classDef core fill:#4F46E5,color:#fff
  classDef gate fill:#D97706,color:#fff
  classDef run fill:#0D9488,color:#fff
  classDef out fill:#7C3AED,color:#fff
  classDef risk fill:#E11D48,color:#fff
  class SUB,PREP src
  class TIGHT,FULL,STEP,STREAM core
  class PO,GUARD,CHECK gate
  class BATCH,EXEC,VER,WAIT run
  class BG,DONE out
  class CLOSE risk
  style S1 stroke-dasharray:5 3
  style S2 stroke-dasharray:5 3
  style S3 stroke-dasharray:5 3
```

### 图 2 · 思考摘要（Thinking Summary / CoT 压缩）异步单次精炼时序图

```mermaid
sequenceDiagram
  autonumber
  participant P as LLMProvider (主模型)
  participant L as run.ts / child-runner.ts
  participant S as createReasoningSummarizer
  participant SM as SummaryProvider (独立池)
  participant DB as SQLite (store.ts / trace)
  participant UI as Browser UI (Trace.tsx)

  Note over L,S: L0(模型显式覆写) → L1(协议字段) → L2(模型族谱) → L3(400字运行时打分)
  loop 思考流 delta.reasoning 到达
    P-->>L: chunk { type: "reasoning", delta, format }
    L->>L: 追加完整原文至 StoredMessage.reasoning
    L->>S: pushRaw(delta)
    alt 满 360 字且距上次 ≥ 2.4s
      S->>S: 纯本地正则 extractLiveReasoningHint (零小模型调用!)
      S-->>UI: reasoning_summary (replace: true 单行进度)
    end
  end

  P-->>L: 首个 text / tool_call_delta / tool_call 到达
  L-)S: triggerFinalizeThinking() (非阻塞，绝不 await 阻塞正文输出!)
  S->>S: sampleReasoningForSummary (前20% + 中20% + 后60%, 上限 10,000 字)
  S->>SM: callSummaryModel (Promise.race 包裹流与超时双保险)
  alt 摘要模型正常返回
    SM-->>S: 仅收集 chunk.type === "text" (忽略自身 reasoning)
    S->>S: cleanSummary (单行直留 / 多条 ≤3 条, 硬封顶 120 字, 闭合未配对 **)
  else 超时 / 报错 / 无配置模型
    S->>S: extractLocalReasoningSummary (本地抽取兜底, source="heuristic")
  end
  S-->>UI: SSE reasoning_summary (replace: true)
  S->>DB: updateMessageReasoningSummary() 就地回写 (不递增 history_revision!)
  S->>DB: recordReasoningSummary() 补写 Trace 元数据

  Note over L,DB: 整轮 done / settleTask 前仅对仍在途任务宽限等待 ≤3.5s (已完成则 0ms)
```

### 图 3 · 非法工具参数历史回放与容错路径

```mermaid
flowchart LR
  subgraph I["Stage I · 入站接收与校验"]
    RAW["模型返回 ToolCall.arguments"] --> NORM["normalizeArgs\n(repairObject 尝试安全修复)"]
    NORM -->|合法/修复成功| EXEC["权限、契约与工具执行"]
    NORM -->|无法修复| ERR["拒绝执行\n返回带偏移位置错误回执"]
  end
  subgraph II["Stage II · 落库与下次出站副本"]
    ERR --> HIST["SQLite 保留原始 arguments\n与错误回执 (不篡改历史)"]
    HIST -.构建出站请求副本.-> RP["replayArguments(raw)\n(OpenAI Compatible & Responses)"]
    RP --> SAFE["非法原文替换为 '{}' 占位\n防止网关 400 死锁"]
    SAFE --> NEXT["下一轮模型请求\n(模型据错误回执重新调用)"]
  end
  NEXT --> RAW
  classDef src fill:#475569,color:#fff
  classDef gate fill:#D97706,color:#fff
  classDef err fill:#E11D48,color:#fff
  classDef data fill:#7C3AED,color:#fff
  classDef run fill:#0D9488,color:#fff
  class RAW src
  class NORM,EXEC gate
  class ERR err
  class HIST data
  class RP,SAFE,NEXT run
  style I stroke-dasharray:5 3
  style II stroke-dasharray:5 3
```

## 4. 端到端调用链逐阶段拆解

1. **入口校验（异步 HTTP + 同步 SQLite）**：`submitChat` 解析 JSON、验证 `revision` / `modelSelection` / `commandApproval` / 归档状态；若存在旧运行先 `await agent.waitIdle({ signal })`（并发竞争返回 409）。
2. **上下文与工具装配（同步）**：`runAgent` 拉取 `env.ts` 前缀快照、活跃技能 `skillsPrompt`、项目规则与记忆，按 `toolsFor(history, disabled)` 输出固定顺序的 `ToolSpec[]`（保持上游 Prompt Prefix 缓存命中）。
3. **单步推理与流式消费（异步网络 I/O）**：`provider.stream(request)` 以 `async iterator` 逐片消费；`reasoning` 原文保留在内存消息及 SQLite，`summarizer.pushRaw` 仅在本地同步节流提示。
4. **工具分批与执行（异步 I/O + 写锁互斥）**：`toBatches` 将 `parallelSafe: true` 的只读调用聚为一批 `Promise.allSettled` 并发（纯事件循环交错，非多线程），普通写工具与 `write_stdin`/`stop_terminal`/默认可写 `delegate_tasks` 各自独占串行批次。
5. **落盘与收尾（同步 SQLite 事务 + 异步宽限）**：`Verifier.check()` 检查是否存在未验证编辑；`done` 前对仍在途的摘要任务最多等待 `3.5s`；轮末 `finally` 经 `recordToolSelection` → `saveToolSelection` 用 `json_set` 更新最后一条主请求轨迹。

### 委派与恢复的工具入口

`executeTurn()` 在多 Agent 开关和禁用清单允许时注册委派工具。恢复入口还依赖中断输入 ID 及可恢复记录。`executeDelegation()` 把当前运行、父轮和任务上下文交给 `runSubagentTool()`，异步派发返回初始句柄，默认批次等待结果。事务边界与写锁见[批量委派](../subagent/SPEC.md#批量委派与事务边界)和[写锁](../subagent/SPEC.md#写锁与路径冲突)。

## 5. 运行期内存对象、并发锁、取消信号与定时器生命周期

| 运行对象 | 创建位置 | 所有权与并发边界 | 取消 / 释放时机 |
| --- | --- | --- | --- |
| `summarizer`（`createReasoningSummarizer`） | `run.ts` / `child-runner.ts` 每步模型调用前 | 单步独占；内部 `settled` 布尔门控防超时降级后晚到响应污染 | `triggerFinalizeThinking()` 触发一次，重试分支调用 `abort()`；绑定主流程 `AbortSignal` 与步级 `stepAbort` |
| `formatCache`（`Map<string, ReasoningFormat>`） | `packages/llm/src/reasoning-summary.ts` | 进程内按 `connectionId:model` 隔离，上限 `256` 项 | FIFO 淘汰，无后台定时器 |
| `activeResponses`（`Map`） | `packages/conversation-trace/src/recorder.ts` | 单轮次 `trace` 记录器独占 | 对应流结束即删除并补写 SQLite |
| `Verifier.pending`（`Map<string, string>`） | `packages/verifier/src/verify.ts` | 单轮 `runAgent` 独占 | 后台验证终态结算或轮次取消后移除 |
| `ToolSelectionTracker` | `packages/agent-loop/src/run.ts` | 单轮独占 | 轮末 `finally` 写入轨迹后随闭包释放 |
| `env` 前缀缓存 | `packages/agent-loop/src/env.ts` | 进程内按工作区/模式/联网开关索引 | 30 分钟 TTL 惰性失效 |

## 6. 失败路径、恢复与安全边界

- **摘要模型挂死/超时/报错**：`callSummaryModel` 使用 `Promise.race([consume(), timeoutPromise])` 强制超时返回并中止 `stepAbort`；任何失败自动降级至 `extractLocalReasoningSummary`（`source: "heuristic"`），**绝不阻断或失败主 Agent / 子线程**。
- **思考模型死锁规避**：`getReasoningSummaryProvider(settings)` 构造的摘要 `LLMProvider` 独立于 `ChildCapacity` 连接并发池，即使 4–5 个并行工作线程共享 `maxConcurrency = 1` 的同一连接也不会自死锁。
- **非法工具参数与 400 防护**：入站解析失败不执行工具、仅返回带字符偏移的工具错误；出站序列化通过 `replayArguments` 在副本上替换为 `"{}"`，数据库原文完整留痕。
- **项目总控台中断安全**：在 `projectOrchestrator` 模式下，省略 `access` 的 `delegate_tasks` 视为默认可写，禁止与其他调用并行且中止时标记 `cancelled`。
- **同轮原文回传**：DeepSeek 思考模式 + 工具调用时，`run.ts` 与 `child-runner.ts` 均同轮原样回传 `reasoning` 原文，跨轮后才剥离。

## 7. 关键配置项、阈值常量与设计取舍

| 常量 / 配置 | 当前值 | 含义与设计取舍 |
| --- | --- | --- |
| `Settings.maxSteps` | 默认 `128`（范围 `1–512`） | 父轮基础步数上限（用户显式配置优先） |
| 停滞提示 / 强制收尾 | `3` 轮提示（≤2 次）/ `12` 轮收尾 | 防止无进展死循环烧 Token |
| 思考本地提示节流 | 满 `360` 字后每 `2.4s` 刷新 | 思考中零小模型调用，消除数千字文字墙与重复摘要 |
| 思考摘要采样 / 封顶 | `10,000` 字（前20/中20/后60）/ `≤3` 条 / `≤120` 字 | 偏尾部保留最终决策，常规 30–60 字、硬上限 120 字 |
| 思考摘要收尾宽限 | `3.5s`（已完成则 `0ms`） | 不阻塞正文流与工具启动 |
| `Verifier` 哈希上限 | `20 MiB` / 单文件 | 同步分块读取超过则保持待验，避免拖死事件循环 |

## 8. 已知坑、验证命令与关联文档

- **已知坑**：摘要小模型若强制开启思考（如 `low`），必须过滤掉 `chunk.type === "reasoning"`，只收集 `text`。
- **已知坑**：`updateMessageReasoningSummary` 绝不能递增 `history_revision`，否则会与并发线程产生 `HistoryConflict`。
- **已知坑**：`workspaceVerification` 使用同步 `fs` 读取，极端大量大文件同时改动时可能短暂占用事件循环。
- **验证命令**：
  - `node --experimental-strip-types --test packages/llm/test/reasoning-summary.test.mjs packages/agent-loop/test/reasoning-summary.test.mjs packages/subagent/test/reasoning-summary.test.mjs`
  - `node --experimental-strip-types --test tests/runtime-hardening.test.mjs`
- **关联文档**：[protocol-types.md](../../_generated/protocol-types.md) · [tool-catalog.md](../../_generated/tool-catalog.md) · [RFC-0002 长时自主智能体](../../rfcs/RFC-0002-long-running-autonomous-agent.md) · [2026-12-29 思考摘要初版档案](../../history/2026-12-29-reasoning-summary-cot.md)
