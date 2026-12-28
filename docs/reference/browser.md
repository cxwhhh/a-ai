# 右栏网页浏览接口

2026-12-28 · c805ad3 工作区。协议在 `packages/protocol/src/browser.ts`，均为独立类型。前端 `packages/ui/src/lib/client.ts` 的 `api.browser(request: BrowserRequest, signal?: AbortSignal): Promise<BrowserFrame | null>` 经同源 JSON POST 访问 `/api/browser`，关闭成功返回 null，401 跳登录，其他失败抛出错误。临时浏览操作不进入模型或数据库。

## 请求与响应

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

## 函数与资源

- `packages/ui/src/components/workspace/BrowserPage.tsx` 同步渲染视口。effect 内的 pump 异步串行调用 api.browser，ResizeObserver 和操作队列唤醒定时器。卸载时取消定时器、监听和请求，关闭已打开实例。RightWorkbench 接收 onLocation 并通过 ref.back 入队。NewTabPage 使用 parseBrowserInput，searchPageUrl 同步构造 Google 或百度网址。
- `apps/server/src/routes/api/browser/route.ts` 的 POST(Request) 返回 Promise<Response>。登录和 Fetch Metadata / JSON 检查失败返回 401、403，缺失长度或超过 65536 字节返回 413。
- `apps/server/src/browser.ts` 的 browserFrame(owner: string, request: BrowserRequest, signal: AbortSignal) 返回 Promise<Response>。target、viewport、validInput 同步验证。请求无效 400，越权 404，重复或忙碌 409，过期 410，容量不足 429，启动或页面异常 502。close 成功 204。start 启动 Chromium，loadResource 处理请求，interact 分发输入。close、closeBrowsers 异步回收。
- 模块私有 `sessions: Map<string, Session>` 每个 Node 进程一份。Session 的 owner: string 固定，controller: AbortController 和 timer: ReturnType<typeof setTimeout> 开窗时创建，busy: boolean 初值 false，pending: number 初值 0。browser?: Browser、page?: Page、cdp?: CDPSession 随启动赋值。定时器按请求刷新，关闭时删除映射、取消计时和 I/O、关闭进程。未持久化，跨实例部署需会话亲和。
- `apps/server/test/browser.test.mjs` 覆盖鉴权、站点限制、地址、输入和过期。设置 A_TEST_BROWSER=1 追加真实 Chromium 配合受控响应的回退、新窗、重定向、后退、跨账号与释放测试。`packages/ui/test/ui-logic.test.mjs` 验证编码、输入分类和旧标签兼容。
