<p align="center"><img src="./packages/ui/src/icon.svg" width="72" height="72" alt=""></p>
<h1 align="center">A.ai</h1>
<p align="center"><strong>可查看执行过程、可交付文件的 AI Agent 工作台</strong></p>
<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#接入模型">接入模型</a> ·
  <a href="#构建与部署">构建与部署</a> ·
  <a href="#项目结构">项目结构</a>
</p>

A.ai 把对话、工具调用和产出放在同一个工作区。你可以让 Agent 读取资料、运行脚本、整理结果，并在右侧预览生成的报告、网页或文件。需要核对结果时，可以回到对应轮次，查看已记录的模型请求、工具参数、返回结果和耗时。

![A.ai 三栏工作区，左侧是会话列表，中间显示对话和工具执行步骤，右侧预览生成的发布检查清单](./docs/assets/readme/workspace.webp)

*本地 Mock 演示。对话中可以展开工具执行步骤，右侧可预览或下载生成的文档。*

## 能做什么

- **在对话中完成工作。** Agent 可以读写工作区文件、运行 Python 和终端命令、搜索网页。需要确认的操作会在对话内请求审批。
- **预览和继续处理产出。** 在右侧打开报告、网页和代码，查看文件改动或下载结果。保存为工作区应用的网页可以从「产出物」再次打开。
- **把任务拆给子 Agent。** 在多 Agent 模式下，主 Agent 可以分派子任务并汇总结果。线程面板可以打开分支对话、补充要求，以及恢复已结束的任务。
- **回查一次任务是怎么完成的。** 从会话菜单进入「轨迹」或「统计」，按轮次检查模型往来和工具调用，查看 token 用量与耗时。

![A.ai 对话轨迹，按轮次列出用户输入、模型往来和工具调用，详情区展示选中记录](./docs/assets/readme/session-trace.webp)

## 快速开始

准备 Git、Node.js 和项目锁定的 pnpm 版本。推荐使用 Node.js 24，项目声明的最低版本为 22.13，`package.json` 指定 pnpm 11.10.0。已安装 Corepack 时，可以用 `corepack enable` 启用项目指定的 pnpm。

```bash
git clone https://github.com/cxwhhh/a-ai.git
cd a-ai
pnpm install --frozen-lockfile
pnpm dev
```

1. 打开 [127.0.0.1:3000](http://127.0.0.1:3000)，注册并登录本地账号。
2. 保持默认的 **Mock** 模型，输入 `写一份文档：发布检查清单` 并按 Enter。通过右上角「任务与文件」打开生成的文档。这个演示无需模型 API Key 或 Python。
3. 想体验获取时间、计算、运行 Python、写文件、列目录和生成报告，发送 `演示全部工具`。这个演示需要 Python 3。默认调用 `python3`，Windows 上可以在 `.env.local` 中将 `A_PYTHON` 设为 `python` 或 Python 的完整路径，设置后重启服务。

## 接入模型

从左下角账号菜单打开「设置 → 模型 → 添加模型服务」，选择服务商，填写接口地址和 API Key，测试连接后添加要使用的模型。回到对话，在输入框下方切换模型。

| 连接方式 | 可接入的服务 |
| --- | --- |
| Anthropic 接口 | Claude |
| OpenAI 兼容接口 | DeepSeek、OpenAI、通义千问，以及通过「其他」添加的兼容端点 |
| 本地模型 | 可连接提供 OpenAI 兼容接口的 Ollama 等本地服务。接口地址须能从 A.ai 服务端访问。 |

## 构建与部署

### Web 和 CLI

```bash
pnpm build
pnpm start
```

服务默认监听 `127.0.0.1:3000`。可参考 [环境变量示例](./.env.example) 创建 `.env.local`。会话和设置默认保存在仓库的 `.data` 目录。

构建后执行 `pnpm cli help` 可查看发送消息、列出会话、跟踪和停止运行的命令。CLI 连接同一个 HTTP 服务，使用 `A_AI_USERNAME` 和 `A_AI_PASSWORD` 登录，或通过 `A_AI_SESSION` 使用已有会话。

### Docker Compose

在 Linux 上，将宿主机 Docker 组的 GID 写入仓库根目录的 `.env`，例如 `DOCKER_GID=999`。可用 `getent group docker | cut -d: -f3` 查询实际值。

```bash
docker compose build sandbox-image
docker compose up -d --build a-ai
docker compose ps a-ai
```

用浏览器打开服务的 `/login` 检查页面，可用 `docker compose logs -f a-ai` 查看日志。升级前备份 `a-ai-data` 卷，更新代码后重新执行上述构建和启动命令。该卷存放 SQLite 数据和工作区，保留卷即可跨容器重建使用原有数据。

默认 Compose 配置将 3000 端口映射到宿主机，并挂载 Docker socket 以启动工具沙箱。用于服务器部署时，建议将端口绑定至 `127.0.0.1` 并通过 HTTPS 反向代理访问。创建账号后可在 Compose 中将 `A_ALLOW_SIGNUP` 设为 `0`，再执行 `docker compose up -d a-ai` 生效。

桌面本机可直接连接回环地址上的模型。服务端连接内网 Ollama / vLLM 等模型时，**最早注册的管理账号**可在「设置 → 模型」中直接测试并保存内网服务地址（保存后自动放行对应 origin，删除后自动收回，无需重启）；部署者也可额外在 `.env`（Compose）或 `.env.local`（直接启动）设置 `A_PRIVATE_MODEL_ORIGINS` 预授权指定 origin（多个用逗号隔开，例如 `http://host.docker.internal:11434`）。模型设置里填最终服务地址，例如 `http://host.docker.internal:11434/v1`。

服务器测评使用 `docker compose exec a-ai node evals/run.mjs --only Q01`。命令会启动独立实例，使用持久卷中的 `storage-manager` 保存报告。测试通过后回收现场，失败现场满 24 小时后由服务清扫。使用 `--baseline` 固定本轮报告，`--keep-reports 10` 可调整最近报告数量。主动传入 `--base` 时使用指定的已有实例，测试现场由该实例管理员管理。

「设置 → 存储管理」可查看账号占用及清理空闲缓存。首个注册账号还可清理已结束的测试现场，并调整服务器新轮次的 Docker 临时空间配额。普通服务器对话的终端与 Python 默认使用隔离临时目录，通过工具 `outputs` 参数交付成品。绑定项目的会话在需要直接修改持久工作区时可显式选择工作区模式。

#### 工具与权限

聊天输入框的「工具」可打开目录和审计记录。进入已有对话后，还可查看、撤销本对话的临时授权或停止单个后台终端。运行中有草稿时可分别点击停止和排队发送。附件上传失败需先移除失败项，再重新上传或发送。

审批卡的「允许 30 分钟」按账号、会话和工具生效，主任务与子任务区分，同会话多个子任务共享同名子工具的授权。单次允许只处理当前请求。撤销临时授权后，新的请求按已有策略判断，已运行的操作不会回滚。临时授权存于单一服务进程，重启失效。终端自动模式不再自动批准 `file_op` 的删除和 `http_request` 的外部写请求。此处审批按工具区分，不能替代执行环境隔离。切换 Docker 联网会通知本服务内所有会话停止后台终端。

`inspect_project` 根据工作区根的清单和锁文件识别构建工具。`list_terminal_logs` 可找回当前对话最近 20 条有效日志索引，使用 `read_terminal` 读取正文。对活动终端同时指定 `search` 和 `wait_ms` 可等待关键字出现，仍需检查最终退出码或服务健康状态。

#### Linux 终端

更新时同时重建 `sandbox-image` 和主服务。普通命令默认 60 秒，最长 600 秒。显式 `cwd` 只影响本次命令，相对路径从 `/workspace` 开始。默认临时命令从 `/tmp/aai-scratch` 启动，工作区只读。临时成品需放在该临时根目录，再用前台命令的 `outputs` 指定文件名交付。

Docker 临时轮次可用 `mode: "background"` 运行服务，需要文本交互时加 `tty: true`。用 `read_terminal` 等待结果，`write_stdin` 输入普通文本，`stop_terminal` 停止。前台并发和后台名额分别配置，`A_TERMINAL_MAX_BACKGROUND` 默认 2，设为 0 禁用。轮次结束会回收进程，后台终端不能代替长期应用部署。不要在命令、输出和输入中传递密码或令牌。

展开终端卡片可查看后台或长输出日志、检索和分页，也可以单独停止活动终端。独立日志按账号和对话授权，保存前 2 MiB，单账号约 32 MiB，最久可回读 7 天。额度耗尽会提前淘汰。对话中的工具结果摘要和审计记录各自独立保留。

Linux 测试机安装开发依赖、构建沙箱镜像后，在仓库根目录运行 `node --experimental-strip-types --test packages/terminal-runtime/test/docker.integration.mjs`。它使用本机 Docker、随机容器标签和独立测试目录，不在常规 `pnpm test` 中启动真实容器。

### 桌面端

在 Windows 或 macOS 上，使用 `pnpm electron:dev` 启动 Electron 开发版。Windows 用 `pnpm dist:win` 构建安装包，macOS 用 `pnpm dist:mac`。未设置 `A_UPDATE_URL` 时，产物写入 `release/local/`，客户端默认使用本机服务。

要构建带自动更新的发行包，打包前将 `A_UPDATE_URL` 设为实际更新目录的 URL。Windows PowerShell 示例为 `$env:A_UPDATE_URL = 'https://你的域名/updates/'`。发行包与 `latest.yml`（Windows）或 `latest-mac.yml`（macOS）写入 `release/`，由发布者上传到更新目录。内置更新地址的路径为 `/updates/` 时，客户端默认连接同一站点的业务服务器。

## 项目结构

| 目录 | 职责 |
| --- | --- |
| `apps/web`、`apps/server` | Vite 前端入口和 Node.js HTTP / SSE 服务 |
| `apps/desktop`、`apps/cli` | Electron 客户端和命令行入口 |
| `packages/ui`、`packages/protocol` | 对话工作区组件及共享协议 |
| `packages/agent-loop`、`packages/subagent`、`packages/context-engine` | Agent 执行循环、任务分派和上下文管理 |
| `packages/tool-runtime`、`packages/tools`、`packages/terminal-runtime`、`packages/sandbox` | 工具调用、内置工具、终端进程管理和脚本执行环境 |
| `packages/storage`、`packages/conversation-trace` | SQLite 存储、对话轨迹与调用统计 |
| `packages/runtime`、`vendor/cordis` | 运行时服务装配和 Cordis 插件核心 |

开发检查使用 `pnpm typecheck` 和 `pnpm test`。其中 `pnpm test` 会先构建，再运行行为测试。

开发文档入口：人类与 AI 请从 [docs/README.md](./docs/README.md) 或机器索引 [docs/index.json](./docs/index.json) 开始检索，日常定位章节与符号可运行 `pnpm docs:find <关键词> [--read]`；协作与写入规则见 [AGENTS.md](./AGENTS.md)。

[文档总览](./docs/README.md) · [机器索引](./docs/index.json) · [更新日志](./docs/journal/更新日志/2026-12.md) · [学习笔记](./docs/journal/学习笔记/2026-12.md) · [Agent 评测方法与综合测试用例](./docs/evals/agent-evaluation-e01.md) · [第三方组件说明](./THIRD_PARTY_NOTICES.md)
