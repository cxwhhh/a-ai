---
title: 子 Agent 管理页与子对话菜单提示交互（历史档案）
domain: ui
kind: history
status: superseded
truth_source: false
superseded_by: docs/domains/ui/SPEC.md
packages: [packages/ui]
updated: 2026-12-28
---

# 子 Agent 管理页与子对话菜单、提示交互

> 日期：2026-12-28（`c805ad3`、`e006e16` 工作区） · 所属分支：`a-ai-feat-ui`
> 本篇抽离整合了原 `subagent-01-entry.md`、`reference/subagent.md`、`reference/subagent-functions.md`、`reference/subagent-tests.md` 及 `diagrams/subagent/README.md` 中的管理页（`SubagentConsole`）与子对话加号菜单/错误提示（`ComposerMenu`）全部内容与 2 张 Mermaid 流程图。

## 一、管理页与子对话菜单架构说明

## 2026-12-28 · 子 Agent 管理页（c805ad3 工作区）

> **目标拆分归属**：本节记录的右侧独立线程管理页与线程列表能力，在 2026-12-29 目标定义中归属「体系 B：项目线程」（待后续源码按会话类型门控收敛）。

RightWorkbench 在 agents 页签挂载 SubagentConsole，线程来源仍为 useSubagentSession。管理页只切换组件正文，文件夹与统计不会派发 OPEN_TAB。默认线程列表共用 ThreadName，审批和异常提示跨视图保留。统计计算当前已加载的线程和会话产出，未加载的分页不计入。文件树按需挂载，useFile 在目录关闭或切换视图时取消读取。新建按钮只调用 onCreateSubagent，模型选择位于对话草稿。见[工作台线程视图](#三流程图工作台线程视图与子对话菜单)。

## 2026-12-28 · 管理页提示和子对话加号（e006e16 工作区）

> **目标拆分归属**：本节记录的独立子对话窗口与管理页交互能力，在 2026-12-29 目标定义中归属「体系 B：项目线程」（待后续源码按会话类型门控收敛）。

SubagentConsole 按会话挂载。停止和重试错误保存在组件内部，加载错误来自 useSubagentSession。关闭当前提示只影响展示，轮询、任务状态及上游关系不变。操作失败优先展示，关闭后仍可单独处理加载错误。相同加载错误持续发生时不重复提示，恢复或错误内容变化时解除隐藏。主动刷新可重新显示当前加载错误。

主、子对话共用 ChatPane 的加号按钮、Portal 菜单和文件输入框实现，每个实例仍单独持有附件和草稿。Workspace 通过 RightWorkbench 和 SubagentConversation 传递菜单回调。三个设置入口打开现有全局设置页。子对话打开快速选择器时，workbenchReducer 在 quickOpen 记录来源子页签。选择文件或产出时，来源仍为活动页签就交给 SET_LINKED_VIEW，在现有子对话内查看。主对话和通用快捷键沿用 openView。见[交互图](#三流程图工作台线程视图与子对话菜单)。

---

## 二、局部状态、函数索引与浏览器检查

## 2026-12-28 · 管理页局部状态（c805ad3 工作区）

`packages/ui/src/components/subagent/SubagentConsole.tsx` 持有以下 React 状态，均为必有值，仅在当前组件实例内修改。卸载后重建，不进工作台持久化快照、服务端或模型。

| 名称 | 类型和初值 | 写入与消费 |
| --- | --- | --- |
| view | `"threads" \| "files" \| "stats"`，初值 threads | 文件夹和统计按钮切换，再点当前按钮或左侧返回键回到列表。正文互斥，切换时重置滚动容器。 |
| fileTab | `"tree" \| "outputs"`，初值 tree | 文件分段按钮决定展示 FileTree 或产出与变更。离开文件视图保留分段值，卸载文件树会清空展开状态。 |
| treeRev | `number`，初值 0 | 刷新时加一，和父组件 refreshKey 拼接后交给 FileTree。目录组件卸载会取消 useFile 请求。 |

## 2026-12-28 · 管理页入口（c805ad3 工作区）

- `packages/ui/src/components/subagent/SubagentThreads.tsx` 的 `ThreadName({task: SubagentThread})` 同步返回图标及省略名称的 JSX，供预览、汇总、管理页共用，无请求或定时器。
- `packages/ui/src/components/subagent/SubagentConsole.tsx` 的 `SubagentConsole(props)` 在 agents 页签内同步渲染列表、文件或统计。顶部刷新触发 onRefresh 及 treeRev 递增。加号仅在 enabled 且未归档时调用 onCreateSubagent，模型选择随草稿对话显示。打开具体线程和文件走 onSelect、onOpenView。停止和重试仍由异步 stopTask、retryTask 管理，失败显示 actionError，finally 清 busyId。

## 2026-12-28 · 子对话菜单与关闭提示（e006e16 工作区）

- `packages/ui/src/components/chat/ChatPane.tsx` 的 `ComposerMenu` 为浏览器内同步回调接口，必填 `onOpenWorkspace(): void` 与 `onOpenSettings(tab: "skills" | "memory" | "agent"): void`，无缺省实现。`Workspace.tsx` 构造，`RightWorkbench.tsx` 和 `SubagentConversation.tsx` 透传，主子 ChatPane 共用。上传仍走当前实例 onAttach。syncAddMenuPos 读取已挂载菜单高度、按钮矩形及窗口尺寸，打开或调整窗口时更新位置，关闭后沿用原监听器清理。
- `packages/ui/src/components/workspace/workbench-fsm.ts` 的 SET_QUICK_OPEN 增加 `fromSubagent?: boolean`，省略时走普通路径。`RightWorkbenchState.quickOpen` 必填，类型为 `boolean | { subagentTabId: string }`，初始 false，普通打开为 true。来源是当前活动的子页签时记录其字符串 id。Workspace 使用该 id 选择 SET_LINKED_VIEW 或 openView，关闭和会话恢复清为 false，toPersistedWorkbench 不序列化此字段。
- `packages/ui/src/components/subagent/SubagentConsole.tsx` 中 `dismissedLoadError: string` 初始为空，仅保存当前被关闭的加载错误文本。与 props.error 相等时隐藏加载提示。上游错误变化、手动刷新或会话重挂载后重置。操作错误通过 setActionError 清空，下一次失败可再次显示。上述界面状态均不进入模型输入、服务端任务记录或跨进程协议。

## 2026-12-28 · 管理页浏览器检查（c805ad3 工作区）

临时 Chromium 夹具挂载实际 RightWorkbench，检查 920px 深色、345px 浅色、图标次序、创建与选中回调、文件懒加载与刷新、切换统计、两种返回方式和工作区标签数。通过，夹具未纳入常驻单测。工作台状态回归见 `packages/ui/test/ui-logic.test.mjs`。

## 2026-12-28 · 子对话菜单及管理提示（e006e16 工作区）

`packages/ui/test/ui-logic.test.mjs` 在工作台导航用例检查子页签打开快速选择器时记录来源且页签数不变，关闭后普通打开不沿用来源。一次性 Chromium 夹具挂载 RightWorkbench，使用受控的重试、上传和菜单回调。覆盖 914px 深色和 345px 浅色、错误关闭与重现、相同加载错误隐藏、跨视图、新错误提示、键盘关闭、五项菜单、上传目标、草稿、归档禁用及聚焦弹窗。另以 390px 高度验证附件上传后快速重开菜单的位置。未向真实服务提交附件或操作用户任务。

---

## 三、流程图：工作台线程视图与子对话菜单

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
