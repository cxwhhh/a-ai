---
title: 工作台 UI、显式状态机与右栏网页浏览工程规范
domain: ui
kind: spec
status: current
truth_source: true
packages: [packages/ui, apps/web, apps/desktop]
updated: 2026-12-30
---

# 工作台 UI、显式状态机与右栏网页浏览工程规范

## 1. 职责边界、非目标与硬性红线

- **核心职责**：三栏工作台布局、显式状态机 `workbench-fsm.ts`、主/子共享对话与单按钮流式输入、项目行内线程芯片、右侧线程管理页与对话面板、文件预览/目录树/历史差异、Trace 列表与规划清单卡、1:1 模型与权限选择器、右栏 Chromium 真实网页浏览视口，以及 Web / Electron 桌面端入口。
- **硬性依赖红线**：`packages/ui/src` 与 `apps/web/src` 只能引用浏览器可运行模块及 `packages/protocol/src`（`scripts/check-dependencies.ts` 门禁）。
- **视觉一致性规范**：修改 UI 前必须先参照同类组件与既有 CSS 变量，保持浅/深双主题一致。

## 2. 文件级源码地图

| 源码路径 | 核心导出 / 职责 |
| --- | --- |
| `apps/web/src/main.tsx` | Vite Web 薄入口 |
| `apps/desktop/src/main.cjs` / `preload.cjs` / `titlebar.cjs` / `updates.cjs` | Electron 桌面端三模式外壳、自定义标题栏与自动更新 |
| `packages/ui/src/components/workspace/Workspace.tsx` | 顶层工作台状态枢纽、`hasProjectThreads = Boolean(cur.projectId)` 双轨门控、`openView`、`fileOpenRevision`、`threadFileRevision`、`ComposerMenu` 装配 |
| `packages/ui/src/components/workspace/workbench-fsm.ts` | `workbenchReducer`、`WorkbenchTab`（12 种）、`MAX_TABS=12`、`MAX_NAV=20`、`quickOpen` 子页签来源绑定、`RESTORE_SESSION`、`PURGE_THREAD_TABS` |
| `packages/ui/src/components/workspace/RightWorkbench.tsx` | 右侧工作台页签容器、挂载隔离（`fileSessionId`）、透传 `sessionCommandApproval` |
| `packages/ui/src/components/workspace/BrowserPage.tsx` | 右栏 Chromium 视口、自适应轮询（100ms→500ms→3s）、输入合并队列与断连回收 |
| `packages/ui/src/components/workspace/NewTabPage.tsx` / `browser-search.ts` | 新建标签页、`parseBrowserInput`、IME 提交后触发回车 |
| `packages/ui/src/components/workspace/QuickOpenModal.tsx` | 跨文件/产出/线程快速打开弹窗（记录子页签来源） |
| `packages/ui/src/components/workspace/ContextPopover.tsx` | 右上角总览浮层（含从底栏迁入的「工具与权限」会话控制入口） |
| `packages/ui/src/components/workspace/ChangesPage.tsx` / `SourcesPage.tsx` / `TerminalPage.tsx` | 变更汇总、来源与终端页签 |
| `packages/ui/src/components/chat/ChatPane.tsx` | 主/子共享消息流与输入框（唯一主按钮互斥切换停止/提交、共享 `ComposerMenu` 加号菜单） |
| `packages/ui/src/components/chat/ComposerBar.tsx` | 主输入栏封装，复用 `ModelPicker` 与 `PermissionPicker` |
| `packages/ui/src/components/chat/Markdown.tsx` | Markdown 渲染器（接入 `createRehypeThreadChips` 与 `file-chips`） |
| `packages/ui/src/components/chat/dispatch-match.ts` | `extractDelegationBriefs`、`extractTurnDeliverables`、`extractTurnThreadRefs` |
| `packages/ui/src/components/chat/ApprovalDock.tsx` / `AskCard.tsx` | 人工审批卡片与提问回复卡片 |
| `packages/ui/src/components/subagent/SubagentConsole.tsx` | 右侧线程管理页（`threads` / `files` / `stats` 三视图、可关闭错误提示、缩进二级 Subagent） |
| `packages/ui/src/components/subagent/SubagentConversation.tsx` | 独立线程对话面板（去重后仅异常折叠 `.subagent-write-alert`、支持 `acknowledgeWrites` 解锁、权限覆盖） |
| `packages/ui/src/components/subagent/SubagentThreads.tsx` / `SubagentTasks.tsx` | 共享 `ThreadName` 与 `formatSubagentStatus` |
| `packages/ui/src/components/outputs/Canvas.tsx` / `FileTree.tsx` / `FileDrawer.tsx` | 父目录按钮导航、自动展开祖先目录、缺失文件历史编辑片段回看、`useFile` 取消竞态保护 |
| `packages/ui/src/components/outputs/DirectoryTree.tsx` | 将会话目录转成 Pierre 路径，按需获取下一层并恢复可见选择 |
| `packages/ui/src/components/outputs/FileWorkspace.tsx` / `packages/ui/src/components/outputs/PierreCode.tsx` | 进程内草稿、保存、主题同步、源码和差异选行，以及向当前对话输入框追加批注 |
| `packages/ui/src/components/outputs/OutputsCard.tsx` / `ArtifactsPage.tsx` / `WorkspaceAppCanvas.tsx` | `TurnFileChanges`（唯一文件改动展示入口）、产出物库与 Web 应用画布 |
| `packages/ui/src/components/trace/Trace.tsx` / `SessionTrace.tsx` | 规划清单卡 + 思考/工具轨迹（`read_file` 直开预览、`.io-code` 280px 与 `.tr-think` 320px 限高） |
| `packages/ui/src/components/shared/ModelPicker.tsx` / `PermissionPicker.tsx` | 1:1 复用的模型+思考强度选择器与三级权限胶囊（乐观更新 + 失败回滚） |
| `packages/ui/src/components/settings/SettingsModal.tsx` | 设置中心（模型、连接并发、思考摘要、沙箱联网、技能、存储、用量） |
| `packages/ui/src/lib/client.ts` | 同源 HTTP/SSE 客户端封装（401 跳登录） |
| `packages/ui/src/lib/subagent-store.ts` | `useSubagentSession`（统一轮询线程列表、`syncTask` 局部合并、AbortController 清理） |
| `packages/ui/src/lib/file-chips.ts` / `thread-chips.ts` / `diff.ts` | 短文件名唯一候选定位、HAST 行内线程芯片插件、编辑历史回执合并 |
| `packages/ui/src/lib/live.ts` / `debounced-save.ts` / `theme-palette.ts` | SSE 实时流合并、防抖保存与主题变量 |

## 3. 架构拓扑与端到端流程图

### 图 1 · 三栏工作台组件树、数据流与双轨门控架构图

```mermaid
flowchart TB
  subgraph Root["Stage I · 顶层状态与双轨门控"]
    WS["Workspace.tsx\n(hasProjectThreads = Boolean(cur.projectId))"]
    FSM["workbench-fsm.ts\n(tabs · activeTabId · quickOpen · tabCache)"]
    STORE["useSubagentSession\n(仅项目会话开启轮询)"]
  end

  subgraph Left["Stage II · 左侧栏"]
    SB["Sidebar.tsx\n(项目/普通会话列表 · 仅项目显「线程」菜单)"]
    SET["SettingsModal.tsx\n(全局模型 · 并发 · 沙箱联网 · 技能)"]
  end

  subgraph Mid["Stage III · 中间主对话区"]
    CP["ChatPane.tsx\n(唯一操作位: showStop 互斥停止/提交)"]
    MD["Markdown.tsx\n(createRehypeThreadChips + file-chips)"]
    TR["Trace.tsx\n(规划清单卡 → 思考摘要 ≤320px → read_file 直开预览)"]
    MP["ModelPicker + PermissionPicker\n(乐观更新 + 失败回滚)"]
  end

  subgraph Right["Stage IV · 右侧工作台 (RightWorkbench.tsx)"]
    SC["SubagentConsole (agents)\nthreads / files / stats"]
    SCONV["SubagentConversation (subagent)\n仅异常折叠核验条 + 权限胶囊"]
    CV["Canvas + FileTree (file/artifact)\n父目录按钮 + 缺失文件历史回看"]
    TREE["DirectoryTree · 右侧按需展开"]
    CODE["PierreCode · 源码 / 对比 / 编辑"]
    DRAFT["FileWorkspace · 会话路径草稿"]
    FILES["会话文件服务"]
    CONFLICT["版本冲突 · 保留本地草稿"]
    BP["BrowserPage (browser)\nPOST /api/browser 帧流"]
  end

  WS --> FSM
  WS --> STORE
  WS --> SB
  WS --> CP
  WS --> Right
  CP --> MD
  CP --> TR
  CP --> MP
  MD -.点击线程芯片.-> SCONV
  MD -.点击短文件名.-> CV
  CV --> TREE
  CV --> CODE
  TREE -->|列目录或搜索| FILES
  CODE -.选行和批注.-> CP
  CODE -.全文变化.-> DRAFT
  DRAFT -->|显式保存| FILES
  FILES -.成功后重读.-> CV
  FILES -.409.-> CONFLICT
  STORE -.syncTask.-> SC
  STORE -.syncTask.-> SCONV

  classDef src fill:#475569,color:#fff
  classDef core fill:#4F46E5,color:#fff
  classDef gate fill:#D97706,color:#fff
  classDef run fill:#0D9488,color:#fff
  classDef out fill:#7C3AED,color:#fff
  class WS,SB,SET src
  classDef error fill:#E11D48,color:#fff
  class CONFLICT error
  class DRAFT out
  class TREE,CODE,FILES run
  class FSM,CP,Right core
  class STORE gate
  class MD,TR,MP,SC,SCONV,CV,BP run
  style Root stroke-dasharray:5 3
  style Left stroke-dasharray:5 3
  style Mid stroke-dasharray:5 3
  style Right stroke-dasharray:5 3
```

### 图 2 · 右侧工作台 `workbench-fsm.ts` 状态流转与子页签绑定图

```mermaid
stateDiagram-v2
  [*] --> Closed
  Closed --> Open: OPEN_TAB / OPEN_SECTION
  Open --> TabActive: newtab / browser / file / artifact / app / agents / subagent
  TabActive --> QuickOpenNormal: SET_QUICK_OPEN (fromSubagent=false)
  TabActive --> QuickOpenSubagent: SET_QUICK_OPEN (fromSubagent=true, 记录 subagentTabId)
  QuickOpenNormal --> TabActive: openView (打开独立 file/artifact 页签)
  QuickOpenSubagent --> TabActive: SET_LINKED_VIEW (就地打开，不卸载草稿!)
  TabActive --> DraftSubagent: createDraftSubagentTab (仅项目内)
  DraftSubagent --> TabActive: UPDATE_TAB (首条消息落库后晋升真实 taskId)
  TabActive --> Purged: RESTORE_SESSION(allowThreads=false) / PURGE_THREAD_TABS
  Purged --> TabActive: 自动剔除残留线程页签
  Open --> Closed: CLOSE_WORKBENCH
```

### 图 3 · 右栏真实网页浏览（Chromium JPEG 帧流）时序图

```mermaid
sequenceDiagram
  autonumber
  participant U as 用户 / NewTabPage
  participant BP as BrowserPage.tsx
  participant API as POST /api/browser
  participant CR as apps/server/src/browser.ts (Chromium)
  participant NET as loadResource → fetchPublic

  U->>BP: 输入网址或关键词 (IME 提交后响应回车)
  BP->>BP: 生成 32 位随机 id, 启动串行 pump
  BP->>API: { action: "open", id, width, height, url/query }
  API->>CR: 校验 owner & 容量 (单用户≤2 / 全进程≤6)
  CR->>NET: CDP Fetch 逐跳 GET/HEAD (12s / 6MiB 上限, 防 SSRF)
  NET-->>CR: 响应资源 (Google 无有效结果则尝试百度)
  CR-->>BP: BrowserFrame { image(base64 JPEG), host, canGoBack }
  loop 自适应轮询 (隐藏文档暂停)
    Note over BP: 前 2s≈100ms · 随后≈500ms · 10s 后≈3s
    BP->>API: { action: "frame", id, inputs(≤24 条合并) }
    API-->>BP: 最新 JPEG 与导航状态
  end
  U->>BP: 切换标签页 / 卸载组件
  BP->>API: { action: "close", id } (AbortController 中止在途请求)
  API->>CR: 立即回收进程 (断连或 60s 空闲亦自动回收)
```

## 4. 核心交互不变量与实现细节

### 右侧文件视图

1. `RightWorkbench` 按当前会话与页签挂载 Canvas。正文在前、文件树在后。内容容器超过 560px 时并排，较窄时文件树从右侧覆盖，选文件时把目标页签缓存同步为收起。分隔条支持指针、左右键及双击恢复。宽度偏好存入 sessionStorage，默认 240px，调整范围 180–400px，实际宽度还受容器比例限制。
2. 根目录由 `useFile` 读一层，`DirectoryTree` 和 `PierreCode` 分别动态加载。目录使用末尾斜线标记，展开通过 `loadOnExpand` 的 signal 取消，卸载时断开连接。路径变化才自动展开祖先，刷新按已展开集合重新加载。文件搜索防抖 180ms，关键字变化会取消旧请求，范围见[存储域](../storage/SPEC.md)。
3. 文件页和变更页共享源码与 Diff 渲染。现有变更回放逻辑提供前后内容，合并与左右显示只切换布局。行号选区可携带批注加入主对话输入框，删除行取旧侧内容，跨侧选区须重新选择。聊天中的短代码块仍由原高亮器渲染。
4. `FileWorkspace` 位于右栏开关外，Map 以会话和路径为键。编辑器负责当前撤销栈，父层保存初始版本与草稿文本。切换页签可恢复文本，浏览器刷新或崩溃会丢失内存草稿。存在改动时监听 beforeunload。显示编辑页时注册保存快捷键，离开时解绑。请求中禁止继续输入，成功清理草稿并刷新文件，失败保留正文并提示，主动放弃修改需确认。归档会话不开放编辑入口。

- **共享单按钮流式输入**：`showStop` 仅在 `streaming && draft.trim() === "" && attachments.length === 0` 时为真；停止与提交**互斥渲染**，发送清空后若任务仍在运行自动切回停止。
- **行内可点击线程芯片**：已移除长条 `DelegationDispatchCards`；`createRehypeThreadChips` 按名称长度降序编译正则（防止短前缀抢占长名），跳过 `pre`/`code`/`a`/`script`/`style`/`.file-chip`/`.thread-chip`，流式未分配 `taskId` 时点击回退打开线程列表。
- **线程文件展示去重**：已移除输入框上方的 `.subagent-deliverables-bar`；正常落盘统一以消息流 `TurnFileChanges` 展示；顶部核验区仅在 `abnormalRevision` 或 `abnormalWrites.length > 0` 或 `writeReviewPending` 时显示默认折叠的 `<details className="subagent-write-alert">`（展开区限高 `160px`）。
- **Trace 与代码限高防铺屏**：`TOOLS.read_file` 设 `opensFile: true`（标签改用 `<code>` 防按钮嵌套按钮），点击整行直开右侧预览；失败分支仍可展开错误；`.io-code` 限高 `280px`、`.tr-think` 兜底限高 `320px`。
- **短文件名定位与缺失文件回看**：`resolveFileName` 复用 `normalizeOutputPath` 与 `collectChangedPaths`，优先命中成功写入与 `outputFiles`，重名不任意猜测；真实文件被删除且无快照时，`fileChanges` 允许在改动页查看最后一次成功编辑片段（不写盘、不伪造恢复）。
- **权限胶囊即时生效**：主对话（`scope="conversation"`）与独立线程（`scope="thread"`）共用 `PermissionPicker`，采用乐观更新 + 失败回滚；运行期切换即时落库并对下一条命令生效。

## 5. 运行期状态与取消清理

- `useFile` 在 `effect` 清理时调用 `AbortController.abort()` 并在 Promise 回调写入前检查信号，防止切换文件时的旧响应覆盖新内容。
- `SubagentConsole` 的 `dismissedLoadError` 仅保存被手动关闭的加载错误文本，上游恢复、错误变化、手动刷新或重挂载时自动解除隐藏。
- `toPersistedWorkbench` 仅持久化 `open`、`maximized`、`activeSection`、`tabs`、`activeTabId`，**不持久化** `quickOpen` 与临时 `navStack`。

## 6. 失败恢复与会话隔离

文件读取按会话和路径定位。读取失败时保留错误状态，重复点击或刷新触发新请求。切换会话时清除旧请求的结果。文件不存在时只在改动页展示已有的历史片段。浏览器帧请求返回 410 需重新打开实例，429 需先释放窗口。权限写入失败时撤回乐观更新，以服务端持久化值为准。

## 7. 配置与恢复取舍

`RESTORE_SESSION` 根据 allowThreads 决定是否保留线程相关标签，`PURGE_THREAD_TABS` 清理失去访问条件的线程入口。快速预览和返回栈只在当前视图存在，重新装载时通过已保存标签恢复。字体、宽度、主题按[默认用户设置](../../_generated/configuration.md)和当前用户覆盖值决定。

## 8. 已知坑、验证命令与关联文档

- **已知坑**：`BrowserPage` 为服务端 Chromium 帧流，非本地浏览器，**远端部署时禁止在右栏输入敏感个人凭据**；站点仍可能要求验证码或限制复杂表单/媒体。
- **已知坑**：`SubagentConsole` 的统计数字仅基于当前已加载分页，未加载的历史分页不计入。
- **已知坑**：前端静态产物变更需硬刷新浏览器（`⌘⇧R`）加载新 bundle。
- **验证命令**：
  - `node --experimental-strip-types --test packages/ui/test/*.test.mjs`
  - `pnpm check:dependencies`
- **关联文档**：[ADR-0004 右栏浏览决策](../../adr/ADR-0004-right-panel-browser.md) · [RFC-0003 UX 重构提案](../../rfcs/RFC-0003-right-panel-ux-refactor.md) · [2026-12-29 共享输入与文件定位档案](../../history/2026-12-29-shared-composer-and-file-navigation.md) · [2026-12-28 管理页与菜单档案](../../history/2026-12-28-subagent-console-and-composer-menu.md)
