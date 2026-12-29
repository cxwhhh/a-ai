---
title: 共享流式输入单按钮与右侧目录导航文件定位（历史档案）
domain: ui
kind: history
status: superseded
truth_source: false
superseded_by: docs/domains/ui/SPEC.md
packages: [packages/ui]
updated: 2026-12-29
---

# 共享流式输入按钮与右侧目录导航、文件定位修复

> 日期：2026-12-29（`c68739c` 工作区） · 所属分支：`a-ai-feat-ui`
> 本篇抽离整合了原 `subagent-01-entry.md`、`reference/subagent-functions.md`、`reference/subagent-tests.md` 及 `diagrams/subagent/README.md` 中的共享单按钮、短文件名定位、目录按钮导航与缺失文件历史差异回看全部内容及流程图。

## 一、流式输入与文件定位机制

### 2026-12-29 · 流式输入和文件定位（c68739c 工作区）

主对话和 SubagentConversation 的 ChatPane 在同一操作位互斥渲染停止或提交。运行中没有有效草稿也没有附件时保留停止，输入文字或附加文件后切换为提交。队列、上传和权限条件只决定提交能否执行。清空后若仍在运行，操作位自动切回停止。渲染不发请求，提交继续经过原有表单和线程回调。

点击回答中的短文件名时，resolveFileName 先查产出和明确路径，再根据工具回执及子任务 outputFiles 定位。Workspace.openView 更新打开次数并分发 OPEN_TAB。RightWorkbench 使用文件所属会话隔离内容，Canvas 目录按钮通过 onOpenFile 打开逐级累积路径。FileTree 只在当前路径变化时展开其祖先。手动刷新、重新打开文件、线程状态或工具次数变化都会更新读取依赖，目录和正文共享 Canvas 的刷新键。FileDrawer.useFile 在 effect 清理时用 AbortController 取消旧请求，并在 Promise 回调写状态前检查信号。读取仍受原会话工作区授权限制。

若接口明确返回文件不存在，保留已有同路径产出快照逻辑。没有快照时，改动视图可展示本会话最后一次成功编辑的片段或写入记录。此分支不写盘、不恢复文件，也不处理其他读取错误。

---

## 二、组件字段与函数索引

## 2026-12-29 · 主对话与子线程共享的输入和文件视图（c68739c 工作区）

以下字段只在浏览器内使用，均由所属组件创建，卸载时释放，不持久化、不入模型上下文，不增加跨进程协议。

| 定义位置与调用方 | 同步输入、结果和生命周期 |
| --- | --- |
| `packages/ui/src/components/chat/ChatPane.tsx`，主对话与 SubagentConversation | 每次渲染计算 `showStop: boolean`，仅 streaming 且去空白草稿为空且附件数为零时为 true。否则渲染唯一提交按钮，`sendLabel: string` 按嵌入、排队、普通发送顺序选择。禁用仍由 canSend 决定。onStop 与表单 onSend 互斥。 |
| `packages/ui/src/lib/file-chips.ts` 的 resolveFileName，ChatPane 点击文件名时调用 | 接收 name、messages、artifacts，返回产出 ID 或文件路径的判别联合。产出匹配后检查显式路径，再以 collectChangedPaths 的唯一候选解析短名，缺记录才查工具参数。候选 Set 仅用于本次解析。 |
| `packages/ui/src/lib/diff.ts` 的 fileChanges，Canvas 按路径查历史时调用 | 输入 StoredMessage[] 与 path，返回 FileChange[]。成功工具回执的 fields 与正文合并，正文同名字段优先。路径统一使用 normalizeOutputPath。 |
| `packages/ui/src/components/workspace/Workspace.tsx` → RightWorkbench | `fileOpenRevision: number` 初始 0，openView 打开文件时自增。`threadFileRevision: string` 从当前项目线程 ID、状态、工具次数派生，空列表为 ""。两者参与 refreshKey，fileSessionId 用于隔离挂载。workbench-fsm.ts 的 OPEN_TAB 仅在目标文件页未记录 treeOpen 时继承已打开的树。 |
| `packages/ui/src/components/outputs/Canvas.tsx` → FileTree、useFile | `refresh: number` 初始 0，refreshFiles() 与 openTreeFile(path: string) 均同步返回 void。刷新或重选当前文件递增本地计数，其他路径交给 onOpenFile。`historicalChange: FileChange \| undefined` 仅在文件缺失且无对应产出时取最后一条变更。FileTree.tsx 的 expanded 为初始空的 ReadonlySet<string>，路径变化时合入祖先，刷新保留折叠选择。 |

---

## 三、测试与浏览器实测

## 2026-12-29 · 运行期间补充消息与工作区导航（c68739c 工作区）

- `packages/ui/test/ui-logic.test.mjs` 通过 React 静态渲染检查 ChatPane 的按钮数量、无障碍名称及禁用状态，覆盖空白、补充文字、仅附件、队列未就绪、空闲和嵌入线程。workbenchReducer 用例覆盖新目录继承文件树、重访时保留收起选择。
- `packages/ui/test/ui-lib.test.mjs` 覆盖子任务 outputFiles、同名候选、显式根路径、反斜线和工具正文卸载后按回执定位路径及行号。执行 `node --experimental-strip-types --test packages/ui/test/*.test.mjs`，52/52 通过。
- 一次性 Chrome 实测使用独立账号与 Mock。真实执行 write_file、edit_file 后点文件名，点击及键盘打开父目录，暂移测试文件查看历史差异，恢复后刷新并重选。主输入框检查停止、排队和清空，排队 POST 200，主动停止前无停止请求。子线程按钮由静态渲染覆盖，未执行真实模型对话。

---

## 四、流程图：运行中输入与子任务输出的界面路径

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
