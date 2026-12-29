import fs from "node:fs";
import path from "node:path";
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

// 2. 校验所有本地相对链接与图片（跳过 journal 与 dsh 历史外部 Windows 路径）
const linkFiles = ["README.md", "AGENTS.md", ...listMd("docs").filter((f) => !f.startsWith("docs/journal/"))];
const linkPat = /!?\[[^\]]*\]\(([^)]+)\)/g;
let checkedLinks = 0;
for (const rel of linkFiles) {
  const raw = fs.readFileSync(path.join(ROOT, rel), "utf8");
  const stripped = raw.replace(/```[\s\S]*?```/g, "");
  const baseDir = path.dirname(path.join(ROOT, rel));
  for (const match of stripped.matchAll(linkPat)) {
    const rawTarget = match[1].trim();
    if (!rawTarget || /^(https?:|mailto:|#)/.test(rawTarget)) continue;
    const target = rawTarget.split(/\s+/)[0];
    if (rel.startsWith("docs/external/dsh/") && /^[A-Za-z]:\//.test(target)) continue;
    const pathPart = decodeURIComponent(target.split("#", 1)[0]);
    if (!pathPart) continue;
    checkedLinks++;
    const resolved = path.resolve(baseDir, pathPart);
    if (!fs.existsSync(resolved)) errors.push(`[broken-link] ${rel} -> ${target}`);
  }
}

// 3. 校验现行 SPEC.md 反引号中的源码路径真实存在
const specFiles = listMd("docs/domains");
const codePathPat = /`((?:packages|apps|scripts)\/[A-Za-z0-9_.\-/[\]]+\.(?:ts|tsx|mjs|cjs|js))`/g;
let checkedCodePaths = 0;
for (const rel of specFiles) {
  const raw = fs.readFileSync(path.join(ROOT, rel), "utf8");
  for (const match of raw.matchAll(codePathPat)) {
    const p = match[1];
    if (p.includes("*")) continue;
    checkedCodePaths++;
    if (!fs.existsSync(path.join(ROOT, p))) errors.push(`[stale-path] ${rel} 引用了不存在的源码路径: ${p}`);
  }
}

// 4. 校验自动生成产物无漂移
const generated = buildAllGenerated();
for (const g of generated) {
  const abs = path.join(ROOT, g.relPath);
  if (!fs.existsSync(abs) || fs.readFileSync(abs, "utf8") !== g.content) {
    errors.push(`[drift] 生成产物已过期，请运行 pnpm docs:generate: ${g.relPath}`);
  }
}

if (errors.length) {
  console.error(`文档门禁检查失败（${errors.length} 项）：\n${errors.map((e) => `  - ${e}`).join("\n")}`);
  process.exitCode = 1;
} else {
  console.log(`文档门禁检查通过：${managedFiles.length} 篇 Frontmatter 合法，${checkedLinks} 条链接有效，${checkedCodePaths} 个 SPEC 源码路径有效，${generated.length} 份生成产物无漂移。`);
}
