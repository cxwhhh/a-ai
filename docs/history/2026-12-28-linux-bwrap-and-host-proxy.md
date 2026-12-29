---
title: Linux bwrap 沙箱与宿主联网代理双层解耦（历史档案）
domain: runtime
kind: history
status: superseded
truth_source: false
superseded_by: docs/domains/runtime/SPEC.md
packages: [packages/sandbox, packages/terminal-runtime, packages/tools]
updated: 2026-12-28
---

# Linux `bwrap` 沙箱与宿主联网代理双层解耦

> 日期：2026-12-28 · 所属分支：`a-ai-main`（本体）
> 本篇由原 `docs/architecture/terminal-runtime.md`（第 6 节）、`docs/reference/terminal-runtime.md`（第 7 节）、`docs/architecture/tool-runtime.md`（第 04 节）与 `docs/reference/tool-runtime.md`（第 06 节）抽离重构整合。基础架构见 [2026-12-25-终端运行时执行目录探测与后台终端.md](./2026-12-25-terminal-runtime-baseline.md) 与 [2026-12-25-工具运行时主轮派发与验证证据.md](./2026-12-25-tool-runtime-baseline.md)。

## 一、终端沙箱：`bwrap` 与代理透传架构

## · Linux Bubblewrap（`bwrap`）与代理透传架构

- `sandboxInfo()` 在 `A_SANDBOX=auto` 下按 `macOS seatbelt → A_SANDBOX_IMAGE docker → Linux bwrap → local` 选择后端；`docker`、`seatbelt`、`bwrap` 均动态读取 `readSandboxNetworkEnabled()`，设置页「沙箱联网」开关对三者统一生效。
- `bwrapExec` 通过 `child_process.spawn` 直接派生 `bwrap`（可选经 `systemd-run --user --scope` 套 `cgroups v2` 及传入 `--seccomp` fd），宿主机 `$HOME` 与 `DATA_DIR` 根本不进入挂载命名空间；开启联网时 `sandboxEnv` 自动透传宿主机已探测代理（`HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`）。
- 实际 Linux 内核上的 `bwrap` 执行尚未在当前 macOS 宿主实测，当前由 `terminal.test.mjs` 验证 `bwrapArgs` 与 `networkHint` 契约。

---

## 二、终端沙箱与环境回执参考增补

## · Linux `bwrap` 沙箱、统一联网开关与环境回执增补

- `SandboxMode` 扩展为 `"docker" | "seatbelt" | "bwrap" | "local"`；`bwrapBin()` 探测 `A_BWRAP`、`/usr/bin/bwrap`、`/bin/bwrap` 与 `PATH`。
- `bwrapArgs(workspace, info, opts)` 构造 `--unshare-user-try`、`--unshare-pid`、`--unshare-ipc`、`--unshare-uts`、`--new-session`、`--die-with-parent`、断网 `--unshare-net`、只读系统路径、工作区 `--bind`、授权目录 `:ro/:rw` 挂载及敏感子目录 `--tmpfs` 遮罩；支持 `A_SANDBOX_SECCOMP_BPF`（`--seccomp <fd>`）与 `A_SANDBOX_CGROUP=1`（`systemd-run --user --scope`）。
- `readSandboxNetworkEnabled()` 仅在数据库已打开或磁盘存在 `a.db` 时读库，否则回退环境变量 `A_SANDBOX_NETWORK`；`PUT /api/sandbox` 与 `SandboxPane` 联网开关扩展支持全部隔离模式（`docker` / `seatbelt` / `bwrap`）。
- `get_environment` 回执新增 `sandboxNetwork`、`webToolsAvailable: true` 与 `networkNote`，明确区分沙箱命令断网与宿主联网工具可用。
- `public-fetch.ts` 新增 `isFakeIpAddress`、`resolveProxyUrl`、`resolveHostProxyEnv`、`resetProxyCache`；非私有域名经 DNS 解析命中 `198.18.0.0/15` 时直连放行，字面量直连仍被拦截。
- 新增单测位于 `packages/terminal-runtime/test/terminal.test.mjs` 与 `packages/tools/test/tools-hardening.test.mjs`。

---

## 三、工具层：宿主联网与沙箱网络双层解耦

## · 宿主联网与沙箱网络双层解耦

- **宿主联网工具层**（`web_search` / `web_fetch` / `download_file` / `http_request`）在 Node 服务端直接通过 `public-fetch.ts` 发起出站请求，自动复用系统/环境变量 HTTP(S) 代理并兼容 TUN Fake-IP（字面量私有 IP 仍严格拦截），不受沙箱断网策略限制。
- **`web_search` 搜索链**：Agent 工具默认无 Key 时先试 Google（`parseGoogleHtml`），遇超时、网络错误、反爬验证或空结果自动切换百度（`parseBaiduHtml`），不再绕过验证码。
- **工作台网页浏览**（2026-12-28，c805ad3 工作区）改由 [右栏浏览器](./2026-12-28-right-panel-browser-detail.md) 调用 POST /api/browser。原 GET /api/web-search 仍提供结构化搜索接口，右栏不再调用它。
- **沙箱执行层**（`run_command` / `run_python`）支持 `docker`、`seatbelt`、`bwrap` 三种隔离后端统一读取设置页「沙箱联网」策略；断网时通过 `sandboxPrompt`、`networkHint` 与 `get_environment.networkNote` 显式提醒模型宿主联网工具仍可用。

---

## 四、宿主联网代理与 `web_search` 默认 Google → 百度回退接口

## · 宿主联网代理与 `web_search` 默认 Google → 百度回退

- `packages/sandbox/src/public-fetch.ts`：`resolveProxyUrl` 按 `A_HTTP_PROXY`（显式空串禁用全部代理）→ `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY` → macOS `scutil --proxy` 探测（`A_NO_SYSTEM_PROXY=1` 关闭）选择 `undici.ProxyAgent`；直连路径继续通过 DNS 检查防 SSRF，仅对非私有域名放行 `198.18.0.0/15`（`A_ALLOW_FAKE_IP !== "0"`）。
- `packages/sandbox/src/public-fetch.ts`（Docker 代理增强）：`A_HTTP_PROXY` 空串兼容 Docker Compose `${VAR:-}` 缺省回退，仅 `off`/`none`/`direct` 显式强制直连；Linux 自动探测 `/etc/environment` 与 GNOME `gsettings`（`A_AUTO_DETECT_PROXY=0` 关闭）；新增 `rewriteProxyForDocker` 与 `resolveDockerProxyEnv`，宿主机回环代理自动改写为 `host.docker.internal` 并在 `createContainer` 注入 `--add-host host.docker.internal:host-gateway`。
- `packages/tools/src/web-search.ts`：全部请求经 `fetchPublic` 发送；无 API Key 时默认 `google`（`parseGoogleHtml`）→ 失败/超时/验证码/空结果自动切换 `baidu`（`parseBaiduHtml`）；配置 `GOOGLE_SEARCH_API_KEY + GOOGLE_SEARCH_CX`、`TAVILY_API_KEY` 或 `BRAVE_SEARCH_API_KEY` 时优先调用对应 API 并在失败后沿链回退。Agent 工具回执含 `{ query, engine, fallbackFrom?, results }`。另导出 `searchInternetGoogleFirst(query, options)` 供原有结构化搜索接口使用（右栏现用 [浏览器接口](./2026-12-28-right-panel-browser-detail.md)）：固定优先 Google（有 Google API Key/CX 时走官方 JSON API，否则走网页 HTML），失败/超时/空结果静默切换百度，返回仅含 `{ query, results }` 且报错文案中性，绝不向前端暴露引擎或切换过程。
- `apps/server/src/routes/api/web-search/route.ts`：注册 `GET /api/web-search?q=...&limit=...`（需登录态校验、`Cache-Control: no-store`、`q` 非空且 ≤500 字符），调用 `searchInternetGoogleFirst`；成功仅返回 `{ query, results }`，全部失败返回 `502` 中性文案，取消返回 `499`。
- `packages/tools/src/get-environment.ts`：新增 `sandboxNetwork`、`webToolsAvailable: true`、`networkNote`，避免模型因 `network: false` 误判为无法联网。
