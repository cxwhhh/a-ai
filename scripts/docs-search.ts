import { fromMarkdown } from "mdast-util-from-markdown";
import GithubSlugger from "github-slugger";
import type { DocMeta, GeneratedFile } from "./generate-docs.ts";
import { read, type Facts } from "./docs-source.ts";
import { search, type SectionRecord } from "./docs-find.ts";

export { search };

// 过滤高频通用标识符，避免 sections.json 被无区分度短词污染。
const STOP_SYMBOLS = new Set([
  "src", "apps", "packages", "vendor", "scripts", "docs", "test", "tests", "lib", "index",
  "run", "env", "key", "keys", "val", "value", "data", "item", "name", "path", "file",
  "type", "text", "line", "list", "map", "set", "get", "add", "has", "out", "res", "req",
  "err", "error", "msg", "code", "info", "meta", "node", "root", "dir", "url", "row", "col",
  "end", "start", "count", "size", "max", "min", "log", "now", "arg", "args", "ctx", "raw",
  "str", "num", "obj", "api", "app", "web", "cli", "chat", "user", "role", "kind", "mode",
  "body", "step", "task", "plan", "pool", "lock", "time", "date", "next", "prev", "last",
  "init", "load", "save", "read", "send", "stop", "open", "push", "sync", "sort", "find",
  "from", "with", "when", "then", "true", "false", "null", "void", "this", "self", "state",
  "event", "input", "output", "result", "status", "config", "detail", "source", "target",
  "record", "string", "number", "boolean", "default", "context", "message", "session",
  "request", "response", "content", "payload", "summary", "version", "history", "unknown",
  "agent", "Agent", "Schema", "Runtime",
]);

// 使用 Markdown 实际标题文本生成锚点，重复标题按出现次序加后缀。围栏里的 # 不参与。
export function headings(text: string) {
  const slugger = new GithubSlugger();
  type Node = { type: string; value?: string; children?: Node[] };
  const plain = (n: Node): string => n.value ?? n.children?.map(plain).join("") ?? "";
  // Markdown 会把 YAML 结束线误判为 Setext 标题。保留换行以维持原始文件行号。
  const markdown = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, block => block.replace(/[^\n]/g, ""));
  return fromMarkdown(markdown).children.filter(n => n.type === "heading").map(n => {
    const title = plain(n);
    return { title, anchor: slugger.slug(title), start: n.position!.start.line, depth: n.depth };
  });
}

function extractRoutes(body: string): string[] {
  const routes = new Set<string>();
  for (const m of body.matchAll(/`?(\/api\/[a-zA-Z0-9_/\[\]-]+)`?/g)) {
    routes.add(m[1]);
  }
  // 从 http-routes.md 表格行 `| `/api/chat` | `POST` `GET` | ... |` 提取方法+路由组合。
  for (const line of body.split("\n")) {
    const row = line.match(/^\|\s*`(\/api\/[^`]+)`\s*\|\s*([^|]+)\|/);
    if (!row) continue;
    const url = row[1];
    routes.add(url);
    for (const m of row[2].matchAll(/`(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)`/g)) {
      routes.add(`${m[1]} ${url}`);
    }
  }
  return [...routes].sort();
}

function extractTerms(body: string): string[] {
  const terms = new Set<string>();
  for (const m of body.matchAll(/\*\*([^*`\n]{2,20})\*\*/g)) {
    const cleaned = m[1].trim().replace(/[：:、，。()（）]/g, "");
    if (cleaned.length >= 2 && cleaned.length <= 20) terms.add(cleaned);
  }
  for (const m of body.matchAll(/\b(A_[A-Z0-9_]{2,}|ADR-\d{4}|RFC-\d{4}|E0\d|T0\d)\b/g)) {
    terms.add(m[1]);
  }
  // 收录中文核心机制短语（如“断线恢复”“临时授权”“写锁”），仅取反引号外正文中的短词片段避免索引膨胀。
  for (const m of body.matchAll(/[\u4e00-\u9fa5]{2,8}/g)) {
    terms.add(m[0]);
  }
  return [...terms].sort();
}

export function buildSections(docs: DocMeta[], outputs: GeneratedFile[], facts: Facts) {
  const sections: SectionRecord[] = [];
  const indexedKinds = new Set(["spec", "adr", "eval"]);
  const currentDocs = docs
    .filter(d => indexedKinds.has(d.kind) && d.status === "current" && d.truth_source)
    .map(d => ({ relPath: d.path, content: read(d.path) }));
  const names = new Set([...facts.symbols.values()].flatMap(s => [...s]));
  for (const { relPath, content } of [...currentDocs, ...outputs]) {
    const lines = content.trimEnd().split("\n");
    const headers = headings(content);
    let parentSource = "";
    for (const [index, h] of headers.entries()) {
      if (h.depth === 2) parentSource = facts.symbols.has(h.title) ? h.title : "";
      const end = (headers[index + 1]?.start ?? lines.length + 1) - 1;
      const body = lines.slice(h.start - 1, end).join("\n");
      const sources = new Set(body.match(/(?:packages|apps|scripts|vendor)\/[\w./\[\]-]+\.[cm]?[jt]sx?\b/g));
      if (parentSource) sources.add(parentSource);
      const symbols = new Set(
        (body.match(/[a-zA-Z_]\w*/g) ?? []).filter(t => names.has(t) && t.length > 2 && !STOP_SYMBOLS.has(t)),
      );
      const routes = extractRoutes(body);
      const terms = extractTerms(body);
      sections.push({
        path: relPath,
        title: h.title,
        anchor: h.anchor,
        start: h.start,
        end,
        sources: [...sources].sort(),
        symbols: [...symbols].sort(),
        ...(routes.length ? { routes } : {}),
        ...(terms.length ? { terms } : {}),
      });
    }
  }
  // 按符号反查文件时保留所有同名声明。分离大索引，常规包查询无需读取源码或全部规范。
  return {
    schema_version: 2,
    sections,
    declarations: Object.fromEntries(
      [...facts.symbols].filter(([file]) => file.includes("/src/")).map(([file, set]) => [file, [...set].sort()]),
    ),
  };
}
