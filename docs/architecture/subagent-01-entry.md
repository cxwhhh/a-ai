# 01 · 统一入口与工具协议

> 源码基线：`feat/subagent-recovery` · `f1b2dd3851311171dab35f1ef6bb667ade3ba3c4` · 2026-12-02（JST）。静态源码阅读，未执行项目测试。

![入口与协议](../diagrams/subagent/01-entry.svg)

## 统一门面

`src/subagent.ts` 的 4 条 export 语句重新导出三个 ToolSpec、一个编排器 Class、一个 async 函数以及两个仅编译期类型。导入类型不会创建运行对象。门面不是安全隔离边界，也不提供运行时任务。

`runSubagentTool(call, ctx)` 位于 `tool-adapter.ts`。`DelegationContext extends ResearchContext`，其中 `origin` 与 `parent` 为必填，`orchestrator` 为可选。`parseToolArgs(call.arguments)` 是外部依赖（只需了解语法解析），契约校验另由本模块负责。

实例选择：`ctx.orchestrator ?? (standalone ??= new SubagentOrchestrator())`。注入的服务优先；备用模块级对象惰性创建并复用。不为每个调用创建实例。`standalone` 的关闭边界与 Host 注入服务应区别检查。

## 三条工具路径

| call.name | 执行入口 | 结果 |
|---|---|---|
| research | 拒绝 implementation；start → collectSettlements | 单项 formatTaskResult；resultToolStatus 决定状态 |
| delegate_tasks | startPlan → collectSettlements | objective/synthesis/batchStatus/results + writtenPaths |
| recover_subagent_tasks | 没有 taskIds 或 []：列记录、核验、递归 canRecover；有 ID：recoverTasks | 只查不运行，或恢复选定尝试及必要上游 |

恢复入口还检查 interruptedInputId 和禁用状态；taskIds 最多 40 项，每项非空且不超过 120 字符，执行前 Set 去重。`canRecoverTransitive` 缓存各节点可恢复性并用 visiting Set 防循环。上游已验收则复用，否则须可恢复。

异常映射：SubagentRequestError(403) → denied/blocked；其他请求错误 → error/args；未知异常 → 通用 error。工具名应由上游保证，非上述两个显式分支会走单项路径。

## 异步收件箱

`collectSettlements(assignments, receive)`：

1. pending = Set(taskId)，queue = []，received = Map，sequence = 0。
2. 为每个 finished 注册一次 then(success, failure)，均调用 publish；Promise 拒绝仍以原记录发事件并标 failed。
3. publish 用 pending.delete 去重，push 序号事件，wake?.()。
4. 消费循环无事件时 await new Promise 保存 resolve；事件到达后恢复并消费 queue.splice(0)，调用 receive。
5. 最终通过 assignments.map 从 received 取值，保持输入顺序。

`failed` 标志是完成 Promise 的拒绝，不是业务状态 `failed` 的同义词。前端实时通知不等于父模型已接收完整工具结果。

## 回执和业务完成程度

批内全 completed → batchStatus=completed；任一 completed/有核验事实/有写入路径 → partial；其余 failed。工具状态在父信号已取消时为 cancelled，整批失败为 unknown，否则 ok。`delegationReceipt` 只传回被引用的证据元数据、事实、验收、缺失键、未解决项、writtenPaths、verification 等。`delegationJson` 将其包装为说明和 JSON 文本。

## 设计审计点（未实测）

- `receive` 回调抛异常没有在收件箱内单独捕获；应核对调用者是否保证回调无异常。
- 实时结算事件以完成顺序发出，完整工具回执仍待全部结算；不应据此宣传流式传递给父模型。
- JSON 语法修复不能替代后续严格字段校验。
