# Claude Code 协作入口

请先阅读仓库根目录的 [`AGENTS.md`](./AGENTS.md)，本项目全部协作规则、文档维护规范与提交限制以 `AGENTS.md` 为准。

## 快速检索协议

1. **优先零依赖 CLI**：`pnpm docs:find <包名|领域名|路径|路由|符号|关键词> [--read]`（由 `scripts/docs-find.ts` 实现，无需安装 `devDependencies`）。
2. **主索引与分层文档**：按 [`docs/index.json`](./docs/index.json)（`schema_version: 2`，通过 `by_package_kind` 过滤）→ 对应域 `docs/domains/*/SPEC.md` → `docs/_generated/*.md` 查阅现行真相。
3. **禁止误读非现行文档**：默认忽略 `docs/history/`、`docs/rfcs/`（`status: proposed`）与 `docs/external/dsh/`；历史与外部档案索引已分离至 `docs/_generated/archive-index.json`。

## 开发记录路径（按月追加）

- 更新日志：`docs/journal/更新日志/YYYY-MM.md`（修改代码前读最新月份末尾，修改后追加逐文件变更明细，不覆写历史月份）。
- 学习笔记：`docs/journal/学习笔记/YYYY-MM.md`（同步追加原理讲解与模块配合）。
- 改完文档或 `protocol`/路由/工具/`task-machine.ts` 后必跑：`pnpm docs:generate && pnpm check:docs`。
