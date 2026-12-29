---
title: ADR-0004 · 右栏真实网页浏览的承载方式
domain: ui
kind: adr
status: current
truth_source: true
packages: [packages/ui, apps/server, packages/protocol]
updated: 2026-12-28
---

# ADR-0004 · 右栏真实网页浏览的承载方式

> 状态：`accepted`（现行）。完整接口与早期设计见 [右栏浏览历史档案](../history/2026-12-28-right-panel-browser-detail.md)；现行规范见 [UI SPEC](../domains/ui/SPEC.md)。

## 背景

需要同时覆盖 Desktop 与 Web 端在右侧工作台内打开搜索引擎与结果站点。结构化摘要丢失页面交互，而外站 `X-Frame-Options` 与应用严格 CSP 禁止跨站 iframe，Electron 专用视图无法覆盖普通 Web。

## 决策

在应用服务端（`apps/server/src/browser.ts`）按需启动临时无界面 Chromium 与隔离上下文，通过同源 `POST /api/browser` 接口传输视口 JPEG 帧与受限输入（点击/滚动/文本/按键/后退），CDP Fetch 逐跳经 `fetchPublic` 做 SSRF 校验。

## 取舍

- 收益：保持站点响应策略、应用 CSP 与浏览器沙箱，桌面与 Web 体验一致，无需客户端插件。
- 代价：服务端进程开销（单用户最多 2 / 全进程最多 6）、图像带宽与轻微输入延迟；仅面向公开网页阅读，不承诺个人登录态或完整表单/媒体能力。
