# 多 Agent 目标契约与验收矩阵

> 设计提案，2026-12-24（日本），基线 `b7a2098`。下列结构用于评审，2026-12-25 已接入其中的运行路径，实际字段见当前数据字典，客户端仍用原投影。[当前数据字典](subagent.md) · [目标状态表](../architecture/subagent-12-state.md) · [目标任务图](../architecture/subagent-13-planning.md)

## 身份和持久化

| 名称 | 分配者与范围 | 何时改变 |
|---|---|---|
| sessionId、runId、inputId | 当前会话与父轮，继续由主服务生成 | 新轮或新输入产生新来源记录，不能作为后台工作流主键 |
| workflowId | WorkflowStore 为获准的目标分配 | 同目标追加、换执行者、重试不变，另开目标才新建 |
| batchId、parentCallId | 一次提交和配对的父工具调用 | 新调用产生新值，幂等重放复用原映射 |
| planRevision | 工作流内单调递增，从 1 开始 | 整批补丁提交成功才增加 |
| taskId、taskKey | 服务端稳定 ID 与工作流内可读键 | 重试保留，改变交付责任新建 ID 与键，保留 replaces |
| taskVersion | 单任务的并发版本，从 1 开始 | 接受状态或调度条件变化后递增，用于抵挡过期领取 |
| attemptId、epoch | 领取时创建新尝试及单调增加的任务执行代次 | 重试或进程接管增加，正常等待唤醒保持 |
| outputId、version | 工作流内唯一输出槽及其单调版本 | 内容或证据绑定改变发布新版本，旧版本只读 |
| waitId、seq | 一次等待的唯一令牌，工作流事件的连续提交序号 | 重新等待生成新令牌。工作流序号与 SSE 帧和 TaskBoard 游标独立 |

### 拟议 TypeScript 结构

所有对象为普通结构，无继承。字段默认必填，带问号的字段缺省表示尚无该值。绝对时间均为毫秒。示例使用字符串 ID，跨模块传入时由运行时校验归属和类型。

```ts
type WorkflowState = "draft" | "active" | "pausing" | "paused" | "stopping"
  | "succeeded" | "partial" | "failed" | "cancelled"
type TaskState = "pending" | "ready" | "active" | "waiting" | "verifying"
  | "blocked" | "paused" | "stopping" | "succeeded" | "failed" | "cancelled" | "skipped"
type AttemptState = "leased" | "executing" | "waiting" | "verifying" | "stopping"
  | "succeeded" | "partial" | "failed" | "timed-out" | "cancelled" | "interrupted"
  | "superseded" | "paused"
type StopIntent = "pause" | "cancel" | "timeout" | "replan"
type Budget = { tokens: number, toolCalls: number, attempts: number }
type Owner = { userId: string, sessionId: string }
type Workflow = {
  id: string, owner: Owner, state: WorkflowState, goal: string, planRevision: number, stopIntent?: "cancel" | "timeout",
  lifetime: "turn" | "background", handedOffAt?: number, deadline: number,
  limit: Budget, used: Budget, reserved: Budget, synthesisReserve: Budget,
  required: string[], allowPartial: boolean, seq: number
}
type OutputRef = { taskId: string, outputId: string, version: number, digest: string }
type InputGroup =
  | { kind: "all" | "first_success", outputs: string[] }
  | { kind: "quorum", outputs: string[], count: number, independenceKey: string }
  | { kind: "stage", output: string, mode: "fact" | "artifact" }
  | { kind: "order", predecessor: string }
type TaskSpec = {
  key: string, purpose: string, role: "research" | "analysis" | "implementation" | "review",
  materials: string[], inputs: InputGroup[], outputs: string[], acceptance: string[],
  tools: string[], writePaths: string[], priority: 0 | 1 | 2 | 3, limit: Budget,
  scopeFingerprint: string, replaces?: string
}
type Wait =
  | { id: string, kind: "retry_backoff", retryAt: number, expiresAt: number }
  | { id: string, kind: "capacity" | "write_lock" | "approval" | "message" | "user_input" | "final_input",
      target: string, attemptId: string, resume: "active" | "verifying", expiresAt: number }
type Task = {
  id: string, workflowId: string, spec: TaskSpec, state: TaskState, taskVersion: number,
  epoch: number, activeAttemptId?: string, wait?: Wait, blocker?: string, stopIntent?: StopIntent,
  queuedAt?: number, retryAt?: number, used: Budget, deadline: number
}
type Attempt = {
  id: string, taskId: string, epoch: number, executor: string, state: AttemptState,
  planRevision: number, claimedTaskVersion: number, inputs: OutputRef[], checkpointRef?: string, startedAt: number,
  endedAt?: number, phase?: "initializing" | "model" | "tool" | "verify", used: Budget
}
type Output = OutputRef & {
  attemptId: string, state: "provisional" | "accepted" | "invalidated",
  evidenceRefs: string[], contentRef: string
}
type Command = {
  id: string, owner: Owner, workflowId: string, expectedRevision: number, fingerprint: string
}
type TaskEvent = {
  workflowId: string, taskId: string, taskVersion: number, seq: number,
  attemptId?: string, epoch?: number, waitId?: string, commandId: string,
  kind: string, at: number, detailRef?: string
}
```

- **Workflow**  服务端从已授权提交生成，draft 尚无正式 revision，使用 0。used、reserved、seq 初始为零，allowPartial 默认 false。只有背景授权生效才写 handedOffAt。required 引用必需输出。WorkflowStore 独占持久写入。
- **TaskSpec**  编译器把示例中的 key、output、check、writes 和具名输入转换为实际引用和数组。输出 ID 必须能解析到当前版本的唯一生产者。stage 的 mode 由已验证的输出类型确定。priority 缺省 0，写范围和工具缺省空，不能依赖空列表扩大权限。角色预算取授权上限、工作流余量和显式上限的交集。工作说明、必要材料、验收及允许的工具描述才进入子模型。
- **Task**  pending 初始 epoch 为 0。TaskMachine 管理状态、阻塞、停止意图和重试时间。wait 只在 waiting 存在，退避时不允许 activeAttemptId。ready 的资源短缺由运行时索引推导。结束时清空活动引用，保留历史、来源和已耗预算。
- **Attempt、Output**  claim 时冻结任务版本对应的输入和授权。claimedTaskVersion 仅作领取审计，每次续步使用最新 taskVersion，按尝试累积实际消耗。旧尝试关闭后只读。候选引用不进入正式消费者。阶段内容与最终内容相同才可沿用版本，变更须重新核对内容与证据。外部文件在交接时再核对磁盘，digest 不替代读权限。
- **事件**  kind 在状态表白名单内，观测事件使用独立类别，不得触发状态变更。at 使用服务端时钟。commandId 与请求指纹联合检查。执行器事件要求 attemptId 与 epoch，唤醒还要求 waitId。客户端只拿授权展示字段和回放游标，不拿可伪造身份的内部令牌。

### 存储和所有权

| 目标表或索引 | 键及约束 | 消费方式 |
|---|---|---|
| workflows、workflow_plans | workflowId 主键，计划唯一键 (workflowId, planRevision)，持有 owner、预算、来源批次和交付要求 | 计划快照不可修改，工作流指向当前版本 |
| workflow_tasks、workflow_inputs | taskId 主键，(workflowId, taskKey) 唯一。按生产者和输出建立反向索引 | 保存当前快照。输入随计划版本切换，不能引用其他会话 |
| workflow_attempts | attemptId 主键，(taskId, epoch) 唯一，按 endedAt 为空建活动尝试唯一索引 | claim 与关闭尝试均和 Task 同一事务，检查点只归当前代次 |
| workflow_outputs | (workflowId, outputId, version) 唯一，记录生产者和尝试 | 模型得到允许读取的正文、引用和证据，不能按路径跨域读取 |
| workflow_events、workflow_commands | (workflowId, seq) 和 (workflowId, commandId) 各自唯一 | 事务内登记变更和去重回执，提交后通知。事件缺口回读快照 |
| 旧 subagent_tasks、subagent_mail | 历史行和外键保持。由 workflow_legacy_ids 记录稳定 taskId 和兼容行 ID 的关联 | 现有信件外键指向 subagent_tasks。新引擎为每个任务建立稳定兼容行，在同一事务内更新兼容投影，后续尝试记录在 workflow_attempts。旧扫描器须排除由新引擎托管的兼容行 |

新表以工作流为归属根，访问时关联 sessions.user_id。删除会话时按现有规则级联，长期事件压缩必须保留快照基线、有效去重键与未确认写入。数据库只存可重建信息。Promise、AbortController、Timer、模型流、审批回调和订阅集合由当前进程创建，在成功、取消和异常路径释放。不可把网络连接、密钥或系统路径放进事件载荷。

## 接口与交付顺序

以下路径是候选模块位置，均相对 `packages/subagent/`。先在现有功能目录内拆分职责，独立模块另建时配套直属 src 和 test。

| 候选文件 | 输入 → 输出 | 调用与失败行为 |
|---|---|---|
| subagent-contract/src/task-machine.ts | reduce(task, event, facts) → 下一快照及待提交效果或拒绝原因 | 同步纯函数。传入事实含当前时刻和资源核验结果，不读数据库、不启动计时器 |
| subagent-orchestration/src/plan-compiler.ts | compile(goal, draft, grants, previous) → 已解析图或带字段位置的错误集合 | 材料读取异步，图检查同步。拒绝整批时不启动子任务 |
| subagent-orchestration/src/workflow-engine.ts | submit、patch、evaluate → 计划版本、任务映射、就绪变化和缺口 | 校验归属并调用 Store，冲突要求重读。只通知受影响后继 |
| subagent-orchestration/src/task-scheduler.ts | wake(event)、pump() → 可领取候选和续步 | 同步选取，异步运行。冲突释放预留，资源不足登记下一唤醒源 |
| subagent-recovery/src/workflow-store.ts | commit(command, expected, change) → 回执和事件序号 | 同步事务，版本比较、预算和去重一起更新。返回后才能触发外部动作 |
| subagent-child/src/agent-runtime.ts | execute(attempt, scope, signal) → 异步阶段事件、证据和候选 | 复用原模型和业务工具。异常、终止时撤销监听并清理当前代次 |
| subagent-orchestration/src/result-verifier.ts | verify(candidate, bindings, checks) → 接受、补证、换版或拒绝 | 文件读取在事务外。提交时复查绑定版本，对不确定外部写入要求人工核验 |

## 实施验收矩阵

下表保留原验收标准。2026-12-25，基于 `7b764b5` 加工作区变更，已用自动化用例覆盖重复派发、唯一活动尝试与旧版本拒绝、取消竞争、并发容量、阶段换版、审批重建、写后中断、进程重启、旧投影修复和跨用户隔离。暂停退避目前仅作纯状态机测试。未验证多 Host 竞争、任意等待条件混合成图或全量生产迁移。验证入口见[测试索引](subagent-tests.md)。

| 场景 | 必须观察到的结果 |
|---|---|
| 相同输入重复派发、同键异参 | 前者读原 ID，后者拒绝，预算和写入均不重复 |
| 两个调度者同时领取 | 唯一活动尝试，输方释放全部预留 |
| 取消和成功先后交错、暂停升级取消 | 第一个有效提交决定终态，过期事件不能回流 |
| 单模型槽、父等 C、C 等 A、A 提问 | 释放模型槽，打断父等待，答复只消费一次 |
| A 持锁等 B，B 必须写 A 的路径 | 拒绝闭环，返回具体等待链，不靠超时碰运气 |
| first_success 与 quorum 出现快失败 | 快失败可唤醒观察者，不满足成功条件。无解立即报告 |
| 临时事实换版或文件被外部替换 | 只读消费者重算或阻塞，正式后继拿不到旧候选 |
| 计划变化而无关节点仍运行 | 未受影响的有效尝试可以结算，旧图中的过期领取失败 |
| 暂停退避、恢复、超期、预算不足 | 退避与期限均保留，重试不刷新额度 |
| 事务提交后通知前崩溃 | 重建索引并补读事件，同一输出只提交一次 |
| 写入后回执前崩溃、丢失审批 | 隔离目标、复核磁盘、审批重新发起，无盲目重放 |
| 旧任务、旧信件、跨用户引用、新旧引擎回退 | 历史可读，拒绝越权，每个工作流只有一个执行引擎 |

## 2026-12-25 V3 分段验收（`cbfd0f0` 加本轮修改）

| 方向 | 本轮已验证 | 边界 |
|---|---|---|
| V3.1 评测 | 真实 SQLite 轨迹、依赖顺序、连接峰值和缺失回执 | 尚无新一轮真实模型成绩 |
| V3.2 身份 | 目标关联多批、受控重试继承逻辑 ID | 物理记录与生命周期仍按批次管理 |
| V3.3 预算 | 目标下子任务四维预留与原子回滚 | 未计入父模型价格、费用或跨批总时限 |
| V3.4 拆解 | 同父轮相同输入范围、计划和验收的独立只读任务换键检测 | 不做语义相似度推断或自动拆分 |
| V3.5 事实依赖 | 唯一只读来源的显式交接及失败关闭 | 不支持任意多上游部分验收，整组恢复保留严格检查 |
