---
title: 读取工具内联预算与上下文回读机制（aeed17d 历史档案）
domain: context
kind: history
status: superseded
truth_source: false
superseded_by: docs/domains/context/SPEC.md
packages: [packages/context-engine, packages/tools, packages/storage, packages/subagent]
updated: 2026-12-28
---

# 读取工具、内联预算与上下文回读机制

> 日期：2026-12-28（`aeed17d` 工作区） · 所属分支：`a-ai-scan_entire_project`（上下文）
> 本篇抽离整合了原分散在 `tool-runtime.md`（架构 05 节 & 参考）、`subagent-04-guardrails.md`、`subagent-05-child.md`、`subagent-functions.md` 与 `subagent-tests.md` 中关于 `aeed17d` 读取分页、内联预算、历史回读与子证据回读的全部 6 处内容。

## 一、读取、内联与回读主链路架构

主轮将模型窗口经 ExecCtx 和 ToolContext 传给工具。文件 I/O 仍异步执行，拿到内容后在当前 JavaScript 调用栈同步切页。文件优先按完整行分页，只有第一行本身超限才使用列偏移。文档在解析后分页，历史结果先核验会话再按码点和匹配行分页。候选页包含最终行号、JSON 转义及续读位置，超预算会重新渲染较短前缀。常规整页只尝试一次。具体阈值见[读取工具字典](#二读取工具与内联预算接口参考)。

```mermaid
flowchart LR
  subgraph I["Stage I · 读取"]
    A["主轮或子任务窗口"] --> B["readPageBudget"]
    B --> C["fitReadPage 生成回执"]
  end
  subgraph II["Stage II · 主轮"]
    C --> D{"describeToolResult"}
    D -->|内联| E["正文进入请求"]
    D -->|超限| F["原文与指针元数据同存"]
    F -.按需回读.-> G["read_tool_result"]
    G --> E
  end
  subgraph III["Stage III · 子任务"]
    C --> H["证据与原文"]
    H --> J["boundedContext"]
    J -.节选后回读.-> K["read_evidence"]
  end
  classDef source fill:#475569,color:#fff
  classDef core fill:#4F46E5,color:#fff
  classDef check fill:#D97706,color:#fff
  classDef run fill:#0D9488,color:#fff
  classDef state fill:#7C3AED,color:#fff
  class A source
  class B,J core
  class D check
  class C,G,K run
  class E,F,H state
  style I stroke-dasharray:5 3
  style II stroke-dasharray:5 3
  style III stroke-dasharray:5 3
```

图中主轮判定适用于受卸载管理的工具。历史回读本身走内联白名单。两条路径都保留原有总预算检查。多个大页并行返回或历史接近窗口时，主轮仍可能压缩，子轮仍可能被裁成节选。分页控制的是模型输入，原文件仍整份读入内存，未引入后台线程、跨进程缓存或独立存储。

---

## 二、读取工具与内联预算接口参考

### 运行时字段与函数

| 定义 | 类型和缺省行为 | 调用关系与生命周期 |
| --- | --- | --- |
| `packages/tool-runtime/src/types.ts` 的 `ToolContext.contextWindow?` | `number`，正数表示模型可用上下文总量，单位 token。省略时采用大页上限 | 主轮 `executeTurn` 把窗口写入本轮 `ExecCtx.contextWindow: number`，经 `execTool` 传给 `tool.run`。子轮由 `executeScopedTool` 从 `ResearchContext` 传入。进程内只读，不持久化，也不接受模型参数覆盖 |
| `packages/protocol/src/lib/tool-result-budget.ts` 的 `readPageBudget(contextWindow?: number): number` | 有效窗口取 `min(48000, max(256, floor(window × 0.4)))`，否则 48000 | 单页估算预算，供生产端与存储判定共同读取。与整轮可用余额不同 |
| 同文件 `fitReadPage<T>(size: number, budget: number, render: (size: number) => T): T \| undefined` | 首次渲染整页，超限后在正长度前缀中二分查找。纯文本直接计数，对象按序列化的 JSON 估算 | 同步无持久状态。每次重建结果与游标，不能容纳最小回执时交由调用方报错或切换为单行分片 |
| 同文件 `safePageEnd(text: string, end: number): number` | 边界落在 UTF-16 代理对中间时退一位 | 文件和文档按原字符串切片使用。历史回读和子证据另按码点定位 |
| `packages/storage/src/tool-results.ts` 的 `describeToolResult(name: string, content: string, contextWindow?: number): StoredMessage["toolResult"]` | 普通 16000，grep、glob、list_files、web_search、web_fetch 32000，read_file 和 read_document 48000，research、delegate_tasks、recover_subagent_tasks、manage_agents 4000。各档再取单页预算较小者 | 同步返回 undefined 表示内联。严格超限才生成 fields 和可选 preview，随正文同条落库，模型请求可使用指针。既有记录不批量重算 |
| 同文件 `readToolResult(userId: string, sessionId: string, resultId: string, offset: number, limit: number, query?: string, targetSessionId?: string, contextWindow?: number)` | 同步读 SQLite 后返回页对象或 null。只有当前用户可读会话中未被替代的工具消息可见 | `readSavedToolResult.run` 校验参数且把不可读和不能容纳回执的情况转为工具错误。原消息不变，回读本身不再生成指针 |

### 工具输入与回执

- `packages/tools/src/files.ts` 的 `readFile.run` 读取 `path: string`。可选 `offset?: number` 是从 1 开始的行号，默认 1。`limit?: number` 默认 3000 行，最大 8000 行。新增 `column?: number` 为起始行从 0 开始的 UTF-16 偏移，默认 0，必须是行内安全整数且不能落在代理对中间。每页原文最多 160000 个 UTF-16 单元，行号与转义另计入 token。返回的 `startLine: number` 和 `endLine: number` 含首尾行。`nextOffset?: number` 仅在还有后文时出现。若同时有 `nextColumn?: number`，下一次传同一行及该列，例如 `{"path":"a.json","offset":1,"column":159999}`。两个游标随消息正文保存并可进入模型上下文，卸载时可提取进 fields。读取不锁定文件快照。
- `packages/tools/src/documents.ts` 的 `readDocument.run` 异步提取文本，对提取结果按同一字符及 token 上限切片。`offset?: number` 默认 0，`nextOffset?: number` 为提取文本的 UTF-16 偏移，续读需保持相同 pages 和 sheet。读取工具均保留原路径授权与文件体积限制。
- `packages/tools/src/read-tool-result.ts` 的 `readSavedToolResult.run` 接收 `resultId: string`、可选 `sessionId?: string`、`query?: string`（最长 200）、`offset?: number`（默认 0）、`limit?: number`（默认 64000，范围 1–160000）。`totalChars: number`、`nextOffset: number | null` 按原消息 Unicode 码点计，null 表示末页。query 按行返回首个命中附近最多 2048 码点，受 limit 和单页预算四分之一约束。`matches[].offset: number` 指片段在原文中的起点。命中列表与可读正文共同计费，`totalMatches` 统计从本次偏移可匹配的行数。跨页从首条未返回命中继续。

### 测试索引

`packages/context-engine/test/context.test.mjs` 覆盖各档临界值、主轮 2001 行实读、长行列游标、文档、密集匹配、单行尾部命中与默认及最大页。`context-edge-cases.test.mjs` 覆盖普通预览和权限，`context-stress.test.mjs` 覆盖委派结构、CRLF 与 emoji。子任务见 [子任务测试索引]#六长文件和证据回读测试验证。

---

## 三、子任务上下文边界：`readEvidence` 预算更新

`boundedContext` 根据估算请求成本只压缩模型请求副本中的长工具回执；保留已有引文、分配 token 空间、按关键词权重选节，近期回执权重更高；不把原持久回执直接覆盖。`readEvidence` 仅从本任务 excerpts 取原文，接受 offset 或字面 query。2026-12-28（aeed17d 工作区）起，按 Unicode 码点最多回读 64000 个字符，将编号和 nextOffset 一同计入子模型单页预算，按实际返回长度继续。编号仍限当前任务。

---

## 四、子执行器读取回执处理

`executeScopedTool` 通过当前子任务的 ctx.contextWindow 向读取工具提供窗口。权限和路径核验先于实际读取。`child-runner.ts` 对成功的 read_file 保留整页 JSON，给模型的消息前加证据编号。read_document 由 documentExcerpt 取出整页正文，按原始 offset 和正文 UTF-16 长度计算续读提示。其它普通工具或错误回执最多保留 64000 个 UTF-16 单元。去重和总预算检查仍生效。证据压缩后可从本任务 excerpts 按编号读取，调用链见[工具运行时第 05 节]#一读取内联与回读主链路架构。

---

## 五、子任务读取预算函数索引

- `packages/subagent/subagent-child/src/scoped-tool-executor.ts` 的 `executeScopedTool` 异步传递现有 `ResearchContext.contextWindow?: number`，无新模型参数。`documentExcerpt(raw: string, offset: unknown)` 同步解析为 `{text: string, next: string}`，非文档回执返回 undefined。next 只用于模型提示。
- `packages/subagent/subagent-child/src/child-runner.ts` 读取成功文件页时保留完整 JSON，文档保留 text，其余回执受 `packages/subagent/subagent-recovery/src/runtime-types.ts` 的 `MAX_TOOL_RECEIPT_CHARS = 64000` 限制。本任务持有的 `excerpts: Map<string, string>` 按证据编号保存可供回读的内容。回读只访问当前 Map，不跨任务共享，无新增持久化表。
- `packages/subagent/subagent-guardrails/src/context-boundary.ts` 的 `readEvidence(args: Record<string, unknown>, excerpts: ReadonlyMap<string, string>, contextWindow?: number): string` 同步返回带编号的文本。窗口由 child-runner 提供，省略时使用默认大页。按 evidenceId、可选 query 和 offset（码点，默认 0）定位，不可用、未命中、已到末尾或窗口不足会抛错。与主轮历史共用默认回读长度及 token 预算函数。

---

## 六、长文件和证据回读测试验证

- `packages/subagent/test/subagents.test.mjs` 的 modelOverride 与微调用例使用真实 read_file 和受控模型，解析证据前缀后的完整 JSON，并核对第 1501 行的 HTML 标记，再继续原有单文件微调和取消测试。
- `packages/subagent/subagent-guardrails/test/context-compaction.test.mjs` 的 readEvidence 用例验证大窗口关键词读取至文末、8k 窗口按估算 token 缩页、页首尾连续、越权拒绝与压缩后的引文保留。
