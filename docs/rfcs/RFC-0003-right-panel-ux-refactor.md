---
title: RFC-0003 · 右侧工作区子 Agent 与产出物 UX 重构方案
domain: ui
kind: rfc
status: proposed
truth_source: false
packages: [packages/ui]
updated: 2026-12-30
---

# 右侧工作区：子 Agent 与产出物 UI 及操作逻辑诊断与重构方案

> **A.ai 重要对话归档** · 2026-12-25 · `feat/ui` · `bc3034e`（本地实施更新：2026-12-25）
>
> 本文基于 `feat/ui` 分支（Commit `bc3034e`）实际源码静态审计整理，完整保留用户原始提问与架构评审结论。文中第 2、3 节记录重构前的实现问题，第 4 节记录目标改进架构。
>
> **实施进展（2026-12-25 本地已落地，未提交）**：已完成 P0 全部项与 P1 核心项，以及 P2 中的多文档 Tab Strip（Keep-Alive 视图缓存）、产出物 → 对话轮次反向锚定（`turnId` + 高亮滚动）与统一自适应子 Agent Store。**尚未实施**：后端主 SSE 流增量推送子 Agent 事件（当前已收敛为会话级单一自适应轮询）、产出物多轮版本下拉切换对比、子 Agent 对话内真实工具流订阅（仍注入 `emptyLiveStore`）。

## 1. 用户原始提问与核心结论

**用户原话**

> 右侧上面的子agent的操作逻辑和右侧的产出物这些，你觉得ui和操作逻辑有什么问题，如果是你，你会往那些方向改进，同时要用专业术语来回复

**核心结论**

当前右上角子 Agent 入口与右侧产出物/工作区面板的核心症结不在单点样式，而在于**信息架构（IA）碎片化、右侧槽位缺乏统一有限状态机（FSM）、实时数据层过度依赖分散短轮询（Short Polling）**，以及**产出物（Artifact）与工作区文件（Workspace File）的抽象边界和视图模式耦合过紧**。

---

## 2. 子 Agent UI 与操作逻辑的问题诊断（当前已实现行为）

1. **信息架构碎片化与心智模型分裂（IA Fragmentation）**
   - 同一会话的子 Agent 能力被拆散在 **4 个割裂入口**：
     1. 右上角 `packages/ui/src/components/subagent/SubagentThreads.tsx` 的 `SubagentThreadTrigger`（悬停只读预览 + 点击打开右侧 `SubagentThreadOverview`）；
     2. 右侧 `packages/ui/src/components/outputs/OutputsCard.tsx`（第 194–241 行）中的 `RunningSubagents` 折叠节（仅按当前 `runId` 展示活跃委派，任务一结束即消失）；
     3. 右侧 `packages/ui/src/components/outputs/WorkspaceTab.tsx`（第 73–79 行）启动页里的“子 Agent”快捷入口；
     4. 左侧栏菜单进入的主画布 `packages/ui/src/components/subagent/SubagentTasks.tsx`（支持新建独立任务、查看契约/验收/证据/阻塞项）。
   - **操作断层**：在 `SubagentThreadOverview` 可进入对话但看不到角色、验收标准与证据，也无法新建/直接终止任务；在 `SubagentTasks` 能管理契约与任务生命周期，却无法下钻进入 `SubagentConversation`。

2. **导航栈不一致与模态打断（Navigation Inconsistency & Modal Interruption）**
   - **返回路径断裂**：从 `SubagentThreadOverview` 点进 `packages/ui/src/components/subagent/SubagentConversation.tsx` 时，`packages/ui/src/components/workspace/Workspace.tsx`（第 100–115 行）会清空 `threadsSessionId`；点击对话头部的 `×` 直接清空 `childView` 关闭整栏，无法回到线程列表；而按 `Esc`（`packages/ui/src/components/workspace/Workspace.tsx` 第 799–802 行）却会强制执行 `setListOpen(true)` 弹出任务面板，指针交互与键盘语义背离。
   - **全屏 `<dialog>` 割裂上下文**：在 `SubagentConversation` 中打开文件/产出物时，会通过 Portal 弹出全屏模态 `<dialog className="subagent-output-dialog">`（左栏上下分屏预览+源码，右栏重挂对话）。这不仅遮断主 Agent 对话上下文，且头部 `×` 的无障碍标签仍写着 `关闭子 Agent 对话`，实际执行的是 `closePopup`（关闭文件预览）。
   - **隐式微调状态缺乏显式提示（Missing Signifier）**：打开可编辑文件后，发送消息会通过 `revisionPath` 自动变成定向文件微调（`packages/ui/src/components/subagent/SubagentConversation.tsx` 第 53 行），仅靠输入框 placeholder 弱提示，缺少显式的上下文绑定标签（Context Pill）和解绑入口。

3. **系统状态可见性不足与实时链路退化（Visibility & Polling Tearing）**
   - **HITL（人机审批）告警埋没**：子 Agent 处于 `awaitingApproval` 时，右上角 `SubagentThreadTrigger` 无状态徽标（Badge）或主区全局通知；且悬停浮层（`role="tooltip"`, `pointer-events: none`）不可点击、无法直达审批或线程。
   - **终态语义折叠丢失**：`SubagentThreadOverview` 将非活跃任务粗暴归入“待命 / 已暂停”，`completed / failed / timed-out / interrupted` 等关键终态在卡片上被抹平；同时分段控件将“布局切换（卡片/列表）”与“指标面板（统计）”混为互斥项，不符合正交控件规范。
   - **多点短轮询与流式能力丢失**：`SubagentConversation` 复用 `ChatPane` 时注入了 `emptyLiveStore`（`packages/ui/src/components/subagent/SubagentConversation.tsx` 第 168 行），导致实时工具输出与增量流静默丢失；全链路多个组件各自维护 650ms–2200ms 的独立 `setTimeout` 轮询，易产生冗余请求与瞬时状态撕裂（State Tearing），且 `loadOlder` 分页后的旧条目不再随轮询刷新。

---

## 3. 右侧产出物、任务面板与工作区的问题诊断（当前已实现行为）

1. **多态布尔状态爆炸与隐式优先级覆盖（Ad-hoc Boolean Explosion）**
   - 右侧 `.right` 区域由 `view`、`listOpen`、`fromOutputs`、`outputPickerOpen`、`workspaceTabOpen`、`threadsSessionId`、`childView`、`libraryApp` 8 个离散状态拼装（`packages/ui/src/components/workspace/Workspace.tsx` 第 88–108 行），渲染层靠三元瀑布隐式抢占：`workspaceTabOpen > threadsOpen > child > view`（`libraryApp` 则在外部另起 `.right` 覆盖）。
   - **`WorkspaceTab` 定位失真**：“打开新标签页”图标为侧栏开关，内部实际是一个单次跳转启动器（Launcher），既不支持多标签页驻留，点开文件即被销毁；其“对话文件 / 文件变更”子页与 `Canvas` 内置 `packages/ui/src/components/outputs/FileTree.tsx`、对话内 `TurnFileChanges` 高度重复。
   - **布局 hack 与响应式跳跃**：仅开任务面板时，`packages/ui/src/components/chat/ChatPane.css`（第 516 行）通过 `.head-actions.over-panel { position: fixed; top: 0; right: 12px }` 把主对话按钮漂移到右侧面板上方，与 `OutputsCard` 自带的 `输出 ×` 形成双重关闭/控制头；同时 `packages/ui/src/components/workspace/useWorkspaceLayout.ts`（第 47–63 行）在 `1240px / 1540px` 触发隐式联动折叠与 `fromOutputs` 记忆回弹，可预测性差。

2. **产出物抽象混杂与视图模式耦合（Abstraction Leakage & Mode Coupling）**
   - **时间作用域混排**：`OutputsCard` 同一面板内，“输出”与“已使用”是 **Session-scoped**，“进度”是 **Turn-scoped**（`lastTaskSteps`），中间的“子 Agent”是 **Run-scoped**，三者时间粒度不一致却无边界标识。
   - **预览 / 源码 / Diff 三态纠缠**：在 `packages/ui/src/components/outputs/Canvas.tsx`（第 164–185 行）中，可预览文件（HTML/MD/SVG）屏蔽了“改动（Diff）”Tab（`!canToggle && total`），切到“源码”时却隐式渲染 `FileDiff` 替代完整源码，导致用户无法独立选择“看预览 / 看完整源码 / 看 Diff”。
   - **微缩预览信噪比低且渲染开销高**：`OutputsCard` 宽 272–300px 下排两列缩略图，文本卡仅 7.5px 字号几乎不可辨识；网页产出物直接实例化 960px 缩放的 `packages/ui/src/components/outputs/WebThumbnail.tsx` `<iframe>` + `ResizeObserver`，多产出展开时渲染开销大。
   - **无多文档驻留与反向溯源**：右侧 `Canvas` 为严格单槽位，切换查看子 Agent 或其他文件后立即卸载，丢失文件树展开态、滚动位置和查看 Tab；且点击产出物无法双向锚定（Scroll-to-Message）回生成它的对话轮次；`packages/ui/src/components/outputs/ArtifactsPage.tsx`（第 127–130 行）中普通产出跳转回原对话、而 `WorkspaceApp` 留在当前页侧滑打开，同列表交互契约不统一。

---

## 4. 目标改进架构与演进方向（目标设计方案，尚未实现）

建议将右侧整体升级为 **统一工作台（Unified Right Workbench）**：以**单一有限状态机**统筹视图拓扑，以 **Event-Driven Store** 取代多点短轮询，并通过 **多标签页（Tab Strip）+ 主从视图（Master-Detail）** 消除割裂。

```mermaid
flowchart LR
  subgraph S1["Stage I · 顶栏统一入口 & 全局信号"]
    direction TB
    Dock["Workbench Segmented Switcher<br/>产出 · 子 Agent · 追踪"]:::slate
    Badge["全局 HITL 审批提醒 / 活跃计数 Badge"]:::rose
  end

  subgraph S2["Stage II · 显式工作台状态机 (RightWorkbenchFSM)"]
    direction TB
    FSM["Discriminated Union State<br/>closed | dock | split + NavStack"]:::indigo
    Tabs["Multi-Tab Strip (Keep-Alive)<br/>Artifact / File / SubagentChat"]:::amber
    QuickOpen["Quick Open (Cmd+P)<br/>替代单槽 WorkspaceTab 启动器"]:::amber
  end

  subgraph S3["Stage III · 正交业务视图"]
    direction TB
    MD["Subagent Master-Detail<br/>列表+终态筛选 → 面包屑下钻详情<br/>(Chat / Contract / Changes)"]:::teal
    Canvas["解耦三态 Canvas<br/>Preview | Source | Diff + Version"]:::teal
    Activity["明确作用域的执行追踪<br/>Turn Steps / Session Context"]:::teal
  end

  subgraph S4["Stage IV · 实时事件与状态同步层"]
    direction TB
    SSE["Unified SSE / Event Bus<br/>subagent_delta / status / approval"]:::violet
    Store["Normalized Client Store<br/>消除 5 处独立 Polling 与状态撕裂"]:::violet
  end

  Dock --> FSM
  Badge -.->|"一键直达审批"| MD
  FSM --> Tabs
  QuickOpen --> Tabs
  Tabs --> MD
  Tabs --> Canvas
  FSM --> Activity
  Canvas <-->|"非模态 Linked Split + Context Pill"| MD
  SSE --> Store
  Store -.->|"响应式订阅"| Badge
  Store -.->|"响应式订阅"| MD
  Store -.->|"响应式订阅"| Canvas

  classDef slate fill:#F1F5F9,stroke:#475569,color:#0F172A,stroke-width:1.5px
  classDef indigo fill:#EEF2FF,stroke:#4F46E5,color:#1E1B4B,stroke-width:1.5px
  classDef amber fill:#FFFBEB,stroke:#D97706,color:#78350F,stroke-width:1.5px
  classDef teal fill:#F0FDFA,stroke:#0D9488,color:#134E4A,stroke-width:1.5px
  classDef violet fill:#F5F3FF,stroke:#7C3AED,color:#4C1D95,stroke-width:1.5px
  classDef rose fill:#FFF1F2,stroke:#E11D48,color:#881337,stroke-width:1.5px
```

### 4.1 控制面收敛：以显式 FSM + Tabbed Workbench 替代分散状态

- **收敛右上角入口**：移除孤立的“新标签页”按钮及 `position: fixed` 悬浮头 hack，统一为独立右侧容器头部与 3 个正交主模块切换器：`产出与文件`、`子 Agent`（带运行数与审批红点 Badge）、`执行追踪`。
- **建立单一状态源（Single Source of Truth）**：用带判别联合类型的 `RightWorkbenchState` 管理 `mode`、打开的 `tabs[]`、`activeTabId` 与 `navStack`，明确 `Back`（回退栈顶）、`Close Tab`（关当前页签）与 `Close Workbench`（收起整栏）的边界，保证指针与 `Esc` 快捷键语义完全一致。
- **退役伪“新标签页”**：用支持驻留和状态保持（滚动位、目录展开态）的真实 **Tab Strip** 承载多产出物/文件/子 Agent 对话；将路径/URL 快速跳转升格为轻量 `Cmd+P` Quick Open 面板。

### 4.2 子 Agent 体验升级：Master-Detail + 非模态联动 + 事件驱动

- **合并 4 入口为 Master-Detail 控制台**：
  - **Master 视图**：整合原 `SubagentThreadOverview` 与 `SubagentTasks`，按清晰终态（运行中 / 等待审批 / 已完成 / 异常中断）分组与过滤；每行/卡保留角色徽标、真实终态、步数/Token 预算与直接快捷动作（停止 / 重试 / 新建独立任务）；将“统计视角”改为独立的切换开关（Toggle），与“卡片/列表”布局正交。
  - **Detail 视图**：顶部提供 `子 Agent / <线程名>` 面包屑；内部以子 Tab 划分 `对话流`、`契约与验收（Plan / Acceptance / Evidence / Blockers）`、`产出变更`。
- **废除全屏 `<dialog>`，改为非模态 Linked Split**：在子 Agent 对话中点开文件时，在右侧工作台内以非模态分屏（或关联 Tab）呈现，主对话始终可见；在输入框上方以显式 **Context Pill**（如 `微调目标：src/app.tsx ×`）暴露 `revisionPath`，让用户明确感知并可随时取消文件绑定。
- **审批提升与流式同步**：将子 Agent 的 `pendingApproval` 聚合至主会话统一的 `ApprovalDock`（标注子 Agent 名称并支持一键定位），后端通过主会话 SSE 通道增量推送子 Agent 状态变更、文本/工具流与审批事件，前端归口至统一 Store，替代各组件分散轮询。

### 4.3 产出物与文件体系：分层呈现、三态解耦与双向溯源

- **交付成品 vs 工作区文件分层**：产出物面板内通过 Tab 明确区分 `成品（Deliverables）` 与 `工作区文件树（Files）`，同时移除低信噪比的 7.5px 纯文本微缩卡片——仅对网页、SVG、图片保留按需懒加载（`IntersectionObserver`）的视觉缩略图，文档与代码改用紧凑摘要行（标题、类型标签、`+x / -y` 变更统计、快捷下载/定位消息）。
- **解耦 Canvas 的三维视角**：将 `raw` 与 `tab` 重构为显式三态控件：`预览（Preview）` | `源码（Source）` | `改动（Diff +x/-y）`（无改动时隐藏 Diff），并引入版本下拉切换器回看多轮迭代快照，解决可预览文件无法独立看完整纯源码的问题。
- **作用域显式化与双向锚定**：在“执行追踪”面板清晰标明 `本轮步骤` 与 `本会话已使用上下文` 的时间边界；为每个产出物条目绑定生成消息 ID，支持“定位到原对话轮次”，同时统一 `ArtifactsPage` 中所有条目（含 `WorkspaceApp`）的打开/溯源行为。

### 4.4 建议落地优先级（迭代顺序）

| 优先级 | 阶段目标 | 核心改动项 |
| --- | --- | --- |
| **P0** | 架构止血 | 收敛右侧状态为 `RightWorkbenchFSM`；规范化三栏 Header 布局（去除 `.over-panel` 漂移与 `Esc`/`×` 语义冲突）；将子 Agent 审批接入全局告警 |
| **P1** | 体验核心 | 合并 `SubagentThreads` 与 `SubagentTasks` 为 Master-Detail 视图；取消全屏 `<dialog>` 改为非模态联动分屏并显式化 `revisionPath`；解耦 Canvas 三态（Preview / Source / Diff） |
| **P2** | 能力跃升 | 引入多文档 Tab Strip（Keep-Alive）；子 Agent SSE 事件推送替代短轮询；产出物 ↔ 对话轮次的双向锚定与版本历史对比 |

## 2026-12-28 · 工作区进度（c805ad3）

已验收管理页默认 list、文件与统计原位切换、加号创建入口和既有页签数量稳定。浏览器改为右栏接收隔离 Chromium 的真实画面，已用受控网页验证新窗链接回到当前视口、后退和中文输入。公网“你好”触发引擎验证，真实搜索结果点击仍待用户确认。此记录不代表 SSE、常驻浏览历史或版本对比已完成。

## 2026-12-30 · 文件视图阶段验收

右侧文件树、按需目录、路径搜索、源码与 Diff 展示、选行批注加入输入框、文本编辑及冲突保留草稿已落地。Chrome 使用临时会话和真实文件接口验证了宽窄两种布局、切换页签、快捷保存与冲突，合并及分栏 Diff 使用合成的历史编辑事件验证。跨重启草稿恢复、完整历史版本管理与本提案其余目标仍待单独验收。
