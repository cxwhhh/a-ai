import { IChart, ICode, IDoc, IFile, IFolder, IGlobe, IImage, ITable } from "./Icons";
import { extOf, type OutputItem } from "../../../../protocol/src/lib/outputs";

export type Kind = OutputItem["icon"];
const GLYPH = { code: ICode, doc: IDoc, web: IGlobe, chart: IChart, file: IFile, folder: IFolder };

/**
 * 产出物 / 文件的类型图标，带颜色（和产出物页“创建新内容”卡片同一套色）：
 * 网页蓝、文档橙、代码绿、图表粉，普通文件和文件夹保持灰色。颜色定义在 globals.css 的 .k-* 里。
 * tile = 放进同色浅底的圆角小方块里（查看器标题前用）；不加 tile 只给图标上色（列表里用）。
 */
export function KindIcon({ kind, size = 16, tile, className = "" }: { kind: Kind; size?: number; tile?: boolean; className?: string }) {
  const G = GLYPH[kind] ?? IFile;
  return (
    <span className={`kind-ico k-${kind} ${tile ? "kind-tile" : ""} ${className}`}>
      <G width={size} height={size} />
    </span>
  );
}

const EXT_BADGES: Record<string, { text?: string; icon?: "image" | "chart" | "doc" | "table"; tone: string }> = {
  ts: { text: "TS", tone: "ts" },
  mts: { text: "TS", tone: "ts" },
  cts: { text: "TS", tone: "ts" },
  tsx: { text: "TS", tone: "ts" },
  js: { text: "JS", tone: "js" },
  mjs: { text: "JS", tone: "js" },
  cjs: { text: "JS", tone: "js" },
  jsx: { text: "JS", tone: "js" },
  md: { text: "M↓", tone: "md" },
  markdown: { text: "M↓", tone: "md" },
  css: { text: "{}", tone: "css" },
  scss: { text: "{}", tone: "css" },
  less: { text: "{}", tone: "css" },
  json: { text: "{}", tone: "json" },
  jsonc: { text: "{}", tone: "json" },
  html: { text: "<>", tone: "html" },
  htm: { text: "<>", tone: "html" },
  xml: { text: "<>", tone: "html" },
  py: { text: "PY", tone: "py" },
  sh: { text: "$_", tone: "sh" },
  bash: { text: "$_", tone: "sh" },
  zsh: { text: "$_", tone: "sh" },
  sql: { text: "SQL", tone: "sql" },
  yaml: { text: "YML", tone: "cfg" },
  yml: { text: "YML", tone: "cfg" },
  toml: { text: "TOM", tone: "cfg" },
  go: { text: "GO", tone: "sql" },
  rs: { text: "RS", tone: "html" },
  java: { text: "JV", tone: "html" },
  c: { text: "C", tone: "ts" },
  cpp: { text: "C+", tone: "ts" },
  svg: { icon: "chart", tone: "img" },
  png: { icon: "image", tone: "img" },
  jpg: { icon: "image", tone: "img" },
  jpeg: { icon: "image", tone: "img" },
  gif: { icon: "image", tone: "img" },
  webp: { icon: "image", tone: "img" },
  avif: { icon: "image", tone: "img" },
  docx: { icon: "doc", tone: "doc" },
  pdf: { icon: "doc", tone: "doc" },
  txt: { icon: "doc", tone: "doc" },
  csv: { icon: "doc", tone: "doc" },
  pptx: { icon: "doc", tone: "doc" },
  xlsx: { icon: "table", tone: "sh" },
};

const BADGE_ICONS = {
  image: IImage,
  chart: IChart,
  doc: IDoc,
  table: ITable,
};

/** 紧凑文件扩展名彩色微徽标（如 TS / JS / M↓ / {} / <> 或彩色文档/图片图标），用于变更手风琴、面包屑与页签头。 */
export function FileExtBadge({ path, className = "" }: { path: string; className?: string }) {
  const ext = extOf(path);
  const badge = EXT_BADGES[ext];
  if (!badge) {
    return (
      <span className={`file-ext-badge is-file ${className}`} aria-hidden>
        <IFile width={13} height={13} />
      </span>
    );
  }
  if (badge.icon) {
    const Icon = BADGE_ICONS[badge.icon];
    return (
      <span className={`file-ext-badge tone-${badge.tone} ${className}`} aria-hidden>
        <Icon width={13} height={13} />
      </span>
    );
  }
  return (
    <span className={`file-ext-badge tone-${badge.tone} ${className}`} aria-hidden>
      {badge.text}
    </span>
  );
}
