import { JSDOM } from "jsdom";
import { transitions, type TaskEvent } from "../packages/subagent/subagent-contract/src/task-machine.ts";
import type { Facts } from "./docs-source.ts";

export function policyErrors(file: string, meta: Record<string, unknown>) {
  const issues: string[] = [];
  if ((file.startsWith("docs/rfcs/") || meta.kind === "rfc") && (meta.kind !== "rfc" || meta.status !== "proposed" || meta.truth_source !== false))
    issues.push("RFC 必须使用 proposed、truth_source=false");
  if (file.startsWith("docs/history/") && !["archived", "superseded"].includes(String(meta.status))) issues.push("历史记录状态非法");
  if (file.startsWith("docs/external/") && meta.status !== "external") issues.push("外部调研状态非法");
  if (typeof meta.title !== "string" || !meta.title.trim()) issues.push("缺少有效标题");
  if (Array.isArray(meta.packages) && meta.packages.some(pkg => typeof pkg !== "string" || !pkg.trim())) issues.push("包路径不能为空");
  if (file.startsWith("docs/domains/") && (meta.kind !== "spec" || meta.status !== "current" || !meta.truth_source ||
      file !== "docs/domains/" + meta.domain + "/SPEC.md")) issues.push("领域与现行 SPEC 路径不符");
  if (meta.status !== "current" && meta.truth_source !== false) issues.push("非现行文档不得作为事实源");
  if (meta.status === "superseded" && (typeof meta.superseded_by !== "string" || !meta.superseded_by.trim() || meta.superseded_by === file))
    issues.push("superseded 必须指定其他 superseded_by 目标");
  return issues;
}

const topics = [/职责/, /源码地图/, /架构|拓扑/, /调用链|装配|写入|交互/, /生命周期|并发|运行期|进程池/, /失败|恢复/, /配置|阈值/, /验证命令/];
export function templateErrors(text: string) {
  const sections = text.split(/^## /m).slice(1);
  const issues: string[] = [];
  if (sections.length !== topics.length) issues.push("需要八个二级章节");
  for (const [i, pattern] of topics.entries()) {
    const [title, ...body] = (sections[i] ?? "").split("\n");
    if (!title.startsWith((i + 1) + ". ") || !pattern.test(title) || !body.join("").trim()) issues.push("第 " + (i + 1) + " 节缺失或主题错误");
  }
  const diagrams = [...text.matchAll(/^```mermaid\s+([\w-]+)/gm)].map(m => m[1]);
  if (!diagrams.includes("flowchart") || !diagrams.includes("sequenceDiagram") || diagrams.length < 3)
    issues.push("需包含拓扑、时序和状态或异常图");
  return issues;
}

/** 手写图允许选取核心分支，但每条边都必须能由事件表推导，全部状态均须出现。 */
export function stateErrors(diagram: string) {
  const issues: string[] = [];
  const seen = new Set<string>();
  for (const line of diagram.split("\n")) {
    if (!line.includes("-->")) continue;
    const m = line.trim().match(/^(\w+|\[\*\])\s+-->\s+(\w+|\[\*\])(?:\s*:\s*(\w+))?/);
    if (!m) { issues.push(line); continue; }
    const [, from, to, event] = m;
    seen.add(from);
    seen.add(to);
    if (from === "[*]" && to === "pending" && event === "enroll") continue;
    if (to === "[*]" && ["succeeded", "failed", "cancelled", "skipped"].includes(from)) continue;
    const rule = transitions[event as TaskEvent];
    if (!Object.hasOwn(transitions, event) || !(rule[0] as readonly string[]).includes(from) || rule[1] !== to)
      issues.push("转换不符 " + line);
  }
  for (const state of new Set(Object.values(transitions).map(t => t[1]))) if (!seen.has(state)) issues.push("缺少状态 " + state);
  return issues;
}

/** 直接比较空库迁移后的每一条外键，标签用列名消除同一对表间多条关系的歧义。 */
export function erErrors(diagram: string, tables: Facts["tables"]) {
  const expected = new Set(tables.flatMap(t => t.relations.map(r => [r.parent, r.edge, r.child, ":", r.field].join(" "))));
  const issues: string[] = [];
  for (const line of diagram.split("\n")) {
    if (!line.includes("--") && !line.includes("..")) continue;
    const edge = line.trim().replace(/\s+/g, " ");
    if (!expected.delete(edge)) issues.push("关系或基数不符 " + edge);
  }
  for (const edge of expected) issues.push("缺少外键 " + edge);
  return issues;
}

export function sourceErrors(text: string, facts: Facts) {
  const errors: string[] = [];
  const known = new Set([...facts.callables.values()].flatMap(set => [...set]));
  for (const line of text.split("\n")) {
    const files = [...line.matchAll(/`((?:packages|apps|scripts|vendor)\/[^` ]+\.[cm]?[jt]sx?)`/g)].map(m => m[1]);
    const mapRow = line.startsWith("| `") && files.length && line.startsWith("| `" + files[0] + "`");
    if (mapRow) {
      for (const m of line.split("|")[1].matchAll(/`([\w.-]+\.[cm]?[jt]sx?)`/g))
        files.push(files[0].slice(0, files[0].lastIndexOf("/") + 1) + m[1]);
      for (const file of files) if (!facts.symbols.has(file)) errors.push("源码地图路径不存在 " + file);
    }
    for (const [, prefix, name] of line.matchAll(/`(?:(\w+)\.)?(\w+)\(\)`/g)) {
      if (prefix === "AbortController" && name === "abort") continue;
      const symbol = prefix ? prefix + "." + name : name;
      if (mapRow ? !files.some(file => facts.callables.get(file)?.has(symbol)) : !known.has(name) && !known.has(symbol))
        errors.push("未找到函数 " + name + "() " + files.join(", "));
    }
    const row = line.match(/^\| `([A-Z_]+)` \| `([^`]+)`/);
    if (row && /^(A_|PORT$|HOSTNAME$)/.test(row[1]) && !facts.defaults.get(row[1])?.has(row[2])) errors.push("配置默认值不符 " + row[1]);
    for (const [, name, value] of line.matchAll(/`((?!A_)[A-Z_]+)\s*=\s*([\d_]+)`/g)) {
      if (!facts.constants.get(name)?.has(value.replaceAll("_", ""))) errors.push("常量不符 " + name);
    }
    for (const [, name, value] of line.matchAll(/`(A_[A-Z_]+)`：默认 `(\w+)`/g)) {
      if (!facts.defaults.get(name)?.has(value)) errors.push("环境变量默认值不符 " + name);
    }
    if (line.includes("`ChildCapacity.used / queue / pressure`")) {
      const capacity = new Map([...line.matchAll(/(\w+)=(\d+)/g)].map(m => [m[1], Number(m[2])]));
      for (const [name, value] of facts.capacity) if (capacity.get(name) !== value) errors.push("默认容量不符 " + name);
    }
    for (const [, field, seconds] of line.matchAll(/`(firstTokenTimeoutMs|idleTimeoutMs)`（默认 `(\d+)s`）/g)) {
      const constant = field === "firstTokenTimeoutMs" ? "DEFAULT_FIRST_TOKEN_TIMEOUT_MS" : "DEFAULT_IDLE_TIMEOUT_MS";
      if (!facts.constants.get(constant)?.has(String(Number(seconds) * 1000))) errors.push("超时默认值不符 " + field);
    }
    for (const [, name, value] of line.matchAll(/`Settings\.(\w+)`[^`\n]*默认\s*`(\w+)`/g)) {
      if (String(facts.settingsDefaults[name as keyof typeof facts.settingsDefaults]) !== value) errors.push("默认设置不符 " + name);
    }
  }
  return errors;
}

/** Mermaid 在加载时绑定 DOMPurify，先提供无脚本、无外部资源的 DOM，再导入解析器。 */
export async function mermaidParser() {
  const dom = new JSDOM();
  Object.assign(globalThis, { window: dom.window, document: dom.window.document });
  const { default: mermaid } = await import("mermaid");
  mermaid.initialize({ startOnLoad: false, securityLevel: "strict" });
  return async (source: string) => { await mermaid.parse(source); };
}
