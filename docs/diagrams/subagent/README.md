# Subagent 高清架构图册

> 源码基线：`feat/subagent-recovery` · `f1b2dd3851311171dab35f1ef6bb667ade3ba3c4` · 2026-12-02（JST）。静态源码阅读，未执行项目测试。

SVG 可无损放大；PNG 为 3600 像素宽。图内字段与调用来自本版本源码，箭头为标注的主要流程，非完整 AST 或运行 trace。

| 编号 | SVG | PNG | 分辨率 |
|---|---|---|---|
| 00-overview | [SVG](00-overview.svg) | [PNG](00-overview.png) | 3600 × 4324 |
| 01-entry | [SVG](01-entry.svg) | [PNG](01-entry.png) | 3600 × 3650 |
| 02-orchestration | [SVG](02-orchestration.svg) | [PNG](02-orchestration.png) | 3600 × 3789 |
| 03-contract | [SVG](03-contract.svg) | [PNG](03-contract.png) | 3600 × 3184 |
| 04-guardrails | [SVG](04-guardrails.svg) | [PNG](04-guardrails.png) | 3600 × 3859 |
| 05-child | [SVG](05-child.svg) | [PNG](05-child.png) | 3600 × 3859 |
| 06-recovery | [SVG](06-recovery.svg) | [PNG](06-recovery.png) | 3600 × 3859 |
| 07-data-model | [SVG](07-data-model.svg) | [PNG](07-data-model.png) | 3600 × 3928 |
| 08-recovery-checks | [SVG](08-recovery-checks.svg) | [PNG](08-recovery-checks.png) | 3600 × 2520 |
| 09-async-delegation | [SVG](09-async-delegation.svg) | [PNG](09-async-delegation.png) | 3600 × 2520 |
| 10-workflow | [SVG](10-workflow.svg) | [PNG](10-workflow.png) | 3600 × 2520 |

图 08 对应 `2d0e5a0` 加 2026-12-13 的本地实现。图 00 至 07 保留原有版本，恢复与验收细节以图 08 为准。

图 09 与图 10 对应 `adfd6e1` 加 2026-12-24 工作区的异步协作实现。旧图中的整批收件箱适用于默认同步模式。图 10 详列恢复、阶段核对和动态调度。

## 14 · 已实现的工作流路径

[SVG](14-runtime.svg) · [PNG](14-runtime.png) · 3600 × 2520 · 2026-12-25，`7b764b5` 加工作区修改。图 14 更新图 02 的类与文件边界，按计划、调度、等待、提交、恢复划分职责。对应[运行机制](../../architecture/subagent-11-core.md#runtime)。

## 11 至 13 · P0 目标设计与示例

基于 `b7a2098` 的 2026-12-24 设计提案。图 12 仅展示主要路径，完整条件以[转换表](../../architecture/subagent-12-state.md)为准。

| 编号 | SVG | PNG | 分辨率 |
|---|---|---|---|
| 11 核心架构 | [SVG](11-core.svg) | [PNG](11-core.png) | 3600 × 2520 |
| 12 任务状态机 | [SVG](12-state.svg) | [PNG](12-state.png) | 3600 × 2520 |
| 13 任务拆解 | [SVG](13-planning.svg) | [PNG](13-planning.png) | 3600 × 2520 |

## 15 · 请求计时和反馈（2026-12-25，`243ccba` 工作区）

```mermaid
flowchart LR
  subgraph I["Stage I  领取容量"]
    Q(等待连接槽位) --> G(取得额度)
  end
  subgraph II["Stage II  模型请求"]
    G --> T(首片 90 秒)
    T -->|有效片段| S(流中空闲 45 秒)
    T -->|首片超时| R{本步可重试}
    R -->|至多一次| Q
  end
  subgraph III["Stage III  结算"]
    R -->|否| E(超时)
    S -->|停滞| E
    S -->|正常完成| V(核验证据)
    F(连接并发反馈) -.-> G
  end
  T -.-> F
  S -.-> F
  classDef input fill:#475569,color:white
  classDef model fill:#4F46E5,color:white
  classDef check fill:#D97706,color:white
  classDef run fill:#0D9488,color:white
  classDef result fill:#7C3AED,color:white
  classDef risk fill:#E11D48,color:white
  class Q input
  class T,S model
  class R check
  class G,F run
  class V result
  class E risk
  style I stroke-dasharray:5 4
  style II stroke-dasharray:5 4
  style III stroke-dasharray:5 4
```

图中展示普通子模型请求的默认值。任务总时限与取消信号贯穿所有阶段。虚线表示连接级反馈，实线表示执行顺序。

## 16 · 非法参数的历史回放路径（2026-12-25，`243ccba` 工作区）

```mermaid
flowchart LR
  subgraph A["Stage I  入站校验"]
    I(工具调用) --> C{参数可解析}
    C -->|否| E(拒绝执行并反馈位置)
    C -->|是| V(权限与契约校验)
  end
  subgraph B["Stage II  回执与回放"]
    E --> H(保存原文和错误回执)
    H -.-> O(构造出站副本)
    O --> R(非法参数用空对象占位)
    R --> N(下一轮模型请求)
  end
  N -->|新的调用| I
  classDef src fill:#475569,color:white
  classDef check fill:#D97706,color:white
  classDef error fill:#E11D48,color:white
  classDef data fill:#7C3AED,color:white
  classDef run fill:#0D9488,color:white
  classDef model fill:#4F46E5,color:white
  class I src
  class C check
  class E error
  class H data
  class O,R,V run
  class N model
  style A stroke-dasharray:5 4
  style B stroke-dasharray:5 4
```

虚线表示只读取历史。回放副本不进入工具执行入口。

## 跨批准入及事实交接（2026-12-25，`cbfd0f0` 加本轮工作区修改）

以下增量图对应本轮运行路径。原图册保留各自的历史基线。

```mermaid
flowchart TD
  subgraph I["Stage I · 登记事务"]
    A(用户输入与批次) --> B(编译计划) --> C(核对重复与目标预算)
    C -->|拒绝| D(整批回滚)
  end
  subgraph II["Stage II · 异步执行"]
    C -->|提交| E(领取模型额度)
    E --> F(上游结算)
    F --> G(整体或指定事实验收)
    G -->|不足| H(阻塞消费者)
    G -->|通过| J(绑定版本并交接)
  end
  subgraph III["Stage III · 观测"]
    E -.-> K(请求轨迹)
    J -.-> L(工作流事件与尝试)
  end
  classDef input fill:#475569,color:white
  classDef plan fill:#4F46E5,color:white
  classDef check fill:#D97706,color:black
  classDef run fill:#0D9488,color:white
  classDef store fill:#7C3AED,color:white
  classDef risk fill:#E11D48,color:white
  class A input
  class B plan
  class C,G check
  class E,J run
  class F,K,L store
  class D,H risk
  style I stroke-dasharray:5 5
  style II stroke-dasharray:5 5
  style III stroke-dasharray:5 5
```

## 2026-12-26 · 09 补充时序（703728f 工作区）

早期图件保留各自提交基线。当前联调时序如下。实线为调度，虚线为状态反馈。

```mermaid
flowchart LR
  subgraph I["Stage I · 计划"]
    U[口语目标] --> P[父模型] --> C[PlanCompiler]
  end
  subgraph II["Stage II · 同批联调"]
    C --> A[编码分支]
    C --> B[测试分支等待]
    A -. READY 或 FIXED .-> B
    B --> T[运行测试]
    T -. FAIL .-> A
  end
  subgraph III["Stage III · 结算"]
    T --> V[核验测试终态与退出码]
    V -. PASS .-> A
    A --> D[汇总两端验收]
    V --> D
    T -. 修复超限 .-> X[停止联调]
  end
  classDef input fill:#475569,color:#fff
  classDef plan fill:#4F46E5,color:#fff
  classDef check fill:#FDE68A,color:#78350F
  classDef run fill:#0D9488,color:#fff
  classDef result fill:#7C3AED,color:#fff
  classDef stop fill:#E11D48,color:#fff
  class U input
  class P plan
  class C,V check
  class A,B,T run
  class D result
  class X stop
```

<a id="workspace-threads"></a>

### 2026-12-28 · 已接入的工作台线程视图（c805ad3 工作区）

```mermaid
flowchart LR
  subgraph A["Stage I · 工作台"]
    List[SubagentConsole] --> Store[useSubagentSession]
    List --> Mode{view}
    Mode --> Threads[线程列表]
    Mode --> Files[文件树或产出]
    Mode --> Stats[已载入线程统计]
    Threads -->|打开线程| Detail
    Detail[SubagentConversation]
  end
  subgraph B["Stage II · 会话授权"]
    Get[GET 线程与详情]
    Patch[PATCH 人工核对]
  end
  subgraph C["Stage III · 数据来源"]
    Runtime[审批服务]
    DB[(工作流与写锁)]
  end
  Store --> Get
  Detail --> Get
  Detail --> Patch
  Patch --> DB
  DB -.-> Get
  Runtime -.-> Get
  Get -.-> Store
  Get -.-> Detail
  Detail -.->|syncTask| Store
  classDef ui fill:#EEF2FF,stroke:#4F46E5,color:#312E81
  classDef gate fill:#FFFBEB,stroke:#D97706,color:#78350F
  classDef data fill:#F5F3FF,stroke:#7C3AED,color:#4C1D95
  class List,Detail,Store ui
  class Mode gate
  class Threads,Files,Stats data
  class Get,Patch gate
  class Runtime,DB data
  style A stroke-dasharray:5 3
  style B stroke-dasharray:5 3
  style C stroke-dasharray:5 3
```

<a id="agent-composer-menu"></a>
### 子对话菜单与管理提示（2026-12-28，e006e16 工作区）

```mermaid
flowchart LR
  subgraph A["Stage I · 入口"]
    M["主对话"] --> P["ChatPane 加号"]
    C["子对话"] --> P
    E["管理页错误"] --> D["关闭提示"]
  end
  subgraph B["Stage II · 处理"]
    P --> U["各自的 onAttach"]
    P --> S["设置页"]
    P --> Q{"快速打开来源"}
    D --> H["清除操作提示或隐藏加载错误"]
  end
  subgraph F["Stage III · 文件或产出"]
    Q -->|当前子页签| L["SET_LINKED_VIEW"]
    Q -->|普通打开| V["openView"]
  end
  classDef input fill:#475569,color:#fff
  classDef core fill:#4F46E5,color:#fff
  classDef check fill:#D97706,color:#fff
  classDef run fill:#0D9488,color:#fff
  classDef view fill:#7C3AED,color:#fff
  classDef error fill:#E11D48,color:#fff
  class M,C input
  class P,D core
  class Q check
  class U,S run
  class H,L,V view
  class E error
  style A stroke-dasharray:5 3
  style B stroke-dasharray:5 3
  style F stroke-dasharray:5 3
```

### 2026-12-29 · 运行中输入与子任务输出的界面路径（c68739c 工作区，已实现）

```mermaid
flowchart LR
  subgraph A["Stage I · 输入框"]
    I[主对话或线程] --> C{运行中且无草稿和附件}
    C -->|是| T[停止按钮]
    C -->|否| S[提交按钮]
    Q[canSend] -.控制可用性.-> S
  end
  subgraph B["Stage II · 文件打开与刷新"]
    O[子任务 outputFiles 和工具回执] -.-> P[resolveFileName]
    P --> W[Workspace.openView]
    W --> V[Canvas]
    V -->|父目录| W
    R[刷新键] -.-> F[文件树与正文 useFile]
    V --> F
    F -->|路径不存在且无快照| H[可用时显示历史改动]
  end
  classDef input fill:#475569,color:#fff
  classDef logic fill:#4F46E5,color:#fff
  classDef guard fill:#D97706,color:#fff
  classDef run fill:#0D9488,color:#fff
  classDef output fill:#7C3AED,color:#fff
  classDef error fill:#E11D48,color:#fff
  class I,O,R input
  class P,W logic
  class C,Q guard
  class S,T,F run
  class V output
  class H error
  style A stroke-dasharray:5 3
  style B stroke-dasharray:5 3
```
