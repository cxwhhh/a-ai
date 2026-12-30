import fs from "node:fs";
import path from "node:path";
import { fromMarkdown } from "mdast-util-from-markdown";
import { collectFacts, packages, read } from "./docs-source.ts";
import { headings } from "./docs-search.ts";
import { policyErrors, templateErrors, erErrors, stateErrors, mermaidParser, sourceErrors } from "./docs-validation.ts";
import { buildAllGenerated, parseFrontmatter } from "./generate-docs.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const VALID_DOMAINS = new Set(["overview", "agent-loop", "context", "subagent", "runtime", "ui", "storage", "evals", "external"]);
const VALID_KINDS = new Set(["spec", "adr", "rfc", "eval", "history", "postmortem", "external"]);
const VALID_STATUS = new Set(["current", "proposed", "superseded", "archived", "external"]);

function listMd(relDir: string): string[] {
  const full = path.join(ROOT, relDir);
  if (!fs.existsSync(full)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    const child = path.posix.join(relDir, entry.name);
    if (entry.isDirectory()) out.push(...listMd(child));
    else if (entry.name.endsWith(".md")) out.push(child);
  }
  return out.sort();
}

const errors: string[] = [];
const facts = collectFacts();
const covered = new Set<string>();

// 1. 校验 Frontmatter 必填字段与枚举
const managedDirs = ["docs/domains", "docs/adr", "docs/rfcs", "docs/evals", "docs/history", "docs/external"];
const managedFiles = managedDirs.flatMap(listMd);
for (const rel of managedFiles) {
  const text = fs.readFileSync(path.join(ROOT, rel), "utf8");
  const { meta } = parseFrontmatter(text);
  if (!meta) {
    errors.push(`[frontmatter] 缺少 YAML Frontmatter: ${rel}`);
    continue;
  }
  for (const issue of policyErrors(rel, meta)) errors.push("[frontmatter] " + rel + " " + issue);
  if (meta.kind === "spec" && meta.status === "current" && meta.truth_source && Array.isArray(meta.packages)) {
    for (const pkg of meta.packages) {
      if (!packages.includes(pkg) && pkg !== "vendor/cordis") errors.push("[package] 未知业务包 " + pkg);
      covered.add(pkg);
    }
  }
  for (const req of ["title", "domain", "kind", "status", "truth_source", "packages", "updated"]) {
    if (!(req in meta)) errors.push(`[frontmatter] ${rel} 缺少字段 ${req}`);
  }
  if (!VALID_DOMAINS.has(String(meta.domain))) errors.push(`[frontmatter] ${rel} domain 非法: ${String(meta.domain)}`);
  if (!VALID_KINDS.has(String(meta.kind))) errors.push(`[frontmatter] ${rel} kind 非法: ${String(meta.kind)}`);
  if (!VALID_STATUS.has(String(meta.status))) errors.push(`[frontmatter] ${rel} status 非法: ${String(meta.status)}`);
  if (typeof meta.truth_source !== "boolean") errors.push(`[frontmatter] ${rel} truth_source 必须为布尔值`);
  if (!Array.isArray(meta.packages)) errors.push(`[frontmatter] ${rel} packages 必须为数组`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(meta.updated))) errors.push(`[frontmatter] ${rel} updated 必须为 YYYY-MM-DD`);
  if (typeof meta.superseded_by === "string" && meta.superseded_by && !fs.existsSync(path.join(ROOT, meta.superseded_by))) {
    errors.push(`[frontmatter] ${rel} superseded_by 目标不存在: ${meta.superseded_by}`);
  }
}

for (const pkg of [...packages, "vendor/cordis"]) if (!covered.has(pkg)) errors.push("[package] 缺少 SPEC " + pkg);

// 解析 Markdown 结构，检查页内、跨文件锚点与引用式链接，历史资料也参与语法检查。
const linkFiles = ["README.md", "AGENTS.md", ...listMd("docs")];
const anchorCache = new Map<string, Set<string>>();
let checkedLinks = 0;
let diagrams = 0;
const parseDiagram = await mermaidParser();
type MdNode = { type: string; url?: string; lang?: string | null; value?: string; children?: MdNode[]; position?: { start: { line: number } } };
function* nodes(n: MdNode): Generator<MdNode> {
  yield n;
  for (const child of n.children ?? []) yield* nodes(child);
}
for (const rel of linkFiles) {
  const raw = read(rel);
  // 日志保留原始路径以便溯源，仍解析其中的 Mermaid 示例。
  const journal = rel.startsWith("docs/journal/");
  const markdown = journal ? raw.match(/^```mermaid[^\n]*\n[\s\S]*?^```\s*$/gm)?.join("\n") ?? "" : raw;
  for (const node of nodes(fromMarkdown(markdown))) {
    const where = rel + ":" + node.position?.start.line;
    if (node.type === "code" && node.lang === "mermaid") {
      const diagram = node.value ?? "";
      try {
        await parseDiagram(diagram);
        diagrams++;
      } catch (error) {
        errors.push("[mermaid] " + where + " " + String(error).slice(0, 320));
      }
      if (rel === "docs/domains/subagent/SPEC.md" && diagram.startsWith("stateDiagram"))
        for (const e of stateErrors(diagram)) errors.push("[state] " + where + " " + e);
      if (rel === "docs/domains/storage/SPEC.md" && diagram.startsWith("erDiagram"))
        for (const e of erErrors(diagram, facts.tables)) errors.push("[ER] " + where + " " + e);
      if (rel === "docs/domains/ui/SPEC.md" && diagram.startsWith("stateDiagram")) {
        for (const [action] of diagram.matchAll(/\b[A-Z]+_[A-Z_]+\b/g))
          if (!facts.actions.has(action)) errors.push("[UI] " + where + " 未找到动作 " + action);
      }
    }
    if (!node.url || /^(https?:|mailto:|data:)/i.test(node.url)) continue;
    if (rel.startsWith("docs/external/dsh/") && /^[A-Za-z]:\//.test(node.url)) continue;
    const [file, fragment] = node.url.split("#").map(decodeURIComponent);
    const resolved = file ? path.resolve(ROOT, path.dirname(rel), file.split("?")[0]) : path.join(ROOT, rel);
    checkedLinks++;
    if (!fs.existsSync(resolved)) {
      errors.push(`[broken-link] ${where} -> ${node.url}`);
    } else if (fragment && resolved.endsWith(".md")) {
      if (!anchorCache.has(resolved)) {
        const target = fs.readFileSync(resolved, "utf8");
        const ids = new Set(headings(target).map(h => h.anchor));
        for (const m of target.matchAll(/<(?:a|span)\s+(?:name|id)=["']([^"']+)["']/gi)) ids.add(m[1]);
        anchorCache.set(resolved, ids);
      }
      if (!anchorCache.get(resolved)!.has(fragment)) errors.push("[anchor] " + where + " -> " + node.url);
    }
  }
}

// 3. 校验现行 SPEC.md 反引号中的源码路径真实存在（含 vendor/）
const specFiles = listMd("docs/domains");
const codePathPat = /`((?:packages|apps|scripts|vendor)\/[A-Za-z0-9_.\-/[\]]+\.(?:ts|tsx|mjs|cjs|js))`/g;
let checkedCodePaths = 0;
for (const rel of specFiles) {
  const raw = fs.readFileSync(path.join(ROOT, rel), "utf8");
  for (const issue of [...templateErrors(raw), ...sourceErrors(raw, facts)]) errors.push("[SPEC] " + rel + " " + issue);
  if (rel.endsWith("/storage/SPEC.md") && !raw.includes("\nerDiagram\n")) errors.push("[ER] 缺少存储关系图");
  if (/(subagent|ui)\/SPEC.md$/.test(rel) && !raw.includes("\nstateDiagram-v2\n")) errors.push("[state] 缺少状态图 " + rel);
  for (const match of raw.matchAll(codePathPat)) {
    const p = match[1];
    if (p.includes("*")) continue;
    checkedCodePaths++;
    if (!fs.existsSync(path.join(ROOT, p))) errors.push(`[stale-path] ${rel} 引用了不存在的源码路径: ${p}`);
  }
}

// 4. 校验按月拆分的日志/学习笔记目录布局
for (const legacy of ["docs/journal/更新日志.md", "docs/journal/学习笔记.md"]) {
  if (fs.existsSync(path.join(ROOT, legacy))) {
    errors.push(`[journal] 检测到已废弃的单文件 ${legacy}，请统一按月放入同名子目录 YYYY-MM.md`);
  }
}
for (const dir of ["docs/journal/更新日志", "docs/journal/学习笔记"]) {
  const full = path.join(ROOT, dir);
  if (!fs.existsSync(full) || !fs.statSync(full).isDirectory()) {
    errors.push(`[journal] 缺少按月目录: ${dir}`);
    continue;
  }
  const entries = fs.readdirSync(full).filter(f => f.endsWith(".md"));
  if (!entries.length) errors.push(`[journal] 目录为空: ${dir}`);
  for (const name of entries) {
    if (!/^\d{4}-\d{2}\.md$/.test(name)) errors.push(`[journal] 文件名必须符合 YYYY-MM.md: ${dir}/${name}`);
  }
}

// 5. 校验自动生成产物无漂移及 schema_version
const generated = buildAllGenerated(facts);
for (const g of generated) {
  const abs = path.join(ROOT, g.relPath);
  if (!fs.existsSync(abs) || fs.readFileSync(abs, "utf8") !== g.content) {
    errors.push(`[drift] 生成产物已过期，请运行 pnpm docs:generate: ${g.relPath}`);
  }
  if (["docs/index.json", "docs/_generated/sections.json", "docs/_generated/archive-index.json"].includes(g.relPath)) {
    const parsed = JSON.parse(g.content) as { schema_version?: number };
    if (parsed.schema_version !== 2) {
      errors.push(`[schema] ${g.relPath} schema_version 必须为 2，实际为 ${String(parsed.schema_version)}`);
    }
  }
}

if (errors.length) {
  console.error(`文档门禁检查失败（${errors.length} 项）：\n${errors.map((e) => `  - ${e}`).join("\n")}`);
  process.exitCode = 1;
} else {
  console.log(`文档门禁检查通过：${managedFiles.length} 篇 Frontmatter 合法，${checkedLinks} 条链接有效，${checkedCodePaths} 个 SPEC 源码路径有效，${generated.length} 份生成产物无漂移，${diagrams} 张 Mermaid 语法通过，${covered.size} 个目录有规范。`);
}
