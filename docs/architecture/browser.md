# 右侧工作台的网页浏览

2026-12-28 · c805ad3 工作区。参见[协议](../reference/browser.md)、[决策](../adr/browser.md)和[调用图](../diagrams/browser.md)。

1. `NewTabPage` 在输入法提交后才响应回车。经 Workspace 的 openBrowserSearch 或 openBrowserUrl 创建 browser 页签，workbenchReducer 原位替换当前新建页。最上方工作台标签保留。BrowserPage 不渲染第二行地址栏、搜索摘要或跨站 iframe。
2. BrowserPage 的 React effect 为当前视口生成随机 id。pump 每次只保留一个未完成请求，滚轮和连续文本合并。前两秒约 100ms、随后约 500ms、十秒后约 3s 再请求，间隔另加实际请求耗时。隐藏文档暂停调度。跨进程传递的是输入与图像，个人浏览器的身份和窗口不参与。远端部署时，输入经应用服务器传递，避免在此输入敏感凭据。
3. `apps/server/src/routes.ts` 注册 POST，路由认证后交给 browserFrame。Node 在首次 await 前登记 owner 和 busy，后续 Promise 完成时通过微任务恢复。每个活动实例使用独立无界面 Chromium 进程及临时上下文，和逻辑 Agent 线程无关。单用户最多 2 个、服务进程最多 6 个，实例最多 32 个并发资源。页面权限、下载、Service Worker 默认受限。
4. CDP Fetch 接收逐跳 HTTP(S) 请求，loadResource 仅允许标准端口的 GET/HEAD，排除媒体，用 fetchPublic 和手动重定向逐跳检查。每个资源限 12 秒及解压后 6 MiB。未接管连接使用不可用代理，部署代理仍按 public-fetch 的规则承担远端解析责任。未放宽应用 CSP。Google 无有效结果时尝试百度；站点仍可能要求验证，脚本、跨站子框架和表单可能不完整。
5. 点击和滚动坐标按当前视口换算。用户触发的新窗通过 Page.windowOpen 回到当前页面。服务端取 JPEG 与导航历史，前端更新画面、主机名和后退按钮。用户切走时卸载，断连或 60 秒无请求回收，服务关闭调用 closeBrowsers。持久化工作台保留原有入口网址或搜索词，重新进入会重新导航。
6. 部署须有可启动沙箱的 Chromium 或 Chrome。可设置 A_BROWSER_EXECUTABLE，Linux 也查找系统 chromium、google-chrome，再查 Playwright 已安装浏览器和 Chrome 通道。Dockerfile 安装 Chromium 与中文字库，容器需允许浏览器沙箱运行。此轮未实测 Docker 或桌面安装包。
