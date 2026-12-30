import fs from "node:fs";
import { pathToFileURL } from "node:url";
import path from "node:path";
import ts from "typescript";
import { parse } from "yaml";
import { collectFacts, references, packages, packageMeta, type Facts, files, banner } from "./docs-source.ts";
import { buildSections } from "./docs-search.ts";
import { transitions, transitionNotes, type TaskEvent } from "../packages/subagent/subagent-contract/src/task-machine.ts";

const ROOT = path.resolve(import.meta.dirname, "..");

export interface DocMeta {
  path: string;
  title: string;
  domain: string;
  kind: string;
  status: string;
  truth_source: boolean;
  superseded_by?: string;
  packages: string[];
  updated: string;
}

export interface GeneratedFile {
  relPath: string;
  content: string;
}

function readText(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

function listFilesRecursive(relDir: string, ext: string): string[] {
  const full = path.join(ROOT, relDir);
  if (!fs.existsSync(full)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    const child = path.posix.join(relDir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(child, ext));
    else if (entry.name.endsWith(ext)) out.push(child);
  }
  return out.sort();
}

function hasExportModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  return (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
}

function getProperty(obj: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const key = ts.isIdentifier(prop.name) ? prop.name.text : ts.isStringLiteral(prop.name) ? prop.name.text : undefined;
      if (key === name) return prop.initializer;
    }
  }
  return undefined;
}

function literalText(expr: ts.Expression | undefined): string {
  if (!expr) return "";
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text;
  if (expr.kind === ts.SyntaxKind.TrueKeyword) return "true";
  if (expr.kind === ts.SyntaxKind.FalseKeyword) return "false";
  return expr.getText().replace(/\s+/g, " ").trim();
}

/** 用声明原文保留字段类型、注释、联合、常量值和索引签名。另列继承字段，避免只看到派生类新增的部分。 */
function genProtocolTypes(): string {
  const paths = listFilesRecursive("packages/protocol/src", ".ts");
  const program = ts.createProgram(paths.map(p => path.join(ROOT, p)), {
    module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    target: ts.ScriptTarget.Latest, types: [], strict: true, skipLibCheck: true,
  });
  const checker = program.getTypeChecker();
  const lines = [banner, "", "# Protocol 完整类型与常量", "",
    "按文件列出类型、接口、枚举、再导出、常量和导出函数签名，保留依赖的局部类型。运行日志明细见[事件目录](./runtime-events.md)。", ""];
  const portable = (type: string) => type.replaceAll(ROOT.replaceAll("\\", "/") + "/", "");
  for (const rel of paths) {
    const sf = program.getSourceFile(path.join(ROOT, rel))!;
    lines.push(`## ${rel}`, "");
    for (const stmt of sf.statements) {
      if (ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt)) {
        lines.push("```ts", stmt.getText(sf), "```", "");
        continue;
      }
      if (ts.isFunctionDeclaration(stmt) && hasExportModifier(stmt)) {
        const signature = checker.getSignatureFromDeclaration(stmt);
        if (!signature) throw new Error("无法解析协议函数签名 " + rel);
        const name = stmt.name?.text ?? "default";
        const detail = checker.signatureToString(signature, stmt, ts.TypeFormatFlags.NoTruncation);
        const comment = stmt.getFullText(sf).slice(0, stmt.getLeadingTriviaWidth(sf)).trim();
        lines.push("### " + name, "", "```ts");
        if (comment) lines.push(comment);
        lines.push("declare function " + name + portable(detail) + ";", "```", "");
        continue;
      }
      let name: string;
      if (ts.isVariableStatement(stmt) && hasExportModifier(stmt)) {
        name = stmt.declarationList.declarations.map(d => d.name.getText(sf)).join(", ");
      } else if (ts.isTypeAliasDeclaration(stmt) || ts.isInterfaceDeclaration(stmt) || ts.isEnumDeclaration(stmt)) {
        name = stmt.name.text;
      } else continue;
      lines.push("### " + name, "");
      if (ts.isInterfaceDeclaration(stmt) && stmt.heritageClauses) {
        const own = new Set(stmt.members.map(m => m.name?.getText(sf)));
        const inherited = checker.getTypeAtLocation(stmt).getProperties().filter(p => !own.has(p.name));
        if (!inherited.length && program.getSemanticDiagnostics(sf).length) throw new Error(`无法解析继承 ${name}`);
        for (const prop of inherited) {
          const type = portable(checker.typeToString(checker.getTypeOfSymbolAtLocation(prop, stmt), stmt, ts.TypeFormatFlags.NoTruncation));
          lines.push("- 继承 `" + prop.name + (prop.flags & ts.SymbolFlags.Optional ? "?" : "") + ": " + type + "`");
        }
        lines.push("");
      }
      lines.push("```ts", stmt.getFullText(sf).trim(), "```", "");
    }
  }
  return lines.join("\n").trimEnd() + "\n";
}

function genSubagentTransitions(): string {
  const events = Object.keys(transitions) as TaskEvent[];
  const states = [...new Set(events.flatMap((e) => [...transitions[e][0], transitions[e][1]]))].sort();
  let combos = 0;
  const rows = events.map((event) => {
    const [from, to] = transitions[event];
    combos += from.length;
    return `| ${from.join(" ")} | \`${event}\` | \`${to}\` | ${transitionNotes[event]} |`;
  });
  return [
    "<!-- AUTO-GENERATED by scripts/generate-docs.ts — DO NOT EDIT MANUALLY -->",
    "",
    "# Subagent 任务状态机转换表（自动生成）",
    "",
    "> 来源：`packages/subagent/subagent-contract/src/task-machine.ts`（直接导入 `transitions` 与 `transitionNotes`）。请勿手改；修改源码后运行 `pnpm docs:generate`。",
    "",
    `- **状态数**：${states.length}（${states.map((s) => `\`${s}\``).join("、")}）`,
    `- **规则数**：${events.length}`,
    `- **合法 (state, event) 组合数**：${combos}`,
    "",
    "<!-- transitions:start -->",
    "| 来源 | 事件 | 目标 | 守卫与同事务动作 |",
    "| --- | --- | --- | --- |",
    ...rows,
    "<!-- transitions:end -->",
    "",
  ].join("\n");
}

/** 3. 生成服务端 HTTP 路由清单。 */
function genHttpRoutes(): string {
  const routesPath = "apps/server/src/routes.ts";
  const sf = ts.createSourceFile(routesPath, readText(routesPath), ts.ScriptTarget.Latest, true);
  const imports = new Map<string, string>();
  const registered: { url: string; mod: string }[] = [];

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && stmt.importClause?.namedBindings && ts.isNamespaceImport(stmt.importClause.namedBindings) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      imports.set(stmt.importClause.namedBindings.name.text, stmt.moduleSpecifier.text);
    }
    if (ts.isExpressionStatement(stmt) && ts.isCallExpression(stmt.expression)) {
      const expr = stmt.expression;
      if (ts.isPropertyAccessExpression(expr.expression) && expr.expression.name.text === "register" && expr.arguments.length === 2) {
        const url = literalText(expr.arguments[0]);
        const mod = expr.arguments[1].getText(sf);
        registered.push({ url, mod });
      }
    }
  }

  const rows: string[] = [];
  for (const { url, mod } of registered) {
    const spec = imports.get(mod) ?? "";
    const relFile = spec ? path.posix.normalize(path.posix.join(path.posix.dirname(routesPath), spec)) + ".ts" : "";
    const methods: string[] = [];
    if (relFile && fs.existsSync(path.join(ROOT, relFile))) {
      const rsf = ts.createSourceFile(relFile, readText(relFile), ts.ScriptTarget.Latest, true);
      for (const s of rsf.statements) {
        if (!hasExportModifier(s)) continue;
        if (ts.isFunctionDeclaration(s) && s.name && /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(s.name.text)) {
          methods.push(s.name.text);
        } else if (ts.isVariableStatement(s)) {
          for (const d of s.declarationList.declarations) {
            if (ts.isIdentifier(d.name) && /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(d.name.text)) {
              methods.push(d.name.text);
            }
          }
        }
      }
    }
    if (!methods.length) throw new Error("无法解析路由方法 " + url + " " + mod);
    rows.push(`| \`${url}\` | ${methods.map((m) => `\`${m}\``).join(" ")} | \`${relFile}\` |`);
  }

  return [
    "<!-- AUTO-GENERATED by scripts/generate-docs.ts — DO NOT EDIT MANUALLY -->",
    "",
    "# 服务端 HTTP 路由清单（自动生成）",
    "",
    "> 来源：`apps/server/src/routes.ts` 及各 `route.ts`（经 TypeScript AST 提取）。请勿手改；修改路由后运行 `pnpm docs:generate`。",
    "",
    `- **已注册路由数**：${registered.length}`,
    "",
    "| URL | 导出方法 | 实现文件 |",
    "| --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
}

/** 4. 生成内置工具注册表与策略目录。 */
function genToolCatalog(): string {
  const indexPath = "packages/tool-runtime/src/index.ts";
  const sf = ts.createSourceFile(indexPath, readText(indexPath), ts.ScriptTarget.Latest, true);
  const imports = new Map<string, string>();
  const rawNames: string[] = [];

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && stmt.importClause?.namedBindings && ts.isNamedImports(stmt.importClause.namedBindings) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(indexPath), stmt.moduleSpecifier.text)) + ".ts";
      for (const el of stmt.importClause.namedBindings.elements) {
        imports.set(el.name.text, target);
      }
    }
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === "RAW" && decl.initializer && ts.isArrayLiteralExpression(decl.initializer)) {
          for (const elem of decl.initializer.elements) {
            if (ts.isIdentifier(elem)) rawNames.push(elem.text);
          }
        }
      }
    }
  }

  const fileAstCache = new Map<string, ts.SourceFile>();
  const getAst = (rel: string): ts.SourceFile | undefined => {
    if (fileAstCache.has(rel)) return fileAstCache.get(rel);
    if (!fs.existsSync(path.join(ROOT, rel))) return undefined;
    const ast = ts.createSourceFile(rel, readText(rel), ts.ScriptTarget.Latest, true);
    fileAstCache.set(rel, ast);
    return ast;
  };

  const rows: string[] = [];
  for (const id of rawNames) {
    const rel = imports.get(id) ?? "";
    const ast = rel ? getAst(rel) : undefined;
    let toolName = id;
    let effect = "—";
    let parallelSafe = "false";
    let approvalPolicy = "default";
    let deferred = "常驻";
    if (ast) {
      for (const s of ast.statements) {
        if (!ts.isVariableStatement(s)) continue;
        for (const d of s.declarationList.declarations) {
          if (!ts.isIdentifier(d.name) || d.name.text !== id || !d.initializer || !ts.isObjectLiteralExpression(d.initializer)) continue;
          const spec = getProperty(d.initializer, "spec");
          if (spec && ts.isObjectLiteralExpression(spec)) {
            const n = literalText(getProperty(spec, "name"));
            if (n) toolName = n;
          }
          const ps = literalText(getProperty(d.initializer, "parallelSafe"));
          if (ps) parallelSafe = ps;
          const meta = getProperty(d.initializer, "meta");
          if (meta && ts.isObjectLiteralExpression(meta)) {
            effect = literalText(getProperty(meta, "effect")) || "—";
            const ap = literalText(getProperty(meta, "approvalPolicy"));
            if (ap) approvalPolicy = ap;
            const db = literalText(getProperty(meta, "deferredBrief"));
            if (db) deferred = "按需加载";
          }
        }
      }
    }
    rows.push(`| \`${toolName}\` | \`${effect}\` | \`${parallelSafe}\` | \`${approvalPolicy}\` | ${deferred} | \`${rel}\` |`);
  }

  return [
    "<!-- AUTO-GENERATED by scripts/generate-docs.ts — DO NOT EDIT MANUALLY -->",
    "",
    "# 内置工具注册表与策略目录（自动生成）",
    "",
    "> 来源：`packages/tool-runtime/src/index.ts` 及 `packages/tools/src/*.ts`（经 TypeScript AST 提取，另加运行时 `load_tools`）。请勿手改；修改工具后运行 `pnpm docs:generate`。",
    "",
    `- **内置工具数（不含动态生成的 \`load_tools\`）**：${rawNames.length}`,
    "",
    "| 工具名 | effect | parallelSafe | approvalPolicy | 加载策略 | 源码位置 |",
    "| --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
}

/** 按 YAML 规则解析前置元数据，拒绝重复键，保留布尔值与字符串的差别。 */
export function parseFrontmatter(content: string): { meta: Record<string, string | boolean | string[]> | null; body: string } {
  content = content.replaceAll("\r\n", "\n");
  if (!content.startsWith("---\n")) return { meta: null, body: content };
  const end = content.indexOf("\n---\n", 4);
  if (end === -1) return { meta: null, body: content };
  const block = content.slice(4, end);
  const body = content.slice(end + 5);
  const meta = parse(block);
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) throw new Error("Frontmatter 必须为映射");
  return { meta, body };
}

export function collectDocsMeta(): DocMeta[] {
  const dirs = ["docs/domains", "docs/adr", "docs/rfcs", "docs/evals", "docs/history", "docs/external"];
  const files = dirs.flatMap((d) => listFilesRecursive(d, ".md"));
  const docs: DocMeta[] = [];
  for (const rel of files) {
    const { meta } = parseFrontmatter(readText(rel));
    if (!meta) continue;
    docs.push({
      path: rel,
      title: String(meta.title ?? ""),
      domain: String(meta.domain ?? ""),
      kind: String(meta.kind ?? ""),
      status: String(meta.status ?? ""),
      truth_source: meta.truth_source === true,
      ...(typeof meta.superseded_by === "string" && meta.superseded_by ? { superseded_by: meta.superseded_by } : {}),
      packages: Array.isArray(meta.packages) ? meta.packages : [],
      updated: String(meta.updated ?? ""),
    });
  }
  return docs.sort((a, b) => b.updated.localeCompare(a.updated) || a.path.localeCompare(b.path));
}

function genIndexAndReadme(docs: DocMeta[], outputs: GeneratedFile[]): { indexJson: string; archiveIndexJson: string; readmeMd: string } {
  const catalog: Record<string, [string, string, string[]]> = {
    "protocol-types": ["完整协议声明", "packages/protocol/src/**/*.ts", ["packages/protocol"]],
    "subagent-transitions": ["工作流转换与守卫", "packages/subagent/subagent-contract/src/task-machine.ts", ["packages/subagent"]],
    "http-routes": ["HTTP 路由", "apps/server/src/routes.ts", ["apps/server"]],
    "tool-catalog": ["工具注册与策略", "packages/tool-runtime/src/index.ts", ["packages/tools", "packages/tool-runtime"]],
    "database-schema": ["数据库结构与索引", "packages/storage/src/db.ts", ["packages/storage", "packages/session"]],
    configuration: ["环境变量与设置默认值", "apps / packages", packages],
    "package-dependencies": ["包间直接依赖与循环检测", "apps / packages / vendor", [...packages, "vendor/cordis"]],
    "runtime-events": ["运行事件与消息", "packages/protocol/src/lib/shared.ts + packages/storage/src/log-schema.ts", ["packages/protocol", "packages/storage", "packages/agent-loop"]],
    "permission-matrix": ["权限矩阵", "packages/subagent/subagent-guardrails/src/capability-scope.ts", ["packages/subagent", "packages/permissions", "packages/tool-runtime", "packages/tools"]],
    "test-catalog": ["测试目录", "tests / apps / packages / vendor", [...packages, "vendor/cordis"]],
  };
  const generated = outputs.map(({ relPath }) => {
    const [title, source, pkgs] = catalog[path.basename(relPath, ".md")];
    return { path: relPath, title, source, packages: pkgs, kind: "reference", status: "current", truth_source: true };
  });

  const byPackage: Record<string, string[]> = {};
  for (const d of docs) {
    if (d.status !== "current" || !d.truth_source) continue;
    for (const pkg of d.packages) {
      byPackage[pkg] ??= [];
      byPackage[pkg].push(d.path);
    }
  }
  const sortedByPackage: Record<string, string[]> = {};
  for (const key of Object.keys(byPackage).sort()) sortedByPackage[key] = byPackage[key].sort();

  // 将现行/治理文档与历史/外部档案拆分：index.json 保持轻量，档案条目单独存于 archive-index.json。
  const governingKinds = new Set(["spec", "adr", "rfc", "eval"]);
  const activeDocs = docs.filter(d => governingKinds.has(d.kind));
  const archivedDocs = docs.filter(d => !governingKinds.has(d.kind));

  // v1 的 by_package 保留原形。新消费者按类型取规范、参考、决策或验收标准。
  const routes = Object.fromEntries(Object.keys(sortedByPackage).map(pkg => {
    const pick = (kind: string) => sortedByPackage[pkg].filter(p => docs.some(d => d.path === p && d.kind === kind));
    return [pkg, { spec: pick("spec"), adr: pick("adr"), eval: pick("eval"),
      reference: generated.filter(g => g.packages.includes(pkg)).map(g => g.path) }];
  }));
  const indexPayload = {
    schema_version: 2,
    app_version: packageMeta.version,
    node_engine: packageMeta.nodeEngine,
    generated_by: "scripts/generate-docs.ts",
    ai_protocol: {
      default_filter: "status == 'current' && truth_source == true",
      ignore_by_default: ["superseded", "archived", "proposed", "external"],
      source_of_truth_order: ["TypeScript source", "docs/_generated/*", "docs/domains/*/SPEC.md", "docs/adr/* (status=current)"],
    },
    generated,
    by_package: sortedByPackage,
    by_package_kind: routes,
    section_index: "docs/_generated/sections.json",
    archive_index: "docs/_generated/archive-index.json",
    documents: activeDocs,
  };
  const archivePayload = {
    schema_version: 2,
    generated_by: "scripts/generate-docs.ts",
    documents: archivedDocs,
  };

  const specs = docs
    .filter((d) => d.kind === "spec" && d.status === "current" && d.truth_source)
    .sort((a, b) => (a.domain === "overview" ? -1 : b.domain === "overview" ? 1 : a.domain.localeCompare(b.domain)));
  const adrs = docs.filter((d) => d.kind === "adr").sort((a, b) => a.path.localeCompare(b.path));
  const rfcs = docs.filter((d) => d.kind === "rfc").sort((a, b) => a.path.localeCompare(b.path));
  const evals = docs.filter((d) => d.kind === "eval").sort((a, b) => a.path.localeCompare(b.path));
  const histories = docs.filter((d) => d.kind === "history" || d.kind === "postmortem");
  const externals = docs.filter((d) => d.kind === "external");
  const listMonthly = (dir: string) => fs.existsSync(path.join(ROOT, dir))
    ? fs.readdirSync(path.join(ROOT, dir)).filter(f => /^\d{4}-\d{2}\.md$/.test(f)).sort().reverse()
    : [];
  const changelogMonths = listMonthly("docs/journal/更新日志");
  const notesMonths = listMonthly("docs/journal/学习笔记");

  const linkFromDocs = (repoPath: string) => "./" + repoPath.replace(/^docs\//, "");

  const readmeLines: string[] = [
    "<!-- AUTO-GENERATED by scripts/generate-docs.ts — DO NOT EDIT MANUALLY -->",
    "",
    "# A.ai 开发文档总导航（AI-Native 三层架构）",
    "",
    "> 本目录采用「**现行规范 `domains/` + 机器生成参考 `_generated/` + 演进档案 `adr/rfcs/evals/history/`**」三层解耦体系。",
    "> 机器可读检索入口：[`index.json`](./index.json) · 历史档案索引：[`archive-index.json`](./_generated/archive-index.json) · 重建与校验：`pnpm docs:generate && pnpm check:docs`。",
    "",
    "## AI 检索协议（强制）",
    "",
    "1. **先读 [`index.json`](./index.json)**，默认只加载 `status: \"current\"` 且 `truth_source: true`、命中目标代码包的 `SPEC.md` 与对应 `_generated/*.md`。",
    "2. **严禁**把 `status: \"superseded\"`（历史）、`status: \"proposed\"`（RFC 提案）或 `status: \"external\"`（DSH 外部参考）当作现行源码实现。",
    "3. 涉及具体 TypeScript 字段、HTTP 路由、内置工具策略或状态机规则时，直接查阅 `_generated/` 或源码本身。",
    "4. 精准检索用零外部依赖 CLI `pnpm docs:find WriteLockCoordinator`、`pnpm docs:find subagent`、`pnpm docs:find POST /api/chat` 或 `pnpm docs:find 写锁`。追加 `--read` 读取最相关片段。按包先取 `by_package_kind.spec`，需要时再取 reference、adr、eval。章节索引单独存储于 [sections.json](./_generated/sections.json)。",
    "",
    `当前版本 \`v${packageMeta.version}\`（Node \`${packageMeta.nodeEngine}\`），覆盖 ${packages.filter(p => p.startsWith("apps/")).length} 个应用、${packages.filter(p => p.startsWith("packages/")).length} 个业务包。`,
    "",
    "## 文档体系架构",
    "",
    "```mermaid",
    "flowchart TB",
    '  subgraph A["Stage I · 依据"]',
    '    TS["业务源码与测试"] --> AST["TypeScript AST 与类型检查器"]',
    '    TS --> PROBE["临时空库与能力探测"]',
    '    TS -.人工核对.-> SPEC["领域 SPEC"]',
    "  end",
    '  subgraph B["Stage II · 生成与归档"]',
    '    AST --> REF["自动生成参考与依赖环"]',
    "    PROBE --> REF",
    '    META["决策、提案、评测、历史与外部资料"] --> IDX["轻量 index.json 与 archive-index.json"]',
    "    SPEC --> IDX",
    "    REF --> IDX",
    '    SPEC --> SECT["sections.json (SPEC/ADR/Eval/参考)"]',
    "    REF --> SECT",
    "  end",
    '  subgraph C["Stage III · 检索与检查"]',
    '    IDX --> FIND["零依赖 docs-find.ts"]',
    "    SECT --> FIND",
    '    IDX --> CHECK{"check:docs"}',
    "    SECT --> CHECK",
    "    AST -.声明与默认值.-> CHECK",
    "    PROBE -.外键与能力.-> CHECK",
    '    CHECK -->|失败| FAIL["报告文件与差异"]',
    '    CHECK -->|通过| PASS["本地校验与 CI 通过"]',
    "  end",
    "  classDef input fill:#475569,color:#fff",
    "  classDef core fill:#4F46E5,color:#fff",
    "  classDef data fill:#7C3AED,color:#fff",
    "  classDef run fill:#0D9488,color:#fff",
    "  classDef gate fill:#D97706,color:#fff",
    "  classDef risk fill:#E11D48,color:#fff",
    "  class TS,META input",
    "  class AST,PROBE core",
    "  class REF,IDX,SECT,SPEC data",
    "  class FIND,PASS run",
    "  class CHECK gate",
    "  class FAIL risk",
    "  style A stroke-dasharray:5 3",
    "  style B stroke-dasharray:5 3",
    "  style C stroke-dasharray:5 3",
    "```",
    "",
    "## 文档实体关系",
    "",
    "以下为文档索引的逻辑关系。包与文档可多对多关联，检索只为现行 SPEC 与生成参考建立章节记录。日志与学习笔记独立追加，由本页链接。",
    "",
    "```mermaid",
    "erDiagram",
    "  PACKAGE ||--o{ SOURCE_FILE : contains",
    "  SOURCE_FILE ||--o{ SYMBOL : declares",
    "  SOURCE_FILE }o--o{ REFERENCE : feeds",
    "  PACKAGE }o--o{ DOCUMENT : packages",
    "  PACKAGE }o--o{ REFERENCE : references",
    "  DOCUMENT |o--o{ DOCUMENT : supersedes",
    "  REFERENCE |o--o{ DOCUMENT : supersedes",
    "  DOCUMENT |o--o{ SECTION : spec",
    "  REFERENCE |o--o{ SECTION : generated",
    "  SECTION }o--o{ SOURCE_FILE : mentions",
    "  SECTION }o--o{ SYMBOL : mentions",
    "  DOCUMENT {",
    "    string path PK",
    "    string kind",
    "    string status",
    "    boolean truth_source",
    "    string superseded_by",
    "  }",
    "  SECTION {",
    "    string path",
    "    string anchor",
    "    int start",
    "    int end",
    "  }",
    "```",
    "",
    "## 1. 现行真相源（`domains/*/SPEC.md`）",
    "",
    "| 领域 | 文档 | 覆盖代码包 | 更新日期 |",
    "| --- | --- | --- | --- |",
    ...specs.map((d) => `| \`${d.domain}\` | [${d.title}](${linkFromDocs(d.path)}) | ${d.packages.map((p) => `\`${p}\``).join(" ")} | ${d.updated} |`),
    "",
    "## 2. 机器生成参考（`_generated/`，禁止手改）",
    "",
    "| 文件 | 内容 | 源码来源 |",
    "| --- | --- | --- |",
    ...generated.map((g) => `| [${g.title}](${linkFromDocs(g.path)}) | 源码提取或隔离探测 | \`${g.source}\` |`),
    "",
    "## 3. 架构决策记录（`adr/`）",
    "",
    "| 文档 | 状态 | 替代目标 | 更新日期 |",
    "| --- | --- | --- | --- |",
    ...adrs.map((d) => `| [${d.title}](${linkFromDocs(d.path)}) | \`${d.status}\` | ${d.superseded_by ? `[\`${d.superseded_by}\`](${linkFromDocs(d.superseded_by)})` : "—"} | ${d.updated} |`),
    "",
    "## 4. 目标提案与路线图（`rfcs/`，尚未全部实现）",
    "",
    "| 文档 | 领域 | 更新日期 |",
    "| --- | --- | --- |",
    ...rfcs.map((d) => `| [${d.title}](${linkFromDocs(d.path)}) | \`${d.domain}\` | ${d.updated} |`),
    "",
    "## 5. 评测规范与题库（`evals/`）",
    "",
    "| 文档 | 覆盖范围 | 更新日期 |",
    "| --- | --- | --- |",
    ...evals.map((d) => `| [${d.title}](${linkFromDocs(d.path)}) | ${d.packages.map((p) => `\`${p}\``).join(" ")} | ${d.updated} |`),
    "",
    "## 6. 按代码包反查现行文档",
    "",
    "| 代码包 | 现行规范 | 架构决策 | 评测标准 |",
    "| --- | --- | --- | --- |",
    ...Object.entries(routes).map(([pkg, route]) => {
      const links = (paths: string[]) => paths.map(p => {
        const doc = docs.find(d => d.path === p)!;
        const label = doc.kind === "spec" ? doc.domain + "/SPEC.md" : doc.title;
        return `[${label}](${linkFromDocs(p)})`;
      }).join(" · ") || "—";
      return "| `" + pkg + "` | " + [route.spec, route.adr, route.eval].map(links).join(" | ") + " |";
    }),
    "",
    "## 7. 历史演进档案（`history/`，共 " + histories.length + " 篇，仅供溯源）",
    "",
    "| 日期 | 类型 | 状态 | 文档 | 现行替代 |",
    "| --- | --- | --- | --- | --- |",
    ...histories.map((d) => `| ${d.updated} | \`${d.kind}\` | \`${d.status}\` | [${d.title}](${linkFromDocs(d.path)}) | ${d.superseded_by ? `[查看现行](${linkFromDocs(d.superseded_by)})` : "—"} |`),
    "",
    "## 8. 保留目录与外部参考",
    "",
    "- **更新日志（按月拆分，严禁覆写历史月份）**：" + changelogMonths.map(f => `[\`${f}\`](./journal/更新日志/${f})`).join(" · "),
    "- **学习笔记（按月拆分，严禁覆写历史月份）**：" + notesMonths.map(f => `[\`${f}\`](./journal/学习笔记/${f})`).join(" · "),
    "- **外部只读调研**：" + externals.map((d) => `[${d.title}](${linkFromDocs(d.path)})`).join(" · ") + "（`truth_source: false`）",
    "- **静态里程碑图件**：[`diagrams/architecture/`](./diagrams/architecture/) · [`diagrams/runtime/`](./diagrams/runtime/) · [`diagrams/subagent/`](./diagrams/subagent/)（" + files("docs/diagrams").length + " 个文件）",
    "- **原位保留静态资产**：`archives/ui-experiments/` · [`assets/icons/agent-icons/`](./assets/icons/agent-icons/README.md) · `assets/readme/`",
    "",
  ];

  // 紧凑排版：保留对象 2 空格缩进，将纯字符串数组压到单行，显著降低 AI 单次 read_file 的行数开销。
  const formatIndexJson = (value: unknown) => JSON.stringify(value, null, 2).replace(
    /\[\n(\s+)"([^"\n]*)"(?:,\n\s+"([^"\n]*)")*\n\s+\]/g,
    (block) => {
      const items = [...block.matchAll(/"([^"\n]*)"/g)].map(m => JSON.stringify(m[1]));
      return items.join(", ").length <= 160 ? `[${items.join(", ")}]` : block;
    },
  ) + "\n";

  return {
    indexJson: formatIndexJson(indexPayload),
    archiveIndexJson: formatIndexJson(archivePayload),
    readmeMd: readmeLines.join("\n"),
  };
}

export function buildAllGenerated(facts: Facts = collectFacts()): GeneratedFile[] {
  const docs = collectDocsMeta();
  const outputs = [
    { relPath: "docs/_generated/protocol-types.md", content: genProtocolTypes() },
    { relPath: "docs/_generated/subagent-transitions.md", content: genSubagentTransitions() },
    { relPath: "docs/_generated/http-routes.md", content: genHttpRoutes() },
    { relPath: "docs/_generated/tool-catalog.md", content: genToolCatalog() },
    ...Object.entries(references(facts)).map(([name, content]) => ({ relPath: "docs/_generated/" + name + ".md", content })),
  ];
  const { indexJson, archiveIndexJson, readmeMd } = genIndexAndReadme(docs, outputs);
  // AST 未识别新增注册写法时应阻断生成，避免目录静默漏项或回退为占位策略。
  const toolRows = outputs.find(f => f.relPath.endsWith("/tool-catalog.md"))!.content;
  for (const tool of facts.tools) {
    if (tool.name === "load_tools" || tool.effect === "委派") continue;
    const prefix = "| `" + tool.name + "` | `" + tool.effect + "` |";
    if (!toolRows.includes(prefix)) throw new Error("注册表与工具目录不一致 " + tool.name);
  }
  const sections = buildSections(docs, outputs, facts);
  return [
    ...outputs,
    { relPath: "docs/_generated/sections.json", content: JSON.stringify(sections) + "\n" },
    { relPath: "docs/_generated/archive-index.json", content: archiveIndexJson },
    { relPath: "docs/index.json", content: indexJson },
    { relPath: "docs/README.md", content: readmeMd },
  ];
}

function main() {
  const checkOnly = process.argv.includes("--check");
  const files = buildAllGenerated();
  const drifted: string[] = [];
  for (const f of files) {
    const abs = path.join(ROOT, f.relPath);
    if (checkOnly) {
      if (!fs.existsSync(abs) || fs.readFileSync(abs, "utf8") !== f.content) drifted.push(f.relPath);
    } else {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, f.content, "utf8");
    }
  }
  if (checkOnly) {
    if (drifted.length) {
      console.error(`文档产物存在漂移（请运行 pnpm docs:generate）：\n${drifted.map((d) => `  - ${d}`).join("\n")}`);
      process.exitCode = 1;
    } else {
      console.log(`文档生成产物与源码一致（${files.length} 个文件）`);
    }
  } else {
    console.log(`已生成 ${files.length} 个文档产物：\n${files.map((f) => `  - ${f.relPath}`).join("\n")}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
