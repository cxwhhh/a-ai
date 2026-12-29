---
title: 右栏真实网页浏览承载决策、架构与接口（历史档案）
domain: ui
kind: history
status: superseded
truth_source: false
superseded_by: docs/domains/ui/SPEC.md
packages: [packages/ui, apps/server, packages/protocol]
updated: 2026-12-28
---

# 右栏真实网页浏览：承载决策、架构、接口与调用图

> 日期：2026-12-28（`c805ad3` 工作区） · 所属分支：`a-ai-feat-ui`
> 本篇由原 `docs/adr/browser.md`、`docs/architecture/browser.md`、`docs/reference/browser.md` 与 `docs/diagrams/browser.md` 重构整合。

## 一、架构决策（ADR）

2026-12-28 · c805ad3 工作区 · 已采用

需求同时覆盖桌面与 Web，在工作台内打开搜索引擎和结果站点。既有结构化摘要丢失页面交互。应用仅允许同源等受限 frame，外站也能禁止被嵌入。系统浏览器跳转会离开工作区，Electron 专用视图无法覆盖普通 Web。

选择在应用服务器启动临时 Chromium，通过同源接口传送视口和受限输入。保持站点响应策略、应用 CSP 和浏览器沙箱。无需客户端插件。代价是服务端进程开销、图像带宽、输入延迟和较弱的文本选择及辅助技术支持。服务端会处理用户输入，外站可能要求验证。仅面向公开网页阅读，未承诺完整表单、媒体、个人登录或跨页签历史。详见[运行机制](#二运行机制与承载架构)。

---

## 二、运行机制与承载架构

2026-12-28 · c805ad3 工作区。参见[协议](#三接口协议函数与资源索引)、[决策](#一架构决策adr)和[调用图](#四调用流程图)。

1. `NewTabPage` 在输入法提交后才响应回车。经 Workspace 的 openBrowserSearch 或 openBrowserUrl 创建 browser 页签，workbenchReducer 原位替换当前新建页。最上方工作台标签保留。BrowserPage 不渲染第二行地址栏、搜索摘要或跨站 iframe。
2. BrowserPage 的 React effect 为当前视口生成随机 id。pump 每次只保留一个未完成请求，滚轮和连续文本合并。前两秒约 100ms、随后约 500ms、十秒后约 3s 再请求，间隔另加实际请求耗时。隐藏文档暂停调度。跨进程传递的是输入与图像，个人浏览器的身份和窗口不参与。远端部署时，输入经应用服务器传递，避免在此输入敏感凭据。
3. `apps/server/src/routes.ts` 注册 POST，路由认证后交给 browserFrame。Node 在首次 await 前登记 owner 和 busy，后续 Promise 完成时通过微任务恢复。每个活动实例使用独立无界面 Chromium 进程及临时上下文，和逻辑 Agent 线程无关。单用户最多 2 个、服务进程最多 6 个，实例最多 32 个并发资源。页面权限、下载、Service Worker 默认受限。
4. CDP Fetch 接收逐跳 HTTP(S) 请求，loadResource 仅允许标准端口的 GET/HEAD，排除媒体，用 fetchPublic 和手动重定向逐跳检查。每个资源限 12 秒及解压后 6 MiB。未接管连接使用不可用代理，部署代理仍按 public-fetch 的规则承担远端解析责任。未放宽应用 CSP。Google 无有效结果时尝试百度；站点仍可能要求验证，脚本、跨站子框架和表单可能不完整。
5. 点击和滚动坐标按当前视口换算。用户触发的新窗通过 Page.windowOpen 回到当前页面。服务端取 JPEG 与导航历史，前端更新画面、主机名和后退按钮。用户切走时卸载，断连或 60 秒无请求回收，服务关闭调用 closeBrowsers。持久化工作台保留原有入口网址或搜索词，重新进入会重新导航。
6. 部署须有可启动沙箱的 Chromium 或 Chrome。可设置 A_BROWSER_EXECUTABLE，Linux 也查找系统 chromium、google-chrome，再查 Playwright 已安装浏览器和 Chrome 通道。Dockerfile 安装 Chromium 与中文字库，容器需允许浏览器沙箱运行。此轮未实测 Docker 或桌面安装包。

---

## 三、接口协议、函数与资源索引

2026-12-28 · c805ad3 工作区。协议在 `packages/protocol/src/browser.ts`，均为独立类型。前端 `packages/ui/src/lib/client.ts` 的 `api.browser(request: BrowserRequest, signal?: AbortSignal): Promise<BrowserFrame | null>` 经同源 JSON POST 访问 `/api/browser`，关闭成功返回 null，401 跳登录，其他失败抛出错误。临时浏览操作不进入模型或数据库。

### 请求与响应

| 字段 | 类型 / 约束 | 来源和消费 |
| --- | --- | --- |
| BrowserRequest.id | 必填 string，32 位小写十六进制 | BrowserPage 每次挂载或重试生成，随每个请求传递。服务端同时核对 currentUser.id。 |
| action | 必填 `"open" \| "frame" \| "close"` | 开启、按顺序输入并取帧、关闭。关闭只需 id 和 action。 |
| width、height | open 和 frame 必填 number，整数 | 客户端容器像素，服务端分别限制在 280–1920、160–1400。 |
| url、query | open 的 url 必填 string，最长 8192，query 可选 string，最长 500 | 新建页传关键词或网址。前端旧记录有网址时优先打开网址。两者为空打开 Google 首页。 |
| inputs | frame 必填 BrowserInput[]，最多 24 条 | 客户端发送后出队，空数组仅取帧。点击与滚动用 x、y 两个 [0,1] 数值，滚动另传 delta，绝对值不超过 3000。 |
| BrowserInput.kind | 必填 `"click" \| "scroll" \| "text" \| "key" \| "back"` | text 需 text: string，单次最多 1000 字符。key 需 key: string，限制为 browserKeys 中的编辑和导航键。back 无附加字段。 |
| BrowserFrame | `{image: string; host: string; canGoBack: boolean}`，全部必填 | 当前 JPEG 的 Base64、当前 HTTP(S) 主机名或空串、历史是否可退。只在运行期传递。 |

例：`{"action":"open","id":"0123456789abcdef0123456789abcdef","width":900,"height":600,"url":"","query":"你好"}`。同一用户和 id 发送 frame，最后发 close。每次开窗使用新 id。

### 函数与资源

- `packages/ui/src/components/workspace/BrowserPage.tsx` 同步渲染视口。effect 内的 pump 异步串行调用 api.browser，ResizeObserver 和操作队列唤醒定时器。卸载时取消定时器、监听和请求，关闭已打开实例。RightWorkbench 接收 onLocation 并通过 ref.back 入队。NewTabPage 使用 parseBrowserInput，searchPageUrl 同步构造 Google 或百度网址。
- `apps/server/src/routes/api/browser/route.ts` 的 POST(Request) 返回 Promise<Response>。登录和 Fetch Metadata / JSON 检查失败返回 401、403，缺失长度或超过 65536 字节返回 413。
- `apps/server/src/browser.ts` 的 browserFrame(owner: string, request: BrowserRequest, signal: AbortSignal) 返回 Promise<Response>。target、viewport、validInput 同步验证。请求无效 400，越权 404，重复或忙碌 409，过期 410，容量不足 429，启动或页面异常 502。close 成功 204。start 启动 Chromium，loadResource 处理请求，interact 分发输入。close、closeBrowsers 异步回收。
- 模块私有 `sessions: Map<string, Session>` 每个 Node 进程一份。Session 的 owner: string 固定，controller: AbortController 和 timer: ReturnType<typeof setTimeout> 开窗时创建，busy: boolean 初值 false，pending: number 初值 0。browser?: Browser、page?: Page、cdp?: CDPSession 随启动赋值。定时器按请求刷新，关闭时删除映射、取消计时和 I/O、关闭进程。未持久化，跨实例部署需会话亲和。
- `apps/server/test/browser.test.mjs` 覆盖鉴权、站点限制、地址、输入和过期。设置 A_TEST_BROWSER=1 追加真实 Chromium 配合受控响应的回退、新窗、重定向、后退、跨账号与释放测试。`packages/ui/test/ui-logic.test.mjs` 验证编码、输入分类和旧标签兼容。

---

## 四、调用流程图

2026-12-28 · c805ad3 工作区 · 已实现。实线表示控制，虚线表示数据或反馈。

```mermaid
flowchart LR
  subgraph A["Stage I · 工作台"]
    Q[NewTabPage] --> T[RightWorkbench] --> V[BrowserPage]
  end
  subgraph B["Stage II · Node 服务"]
    R[POST /api/browser] --> G{用户与实例校验}
    G -->|允许| S[browserFrame]
    G -->|拒绝| E[错误响应]
  end
  subgraph C["Stage III · 隔离浏览"]
    P[Chromium 页面] --> F[loadResource]
    F --> H[fetchPublic]
    H -.-> P
    P -.-> J[JPEG 与导航状态]
  end
  V --> R
  S --> P
  J -.-> V
  classDef input fill:#F1F5F9,stroke:#475569,color:#334155
  classDef main fill:#EEF2FF,stroke:#4F46E5,color:#312E81
  classDef gate fill:#FFFBEB,stroke:#D97706,color:#78350F
  classDef run fill:#F0FDFA,stroke:#0D9488,color:#134E4A
  classDef output fill:#F5F3FF,stroke:#7C3AED,color:#4C1D95
  classDef risk fill:#FFF1F2,stroke:#E11D48,color:#881337
  class Q,T input
  class V,S main
  class R,G gate
  class P,F,H run
  class J output
  class E risk
  style A stroke-dasharray:5 3
  style B stroke-dasharray:5 3
  style C stroke-dasharray:5 3
```
