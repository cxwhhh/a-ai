# 项目协作规则

## 优化记录

用户要求：每次实际更改代码后，必须在 `docs/journal/更新日志/YYYY-MM.md` 中编写非常详细的更新日志；同时在 `docs/journal/学习笔记/YYYY-MM.md` 中补充原理与实现讲解（按月拆分，当月追加到对应 `YYYY-MM.md`，跨月新建文件，不覆盖历史月份）。

- 改代码前先阅读相关源码、`docs/journal/更新日志/` 与 `docs/journal/学习笔记/` 下**最新月份文件**的近期记录，确认当前实现，不按旧计划假定功能状态。不再创建单文件版 `更新日志.md` 或 `学习笔记.md`，也不使用旧乱码路径或创建重复日志。
- **每次实际更改代码（新增功能、修复、优化或重构）后，必须在当月 `docs/journal/更新日志/YYYY-MM.md` 追加非常详细的更新日志**，不覆盖原有历史，包含：实际日期（按用户在日本的当地日期，只写年月日）、所属阶段/范围、问题及触发条件、原因与设计取舍、**逐文件具体改动清单（文件路径、核心函数/字段变动及原因）**、行为变化、验证命令及结果、数据/兼容/部署与回退影响、已知限制和下一步；绝不能只写“优化完成”或一笔带过。
- 同时在当月 `docs/journal/学习笔记/YYYY-MM.md` 追加原理讲解、必要例子与模块配合说明，不覆盖原有历史。单纯讨论、解释和阅读代码不追加更新日志或学习笔记，用户明确要求的文档整理除外。
- 如文件路径发生变化，先检查目录和文件内容确认记录入口，不能直接创建替代文件。历史记录中的旧文件名仅表示当时路径，以本规则中的现行路径为准。
- 没有执行的测试明确写“未执行”；静态检查、类型检查、构建、行为测试、真实模型测试分别说明，不能互相代替。
- 若涉及现有专项方案，同步对应方案的进度和验收状态。尚未实现的建议不能标成完成。
- 本规则适用于 Claude、Codex 和其他参与本项目的编码 Agent。当前用户对任务范围的明确要求优先。

## 技术文档与架构知识库维护规范（AI-Native 三层架构）

项目采用「**TypeScript 源码唯一事实源 + 三层解耦文档 + 脚本自动生成 + CI 门禁校验**」的维护模式。

### 1. 文档三层结构与职责

| 层级 | 目录 / 文件 | 职责与修改规则 |
| --- | --- | --- |
| **机器与人类入口** | `docs/index.json`、`docs/README.md` | 由 `pnpm docs:generate` **自动生成，禁止手改**。 |
| **层 1 · 现行真相源** | `docs/domains/{overview,agent-loop,context,subagent,runtime,ui,storage}/SPEC.md` | 顶层全景 + 6 大核心域现行工程规范（**只描述今天线上跑着的代码**，覆盖更新，**不设行数上限，越详尽越准确越好**）。必须按下方「`SPEC.md` 八段工程级编写模板」写透模块地图、多张高密度 Mermaid 图（拓扑 + 时序 + 状态/ER）、调用链、并发/锁/事务、失败恢复与已知坑；**禁止手抄可由脚本提取的 TS 字段表、HTTP 路由表或工具表**。 |
| **层 2 · 机器生成参考** | `docs/_generated/*.md`、`docs/_generated/sections.json` | 由 `scripts/generate-docs.ts` 从源码 AST、类型检查器、状态机及隔离的空库与权限探测生成，**禁止手改**；源码变化后重跑 `pnpm docs:generate`。 |
| **层 3a · 架构决策** | `docs/adr/ADR-NNNN-<slug>.md` | 只增不改；新决策替代旧决策时，将旧 ADR `status` 改为 `superseded` 并填写 `superseded_by`。 |
| **层 3b · 目标提案** | `docs/rfcs/RFC-NNNN-<slug>.md` | 尚未全部落地的方案（`status: proposed`, `truth_source: false`）；权威双轨拆分目标定义见 `docs/rfcs/RFC-0004-subagent-vs-project-thread-split.md`。**严禁将未实现能力混写进 `SPEC.md`**。 |
| **层 3c · 评测与题库** | `docs/evals/*.md` | `E01`、`T01–T07` 等现行评测规范与验收标准（`status: current`）。 |
| **层 3d · 历史档案** | `docs/history/*.md` | 历史按日期演进记录与故障复盘（`status: superseded \| archived`, `truth_source: false`），只读仅供溯源。 |
| **静态图件 / 外部参考** | `docs/diagrams/`、`docs/external/dsh/` | 静态里程碑图件归档（日常改动默认使用文内 Mermaid，不再强制重画 3600px PNG）；DSH 外部调研严格只读（`truth_source: false`）。 |
| **保留未动目录** | `docs/journal/{更新日志,学习笔记}/YYYY-MM.md`、`docs/archives/ui-experiments/`、`docs/assets/{icons,readme}/` | 按月拆分的开发日志/学习笔记、前端实验品、图标库与根 `README.md` 截图。 |

### 2. AI 强制检索协议与 Frontmatter 规范

- 检索项目文档时，**先读轻量 `docs/index.json`**（`schema_version: 2`，含 `app_version` 与 `by_package_kind`），默认只加载 `status: "current"` 且 `truth_source: true`、命中目标 `packages` 的 `docs/domains/*/SPEC.md` 与对应 `docs/_generated/*.md`。历史与外部档案索引单独位于 `docs/_generated/archive-index.json`。
- 优先按 `by_package_kind` 区分 spec、reference、adr、eval。按包名、领域简称、文件路径、HTTP 路由、符号（大小写不敏感）、正文关键词或 ADR/Eval 编号运行零外部依赖 CLI `pnpm docs:find 关键词`（`scripts/docs-find.ts`），追加 `--read` 可查看首个命中章节。旧 `by_package` 保留兼容。
- **严禁**将 `status: "superseded"`、`archived`、`proposed`（RFC）或 `external`（DSH）文档当作现行源码实现。
- 所有手写文档（除 `docs/journal/` 外）顶部必须包含单层 YAML Frontmatter：`title`、`domain`、`kind`、`status`、`truth_source`、`packages`、`updated`（被替代时必填 `superseded_by`）。

### 3. 每次更新后写入路由表（写到哪个区域 · 写什么内容 · 禁写什么）

| 变更类型 | 必须写入的目标位置与章节 | 必须写入的具体内容 | 禁止写入 / 必跑命令 |
| --- | --- | --- | --- |
| **1. 日常 Bug 修复 / 小功能 / 样式微调** | ① `docs/journal/更新日志/YYYY-MM.md`（当月末尾追加）<br>② `docs/journal/学习笔记/YYYY-MM.md`（当月末尾追加） | 日期、触发条件、设计取舍、逐文件改动清单、行为变化、验证命令与结果、数据/兼容/回退影响及已知限制；学习笔记补充原理、例子与模块配合。 | 不新建分支日文档或旧单文件；若同时改了 `protocol`/路由/工具/`task-machine.ts`，必跑 `pnpm docs:generate && pnpm check:docs`。 |
| **2. 改动协议 / 路由 / 内置工具 / 状态机**（`packages/protocol`、`apps/server/src/routes*`、`packages/tools`、`task-machine.ts`） | 仅改源码注释/JSDoc 与 `transitionNotes`（然后生成 `docs/_generated/*`） | 在 TS 源码本身写清字段语义、默认值、兼容行为及状态转换守卫说明（`task-machine.ts` 的 `transitionNotes`）。 | **严禁手改 `docs/_generated/*`**；必跑 `pnpm docs:generate && pnpm check:docs`。 |
| **3. 改动模块架构 / 调用链 / 并发锁 / 取消 / 权限 / 存储 / 恢复机制** | 对应域 `docs/domains/<domain>/SPEC.md`（覆盖更新）<br>+ 按需同步当月 `更新日志/YYYY-MM.md` 与 `学习笔记/YYYY-MM.md` | 按四段更新：① **职责与文件级模块地图**（真实存在的源码路径与分工）；② **架构拓扑与时序/状态 Mermaid 图**（含异常/阻断/异步反馈流）；③ **核心不变量、并发/锁/事务/失败与恢复路径**（区分同步调用 vs 异步事件、控制流 vs 数据流、内存态 vs 持久化）；④ **已知坑与关联文档**。 | 禁止手抄全量 TS 字段表/函数列表；严禁把未实现设计写成已实现；必跑 `pnpm docs:generate && pnpm check:docs`。 |
| **4. 重大架构选型或替代旧方案** | 新建 `docs/adr/ADR-NNNN-<slug>.md`；旧 ADR 改状态 | 背景、候选备选方案与对比、最终决策、收益/代价与适用边界；如替代旧决策，将旧 ADR 的 `status` 改为 `superseded` 并填写 `superseded_by`。 | 禁止直接删除或篡改旧 ADR 正文；必跑 `pnpm docs:generate && pnpm check:docs`。 |
| **5. 尚未落地的目标架构或大方案** | 新建/更新 `docs/rfcs/RFC-NNNN-<slug>.md` | 目标设计、与现行源码的差异清单、分阶段实施切面、风险与验收条件；顶部标明 `status: proposed`、`truth_source: false`。 | **严禁混写进 `SPEC.md`**；必跑 `pnpm docs:generate && pnpm check:docs`。 |
| **6. 新增 / 修改评测用例与验收标准** | `docs/evals/*.md`（对应题库文件） | 前置条件、提示词、标准答案、评分项、一票否决项及验证边界。 | 禁止把未执行的评测标记为已通过；必跑 `pnpm docs:generate && pnpm check:docs`。 |
| **7. 禁止手改区 / 只读区** | — | — | **严禁手改** `docs/index.json`、`docs/README.md`、`docs/_generated/*`；**严禁修改** `docs/history/*`、`docs/external/*`、`docs/archives/ui-experiments/`、`docs/assets/{icons,readme}/` 的既有内容（除非用户明确要求）。 |

#### 代码包 → 域 `SPEC.md` 全仓精确映射表（应用、业务包与 Vendor）

| 代码包 / 目录 | 目标域文档 |
| --- | --- |
| `apps/cli`、`packages/agent-core`、`packages/agent-registry`、`packages/scheduler`、`packages/session-projection`、`packages/telemetry`、`vendor/cordis`、跨子系统全景 | `docs/domains/overview/SPEC.md` |
| `packages/agent-loop`、`packages/llm`、`packages/verifier`、`packages/conversation-trace`、`packages/application`、`packages/skills` | `docs/domains/agent-loop/SPEC.md` |
| `packages/context-engine`、`packages/protocol`、`packages/memory`、`packages/system-prompt` | `docs/domains/context/SPEC.md` |
| `packages/subagent`、`packages/runtime` | `docs/domains/subagent/SPEC.md` |
| `packages/tool-runtime`、`packages/tools`、`packages/terminal-runtime`、`packages/sandbox`、`packages/permissions`、`packages/workspace` | `docs/domains/runtime/SPEC.md` |
| `packages/ui`、`apps/web`、`apps/desktop` | `docs/domains/ui/SPEC.md` |
| `packages/storage`、`packages/session`、`packages/storage-manager`、`apps/server` | `docs/domains/storage/SPEC.md` |

#### `SPEC.md` 超大型项目工程级编写模板（怎么写）

所有 `docs/domains/<domain>/SPEC.md` **不设行数上限，越详尽、越贴近真实源码越好**，必须覆盖以下 8 个标准板块（严禁只写 5–10 行的空泛提纲）：

1. **职责边界、非目标与依赖红线**：清晰写明本域负责什么、不负责什么、与其他域的调用方向及硬性依赖约束（例如客户端不得引用服务端模块）。
2. **文件级源码地图**：表格列出本域所有关键源码的真实路径（反引号包裹，`scripts/check-docs.ts` 会实盘校验）、核心导出符号、职责与上下游依赖。
3. **架构拓扑与端到端流程图（至少 2–3 张高密度多色 Mermaid 图）**：
   - 必须包含：**系统/模块分层拓扑图（`flowchart`）** + **关键业务链路时序图（`sequenceDiagram`）** + **状态机 / 异常降级 / ER 数据关系图（按域选用 `flowchart` / `stateDiagram-v2` / `erDiagram`）**。
   - 采用虚线阶段分组框（`Stage I / II / III`）、多色语义 `classDef`、实线控制流 vs 虚线数据/反馈流；**必须标出异常、阻断、超时、取消与回退分支**，禁止用只有 5–8 个方框的简图敷衍。
4. **端到端调用链逐阶段拆解**：按真实执行顺序写清核心函数入口与流转，**显式区分**：同步调用 vs 异步 `await`/微任务、JS 事件循环逻辑对象 vs OS 子进程/容器/浏览器进程、SQLite 事务内 vs 事务外。
5. **运行期内存对象、并发锁、取消信号与定时器生命周期**：说明进程内 `Map` / `Set` / `WeakMap` / `AbortController` / `Timer` / 并发槽位 / 写锁的创建位置、所有权、共享范围、取消传播、清理释放时机与竞态保护。
6. **失败路径、崩溃恢复、幂等性与安全边界**：写明超时、限流、上游报错、进程崩溃、磁盘不一致、版本冲突（409）、越权访问（401/403/404）等场景下的真实处理路径、是否自动重试、是否需要人工核对及数据影响。
7. **关键配置项、环境变量、阈值常量与设计取舍**：列出真实生效的环境变量、默认值、限额/超时/缓存上限及“为什么这样设计、放弃了什么备选方案”。
8. **已知坑、验证命令与关联文档**：列出真实踩过的坑、未实测边界（如跨平台限制）、对应测试文件与命令、以及 `_generated/`、`adr/`、`rfcs/`、`evals/` 链接。

#### `ADR` / `RFC` / `评测` / `日志` 编写要点与验收红线

- **ADR（`docs/adr/ADR-NNNN-<slug>.md`）**：必填背景、候选方案对比表、最终决策、收益/代价、适用边界；替代旧决策时仅将旧 ADR 的 `status` 改为 `superseded` 并填写 `superseded_by`。
- **RFC（`docs/rfcs/RFC-NNNN-<slug>.md`）**：必填目标架构、与现行源码的差异清单、分阶段实施切面、风险与验收条件；顶部固定 `status: proposed`、`truth_source: false`，**严禁混写进 `SPEC.md`**。
- **评测（`docs/evals/*.md`）**：必填前置条件、提示词、标准答案、评分表、一票否决项及验证边界，未执行项严禁标为通过。
- **更新日志与学习笔记（`docs/journal/{更新日志,学习笔记}/YYYY-MM.md`）**：按月追加、不覆盖历史月份；日志必须写逐文件改动、触发条件、验证命令与实测结果、兼容/回退影响；学习笔记侧重原理、例子与模块配合。
- **文档验收红线**：① 每次变更文档或 `protocol`/路由/工具/`task-machine.ts` 后必跑 `pnpm docs:generate && pnpm check:docs`；② `SPEC.md` 中每一个反引号源码路径必须实盘存在；③ 严禁把静态推测或未落地 RFC 写成已实现能力。

### 4. 开发执行流程与门禁

1. 先查 `docs/index.json`（或运行 `pnpm docs:find`）定位目标域 `SPEC.md` 与相关源码及最新月份的开发记录（`docs/journal/更新日志/YYYY-MM.md`、`docs/journal/学习笔记/YYYY-MM.md`）。
2. 完成代码或文档修改后，按上表确定文档写入区域；实际代码修改同步追加当月 `更新日志/YYYY-MM.md` 与 `学习笔记/YYYY-MM.md`（与上方「优化记录」保持一致）。
3. 执行相关行为测试、类型检查、构建，以及 `pnpm docs:generate && pnpm check:docs`（改了文档或协议/路由/工具/状态机时必跑）。
4. `packages/subagent/subagent-contract/test/task-machine.test.mjs` 已与 `docs/` 解耦，权威转换规则及说明直接位于 `packages/subagent/subagent-contract/src/task-machine.ts`（`transitions` + `transitionNotes`）。
5. 未经实际测试验证的结论明确标记为静态分析或待验证；最终交付说明列出代码变更、文档变更、验证结果及遗留问题。

### 每次修改代码后的空间清理

- 每次修改代码后都要检查空间占用，包括未运行测试的情况。清理本次工作产生的多余缓存，以及已确认属于本项目且不再使用的历史临时文件。保留开发、运行、复测、排查和交付仍需的全部内容。
- 优先使用本次独立的测试目录，测试前确认已有文件。每轮测试结束后，无论通过、失败或中断，都要停止本次不再需要的测试进程，清理本次产生且不再需要的测试缓存、临时数据库、沙箱、日志、下载包、临时脚本及一次性构建产物，再检查是否有残留。
- 清理前核对路径、归属及各工作目录和进程的使用状态。临时目录中的符号链接只移除链接本身，严禁跟随链接清理目标。保护用户数据、历史工作、源码、有效依赖、构建产物和共享缓存。禁止笼统清空 `.data/`、`build/`、系统临时目录或共享依赖仓库。归属或用途不明的文件保留并说明。

## 功能目录结构

- `apps/` 和 `packages/` 中每个承载独立功能的目录都必须包含 `src/` 和 `test/` 两个直属子目录。功能组下面有多个独立功能时，每个功能分别遵循此结构。
- `src/` 放该功能的正式实现，包括入口、业务逻辑和内部类型。`test/` 放该功能的测试和专用夹具，目录名统一使用单数 `test`。`vendor/` 中的第三方源码保留独立的版本、许可证与测试目录。
- 新建或整理功能目录时按此结构组织文件。迁移已有文件时要同步更新导入路径和测试发现配置，确保调用方和测试命令仍能找到它们。

以会话恢复为例，目标结构如下。

```text
packages/agent-registry/
├── src/                   # Agent 注册表实现
└── test/                  # Agent 注册表测试
```

## 代码注释风格

- 后续新增和修改代码沿用本项目的中文讲解风格，先阅读邻近模块的原有注释。
- 简单函数用一句话说明职责；复杂流程用多行注释说明目的、必要步骤及边界，必要时给短例子。
- 重点解释“为什么这样做、以前的做法有什么问题、什么情况下不能这样用”，不逐行翻译语法。
- 数据字段说明含义、默认值和兼容行为；涉及权限、事务、迁移和历史版本时解释失败路径及数据影响。
- 区分当前视图和全部历史、引用和正文、记录保留和真实文件回滚；不能把尚未实现的能力写成已实现。
- 修改行为时同步更新相关旧注释，避免代码已变、说明仍停留在旧版本；不为增加篇幅添加重复注释。
- 更新日志（`docs/journal/更新日志/YYYY-MM.md`）负责完整记录每次代码变更的逐文件细节、行为变化、验证结果与数据/回退边界；学习笔记（`docs/journal/学习笔记/YYYY-MM.md`）侧重解释设计原理、例子与模块配合。

## UI 一致性

- 修改 UI、字体、颜色、图标或布局前，先在当前项目里找同类页面或组件，核对它的实际呈现和样式来源。同一区域的同类元素优先使用同一个组件或样式。
- 优先复用现有组件、图标库、CSS 类和主题变量。字号、字重、文字颜色、行高、间距、对齐、图标尺寸和位置，以及悬停、选中等状态，都以找到的同类界面为准。比如归档列表沿用侧栏项目行、对话行和折叠箭头的样式。
- 用户提供参考图、指定对齐对象或明确要求调整样式时，按用户指定的范围处理。项目里没有直接对应的样式时，先说明最接近的参照和需要新增的部分，沿用项目的视觉规则做最小补充。
- 修改完成后，把结果与参照界面对照，检查字号、颜色、布局和图标位置。优先在浏览器验证，并如实区分视觉验收与类型检查、构建的结果。

## 修改结果展示

- 用户要求的是 Codex 原生文件变更展示：修改的代码文件、增加/删除行数以及可展开的代码差异。
- 优先使用逐文件补丁修改，便于原生变更记录；不另建修改说明 MD，不用文档链接代替代码差异，也不自动打开此类文档。
- 原生展示由客户端提供，不能伪造增删行数或声称用户已看到。详细代码变更记录必须写入当月 `docs/journal/更新日志/YYYY-MM.md`（原理解释同步记入当月 `docs/journal/学习笔记/YYYY-MM.md`），不能用文档链接代替原生差异展示。


## GitHub 同步

- 远程仓库：https://github.com/cxwhhh/a-ai.git，使用 origin/main。
- 默认保留本地修改。只有用户明确要求提交或上传 GitHub 时，才执行对应的 git commit 或 git push；此前的自动同步授权已撤销。
- 任务完成、学习笔记更新或检查通过均不代表取得提交和推送授权。仅要求本地提交时，只执行提交；仅讨论开发方案时，不提前实施业务代码。
- 提交前检查差异，只提交本次任务涉及的修改，不混入用户其他未提交内容。
- 代码修改执行类型检查、构建及相关行为测试；纯文档修改检查文档差异，不强制运行业务测试。
- 检查失败时明确报告失败原因，不主动提交或推送；不得跳过断言或检查。用户针对已知失败另有明确同步指示时，按当次要求执行并如实说明验证结果。
- 提交说明准确描述改动。没有修改时不创建空提交。
- 推送失败或出现远程冲突时明确报告，不强制推送、不覆盖远程历史。
- 用户要求先审批修改方案时，仍须先取得同意。

## 表达与配图规范（专业文字为主、架构与流程按需配图）

### 1. 核心原则：文字为主，必要时配图

- **默认以专业文字输出为主**：日常问答、代码修改说明、问题确认、参数解释、简单排障与执行结果汇报，直接用结构清晰、精炼专业的文字（配简洁要点或对照表）回答，**不主动配图**。
- **仅在必要时输出图**：仅当涉及**多阶段流程、系统/模块架构、跨模块调用链、数据流/控制流或状态机迁移**，且图示确实比纯文字更清晰时，才配一张主图辅助说明。
- **图与文字互补不重复**：配图时开篇 1–2 句给结论，图中呈现拓扑与流向，文字仅补充关键约束、取舍与边界，不把图中内容逐条复述成流水账。

### 2. 配图视觉规范（仅在触发配图时生效）

采用学术论文风（IEEE / NeurIPS / Nature）多色语义分层，拒绝单调单一色调：

- **多色语义色板（适配浅深主题）**：
  - 输入与上下文层：钢蓝灰（Slate `#475569`）
  - 核心规划与推理层：学术靛蓝（Indigo `#4F46E5`）
  - 静态校验 / 编译 / 中间件层：暖琥珀（Amber `#D97706`）
  - 执行 / 调度 / 工具层：学术青绿（Teal `#0D9488`）
  - 状态 / 持久化 / 产出层：学术丁香紫（Violet `#7C3AED`）
  - 风险 / 阻断 / 异常回退路径：柔珊瑚红（Rose `#E11D48`）
- **结构元素**：虚线阶段分组框（`Stage I / II / III`）、柔和圆角节点 + 精炼术语标签、正交折线箭头、实线控制流 vs 虚线反馈/数据流，必要时附极简图例；字号 ≥ 12px，留白充足。

### 3. 配图格式与 Token 节省策略（触发配图时）

- **统一使用多色学术 Mermaid 代码块**：用 `subgraph` 分层 + `classDef` 多色语义配色，零额外工具回合，输出约 150–350 tokens，不生成临时文件。
- **对话中不生成 SVG / HTML 图形**：为节省 Token，回答中一律使用 Mermaid 代码块，不再生成内联 SVG/HTML 图表（仅当用户明确要求导出 `docs/diagrams/` 持久化图件时例外）。

### 4. 表达专业化要求

- 结论前置，使用准确的工程与架构术语，明确区分**控制流 vs 数据流**、**编译期静态检查 vs 运行期调度**、**已实现能力 vs 目标设计**、**同步调用 vs 异步事件**。
- 删除空泛过渡语和重复铺垫，每条文字说明都提供新信息。
