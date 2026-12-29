import { pathToFileURL } from "node:url";
import { fromMarkdown } from "mdast-util-from-markdown";
import GithubSlugger from "github-slugger";
import type { DocMeta, GeneratedFile } from "./generate-docs.ts";
import { read, type Facts } from "./docs-source.ts";

type Section = {
  path: string; title: string; anchor: string; start: number; end: number;
  sources: string[]; symbols: string[];
};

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

export function buildSections(docs: DocMeta[], outputs: GeneratedFile[], facts: Facts) {
  const sections: Section[] = [];
  const specs = docs.filter(d => d.kind === "spec" && d.status === "current" && d.truth_source)
    .map(d => ({ relPath: d.path, content: read(d.path) }));
  const names = new Set([...facts.symbols.values()].flatMap(s => [...s]));
  for (const { relPath, content } of [...specs, ...outputs]) {
    const lines = content.trimEnd().split("\n");
    const headers = headings(content);
    let parentSource = "";
    for (const [index, h] of headers.entries()) {
      if (h.depth === 2) parentSource = facts.symbols.has(h.title) ? h.title : "";
      const end = (headers[index + 1]?.start ?? lines.length + 1) - 1;
      const body = lines.slice(h.start - 1, end).join("\n");
      const sources = new Set(body.match(/(?:packages|apps|scripts|vendor)\/[\w./\[\]-]+\.[cm]?[jt]sx?\b/g));
      if (parentSource) sources.add(parentSource);
      const symbols = new Set((body.match(/[a-zA-Z_]\w*/g) ?? []).filter(t => names.has(t) && t.length > 2));
      sections.push({ path: relPath, title: h.title, anchor: h.anchor, start: h.start, end,
        sources: [...sources].sort(), symbols: [...symbols].sort() });
    }
  }
  // 按符号反查文件时保留所有同名声明。分离大索引，常规包查询无需读取源码或全部规范。
  return { sections, declarations: Object.fromEntries([...facts.symbols].filter(([file]) => file.includes("/src/"))
    .map(([file, set]) => [file, [...set].sort()])) };
}

export function search(query: string) {
  const index = JSON.parse(read("docs/index.json"));
  const route = index.by_package_kind[query];
  if (route?.spec) return route;
  const { sections, declarations }: ReturnType<typeof buildSections> = JSON.parse(read(index.section_index));
  const paths = Object.keys(declarations).filter(p => p === query || p.endsWith("/" + query) || declarations[p].includes(query));
  const exact = new Set(paths);
  const matches = sections.map(s => {
    let score = 0;
    if (s.title === query) score += 100;
    if (s.title.toLowerCase().includes(query.toLowerCase())) score += 35;
    if (s.title.startsWith(query)) score += 10;
    if (s.sources.some(p => exact.has(p))) score += 20;
    if (s.symbols.includes(query)) score += 25;
    if (s.path.startsWith("docs/domains/") && score) score += 5;
    return { ...s, score };
  }).filter(s => s.score).sort((a, b) => b.score - a.score || (a.end - a.start) - (b.end - b.start));
  return { paths, matches: matches.slice(0, 8).map(({ path, title, anchor, start, end }) => ({ path, title, anchor, start, end })) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const query = args.find(arg => !arg.startsWith("--"))?.trim();
  if (!query) throw new Error("请传入包名、文件路径、符号或主题");
  const result = search(query);
  const hit = result.matches?.[0];
  if (args.includes("--read") && hit) {
    console.log(hit.path + "#" + hit.anchor);
    console.log(read(hit.path).split("\n").slice(hit.start - 1, hit.end).join("\n"));
  } else console.log(JSON.stringify(result, null, 2));
}
