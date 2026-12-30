// 零外部依赖查询 CLI：仅使用 Node 内置模块读取 docs/index.json 与 docs/_generated/sections.json，
// 保证未安装 devDependencies 或处于只读环境时 `pnpm docs:find` 也能直接运行。
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = path.resolve(import.meta.dirname, "..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

export interface SectionRecord {
  path: string;
  title: string;
  anchor: string;
  start: number;
  end: number;
  sources: string[];
  symbols: string[];
  routes?: string[];
  terms?: string[];
}

export interface SectionIndexPayload {
  schema_version: number;
  sections: SectionRecord[];
  declarations: Record<string, string[]>;
}

const DOMAINS = new Set(["overview", "agent-loop", "context", "subagent", "runtime", "ui", "storage"]);

export function search(query: string) {
  const index = JSON.parse(read("docs/index.json"));
  if (index.schema_version !== 2) {
    throw new Error(`docs/index.json schema_version 不兼容（期望 2，实际 ${String(index.schema_version)}），请运行 pnpm docs:generate`);
  }
  const route = index.by_package_kind?.[query];
  if (route?.spec) return route;

  const sectionData: SectionIndexPayload = JSON.parse(read(index.section_index));
  if (sectionData.schema_version !== 2) {
    throw new Error(`${index.section_index} schema_version 不兼容（期望 2，实际 ${String(sectionData.schema_version)}），请运行 pnpm docs:generate`);
  }
  const { sections, declarations } = sectionData;
  const qLower = query.toLowerCase();
  const routeOnly = query.match(/(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\/\S+)/i)?.[1]?.toLowerCase();
  const isDomainAlias = DOMAINS.has(qLower);

  const paths = Object.keys(declarations).filter(p => {
    const pLower = p.toLowerCase();
    return pLower === qLower || pLower.endsWith("/" + qLower) || declarations[p].some(sym => sym.toLowerCase() === qLower);
  });
  const exact = new Set(paths);

  const matches = sections.map(s => {
    let score = 0;
    const titleLower = s.title.toLowerCase();
    if (s.title === query) score += 100;
    else if (titleLower === qLower) score += 90;
    if (titleLower.includes(qLower)) score += 35;
    if (titleLower.startsWith(qLower)) score += 20;
    if (s.sources.some(p => exact.has(p))) score += 20;
    if (s.symbols.includes(query)) score += 30;
    else if (s.symbols.some(sym => sym.toLowerCase() === qLower)) score += 22;
    if (s.routes?.length) {
      if (s.routes.some(r => r.toLowerCase() === qLower)) score += 45;
      else if (s.routes.some(r => r.toLowerCase().includes(qLower) || (routeOnly && r.toLowerCase().includes(routeOnly)))) score += 28;
      // 查 HTTP 路由时优先置顶权威路由表 http-routes.md。
      if (/^(?:(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+)?\/api\//i.test(query) && s.path === "docs/_generated/http-routes.md") {
        score += 10;
      }
    }
    if (s.terms?.length) {
      if (s.terms.some(t => t.toLowerCase() === qLower)) score += 32;
      else if (s.terms.some(t => t.toLowerCase().includes(qLower))) score += 18;
    }
    // 输入领域简称（如 subagent、storage）时，置顶对应领域 SPEC 的主标题，避免被短字段名抢跑。
    if (isDomainAlias && s.path === `docs/domains/${qLower}/SPEC.md` && s.anchor.includes("规范") ||
        (isDomainAlias && s.path === `docs/domains/${qLower}/SPEC.md` && s.start <= 15)) {
      score += 50;
    }
    if (s.path.startsWith("docs/domains/") && score) score += 5;
    return { ...s, score };
  }).filter(s => s.score).sort((a, b) => b.score - a.score || (a.end - a.start) - (b.end - b.start));

  return {
    paths,
    matches: matches.slice(0, 8).map(({ path: p, title, anchor, start, end }) => ({ path: p, title, anchor, start, end })),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const query = args.find(arg => !arg.startsWith("--"))?.trim();
  if (!query) throw new Error("请传入包名、领域名、文件路径、路由、符号或主题");
  const result = search(query);
  const hit = result.matches?.[0];
  if (args.includes("--read") && hit) {
    console.log(hit.path + "#" + hit.anchor);
    console.log(read(hit.path).split("\n").slice(hit.start - 1, hit.end).join("\n"));
  } else {
    console.log(JSON.stringify(result, null, 2));
  }
}
