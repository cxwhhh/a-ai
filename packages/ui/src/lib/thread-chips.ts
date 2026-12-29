/**
 * 将项目主对话正文中出现的已知线程名称转换为行内可点击芯片（参考 file-chips.ts 的 HAST 处理模式）。
 * - 线程名按长度降序排列并转义正则特殊字符，防止短名称抢占长名称（如「验收线程」抢占「验收整合与发布线程」）；
 * - 跳过 pre / code / a / script / style 以及已生成的 .file-chip / .thread-chip，避免破坏代码块与文件芯片。
 */
type HNode = {
  type: string;
  tagName?: string;
  value?: string;
  children?: HNode[];
  properties?: Record<string, unknown>;
};

const SKIP_TAGS = new Set(["pre", "code", "a", "script", "style"]);

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasChipClass(node: HNode): boolean {
  const cls = node.properties?.className;
  if (typeof cls === "string") return cls.split(/\s+/).some((c) => c === "file-chip" || c === "thread-chip");
  if (Array.isArray(cls)) return cls.some((c) => c === "file-chip" || c === "thread-chip");
  return false;
}

export function createRehypeThreadChips(names: readonly string[]) {
  const ordered = [...new Set(names.map((n) => n.trim()).filter((n) => n.length >= 2))]
    .sort((a, b) => b.length - a.length);
  if (!ordered.length) return () => () => {};
  const pattern = new RegExp(`(${ordered.map(escapeRegExp).join("|")})`, "g");

  const split = (text: string): HNode[] => {
    const out: HNode[] = [];
    let last = 0;
    pattern.lastIndex = 0;
    for (const m of text.matchAll(pattern)) {
      const idx = m.index ?? 0;
      if (idx > last) out.push({ type: "text", value: text.slice(last, idx) });
      out.push({
        type: "element",
        tagName: "span",
        properties: { className: ["thread-chip"], dataThreadName: m[0] },
        children: [{ type: "text", value: m[0] }],
      });
      last = idx + m[0].length;
    }
    if (last === 0) return [{ type: "text", value: text }];
    if (last < text.length) out.push({ type: "text", value: text.slice(last) });
    return out;
  };

  const walk = (node: HNode) => {
    if (!node.children) return;
    const next: HNode[] = [];
    for (const child of node.children) {
      if (child.type === "element") {
        if (!SKIP_TAGS.has(child.tagName ?? "") && !hasChipClass(child)) walk(child);
        next.push(child);
      } else if (child.type === "text" && child.value) {
        next.push(...split(child.value));
      } else {
        next.push(child);
      }
    }
    node.children = next;
  };

  return () => (tree: HNode) => walk(tree);
}
