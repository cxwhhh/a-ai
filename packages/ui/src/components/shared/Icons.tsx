import type { SVGProps } from "react";
import { agentIconBody } from "../../../../protocol/src/lib/agentIcons";

/** 极简线性图标，16px，统一 1.5 线宽，颜色跟随 currentColor */
const base = (p: SVGProps<SVGSVGElement>) => ({
  width: 16,
  height: 16,
  viewBox: "0 0 16 16",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.5,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
  ...p,
});

/**
 * 图标库（docs/assets/icons/agent-icons，用户提供的 50 个）里的图标：24 网格，颜色跟随 currentColor。
 * 默认 16px；线宽 1.9（显示成约 1.27px），和下面 16 网格的 1.5 线宽看起来差不多粗。
 */
export const AgentIcon = ({ name, ...p }: SVGProps<SVGSVGElement> & { name: string }) => (
  <svg
    width={16}
    height={16}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={1.9}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden
    {...p}
    dangerouslySetInnerHTML={{ __html: agentIconBody(name) }}
  />
);
/** 把图标库里的某个图标做成和旧图标一样用法的组件（导出名不变，各处自动换成新图标） */
const lib = (name: string) => {
  const C = (p: SVGProps<SVGSVGElement>) => <AgentIcon name={name} {...p} />;
  C.displayName = name;
  return C;
};

/** A.ai 的 logo：圆角方块里一个 A，横杠换成一个点（A + “.”） */
export const ILogo = (p: SVGProps<SVGSVGElement>) => (
  <svg width={22} height={22} viewBox="0 0 24 24" aria-hidden {...p}>
    <rect width="24" height="24" rx="6.5" fill="currentColor" />
    <path d="M7 17.5 12 6.5l5 11" fill="none" stroke="var(--accent-fg)" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
    <circle cx="12" cy="14.2" r="1.5" fill="var(--accent-fg)" />
  </svg>
);
export const ILogout = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><path d="M6.5 13.5h-3v-11h3M10 5l3 3-3 3M13 8H6.5" /></svg>
);
export const IPencil = lib("edit");
export const IPlus = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><path d="M8 3v10M3 8h10" /></svg>
);
export const IPanelLeft = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><rect x="2" y="2.5" width="12" height="11" rx="2.2" /><path d="M6.5 2.5v11" /></svg>
);
export const IPanelRight = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><rect x="2" y="2.5" width="12" height="11" rx="2.2" /><path d="M9.5 2.5v11" /></svg>
);
export const IArrowUp = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><path d="M8 13V3M4 7l4-4 4 4" /></svg>
);
export const IStop = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><rect x="4.75" y="4.75" width="6.5" height="6.5" rx="1.25" /></svg>
);
export const IX = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><path d="M4 4l8 8M12 4l-8 8" /></svg>
);
export const ICopy = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><rect x="5" y="5" width="8" height="8" rx="1.5" /><path d="M3 10V4.5A1.5 1.5 0 0 1 4.5 3H10" /></svg>
);
export const ICheck = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><path d="M3.5 8.5l3 3 6-7" /></svg>
);
export const IDownload = lib("download");
export const IDoc = lib("document");
export const ISearch = lib("search");
export const IGlobe = lib("web");
export const ICode = lib("code");
export const ITable = lib("spreadsheet");
export const ILayers = lib("artifact");
export const IEye = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z" /><circle cx="8" cy="8" r="2" /></svg>
);
export const IEyeOff = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><path d="M2 2l12 12M6.6 6.7a2 2 0 0 0 2.7 2.7M4.4 4.8C2.7 6 1.5 8 1.5 8S4 12.5 8 12.5c1.3 0 2.5-.4 3.5-1M6.3 3.7c.5-.1 1.1-.2 1.7-.2 4 0 6.5 4.5 6.5 4.5s-.9 1.6-2.4 2.9" /></svg>
);
export const IMore = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><circle cx="3.5" cy="8" r="0.6" /><circle cx="8" cy="8" r="0.6" /><circle cx="12.5" cy="8" r="0.6" /></svg>
);
export const IMoreV = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><circle cx="8" cy="3.5" r="0.7" fill="currentColor" stroke="none" /><circle cx="8" cy="8" r="0.7" fill="currentColor" stroke="none" /><circle cx="8" cy="12.5" r="0.7" fill="currentColor" stroke="none" /></svg>
);
/** 极简文档轮廓图标：圆角矩形内三条横线（第三条略短），对齐用户参考图中的右侧产出物入口。 */
export const IDocOutline = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <rect x="2.5" y="2.5" width="11" height="11" rx="2.2" />
    <path d="M5.2 6h5.6M5.2 8.2h5.6M5.2 10.4h3.2" />
  </svg>
);
/** 四角展开/还原图标：用于图二浏览器式右侧顶栏的最大化切换按钮。 */
export const IMaximize = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5 9.2 6.8M2.5 13.5l4.3-4.3" />
  </svg>
);
export const IRestore = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M10 2.5v3.5h3.5M6 13.5V10H2.5M10 6l3.5-3.5M6 10l-3.5 3.5" />
  </svg>
);
/** 文档变更（Review）图标：圆角文档轮廓内带 + / - 标记。 */
export const IDiffDoc = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <rect x="2.5" y="2" width="11" height="12" rx="2" />
    <path d="M8 5v3M6.5 6.5h3M6.5 10.5h3" />
  </svg>
);
/** 插件拼图轮廓图标（Overview → Plugins）。 */
export const IPuzzle = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M6.5 3.5a1.5 1.5 0 1 1 3 0v.5h2a1 1 0 0 1 1 1v2h.5a1.5 1.5 0 1 1 0 3h-.5v2a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-2H3a1.5 1.5 0 1 1 0-3h.5v-2a1 1 0 0 1 1-1h2v-.5Z" />
  </svg>
);
/** 圆圈勾（已完成）状态图标。 */
export const ICircleCheck = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <circle cx="8" cy="8" r="6" />
    <path d="M5.4 8.1l1.8 1.8 3.6-3.7" />
  </svg>
);
/** 圆圈叉（已失败/已终止/已退出）状态图标。 */
export const ICircleX = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <circle cx="8" cy="8" r="6" />
    <path d="M5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4" />
  </svg>
);
export const IChevron = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><path d="M6 4l4 4-4 4" /></svg>
);

/* ---------- 思维链 / 工具链用的图标 ---------- */

export const IThink = lib("thinking");
export const IClock = lib("history");
export const ICalc = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><rect x="3.5" y="2" width="9" height="12" rx="1.5" /><path d="M5.5 4.5h5M5.5 8h.01M8 8h.01M10.5 8h.01M5.5 10.5h.01M8 10.5h.01M10.5 10.5h.01" /></svg>
);
export const IFolder = lib("folder");
export const IFolderPlus = lib("project");
export const IFile = lib("file");
export const IArchive = lib("archive");
/** 两行列表：用于对话标题栏的「任务与文件」按钮。 */
export const IFiles = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <circle cx="3.75" cy="4.5" r="2" />
    <circle cx="3.75" cy="11.5" r="2" />
    <path d="M9 4.5h5.25M9 11.5h5.25" />
  </svg>
);
export const IThreads = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><path d="M4 5.5v5a2 2 0 0 0 2 2h4M4 7.5h6" /><circle cx="4" cy="3.5" r="1.5" /><circle cx="12" cy="7.5" r="1.5" /><circle cx="12" cy="12.5" r="1.5" /></svg>
);
/** 多智能体协作网络图标（对称三节点，节点内填充随 --ico-fill-opacity 在开启态柔和点亮）。 */
export const IMultiAgent = (p: SVGProps<SVGSVGElement>) => (
  <svg
    width={16}
    height={16}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={1.7}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden
    {...p}
  >
    <path d="M10.8 7.8 7.2 14.7M13.2 7.8l3.6 6.9M8.6 17h6.8" />
    <circle cx="12" cy="5.5" r="2.6" fill="currentColor" fillOpacity="var(--ico-fill-opacity, 0)" />
    <circle cx="6" cy="17" r="2.6" fill="currentColor" fillOpacity="var(--ico-fill-opacity, 0)" />
    <circle cx="18" cy="17" r="2.6" fill="currentColor" fillOpacity="var(--ico-fill-opacity, 0)" />
  </svg>
);
export const ICards = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><rect x="2.5" y="2.5" width="4" height="4" rx=".7" /><rect x="9.5" y="2.5" width="4" height="4" rx=".7" /><rect x="2.5" y="9.5" width="4" height="4" rx=".7" /><rect x="9.5" y="9.5" width="4" height="4" rx=".7" /></svg>
);
export const IListRows = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><path d="M5.5 4h8m-8 4h8m-8 4h8M2.5 4h.01m-.01 4h.01m-.01 4h.01" /></svg>
);
/** 文件列表大纲图标（左三条横线 + 右三个圆点，对应 Changes 页切换 Changed files / All files 侧栏按钮）。 */
export const IListOutline = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><path d="M2.5 4h7.5m-7.5 4h7.5m-7.5 4h7.5M13 4h.01M13 8h.01M13 12h.01" /></svg>
);
export const IClip = lib("attachment");
export const IImage = lib("image");
/** 重新生成：一个带箭头的圆环 */
export const IRetry = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><path d="M13 8a5 5 0 1 1-1.6-3.7" /><path d="M13 2.8v2.6h-2.6" /></svg>
);
export const IFileEdit = lib("edit");
export const ITerminal = lib("terminal");
export const IWrench = lib("tool");

/** 权限模式图标：锁（每次询问）/ 盾牌（自动）/ 感叹号盾牌（Turbo）/ 圆圈提示（i）。 */
export const ILock = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <rect x="3.5" y="7" width="9" height="6.5" rx="1.6" />
    <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />
  </svg>
);
export const IShield = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M8 2.2 13 4.2v3.7c0 3-2.1 5.1-5 6.1-2.9-1-5-3.1-5-6.1V4.2L8 2.2Z" />
  </svg>
);
export const IShieldAlert = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M8 2.2 13 4.2v3.7c0 3-2.1 5.1-5 6.1-2.9-1-5-3.1-5-6.1V4.2L8 2.2Z" />
    <path d="M8 5.6v3.2M8 11h.01" />
  </svg>
);

/* ---------- 用户菜单 / 设置用的图标 ---------- */
export const IGear = lib("settings");
export const IUser = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base({ strokeWidth: 1.3, ...p })}><circle cx="8" cy="5.5" r="2.5" /><path d="M3.2 13.4c.7-2.4 2.4-3.7 4.8-3.7s4.1 1.3 4.8 3.7" /></svg>
);
export const IChart = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base({ strokeWidth: 1.3, ...p })}><path d="M2.5 13.5h11M4.5 11V8M8 11V4.5M11.5 11V6.5" /></svg>
);
export const IKeyboard = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base({ strokeWidth: 1.3, ...p })}><rect x="2" y="4" width="12" height="8" rx="1.5" /><path d="M4 6.5h.01M6.5 6.5h.01M9 6.5h.01M11.5 6.5h.01M5 9.5h6" /></svg>
);
export const IInfo = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base({ strokeWidth: 1.3, ...p })}><circle cx="8" cy="8" r="5.8" /><path d="M8 7.3v3.7M8 5h.01" /></svg>
);
export const IChip = lib("agent");
export const IModel = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><path d="M8 2.5 9.7 6.3 13.5 8 9.7 9.7 8 13.5 6.3 9.7 2.5 8 6.3 6.3Z" /></svg>
);
export const IUpDown = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><path d="M5 6l3-3 3 3M5 10l3 3 3-3" /></svg>
);

export const ISpark = lib("skill");

/* ---------- 图标库里新增用到的 ---------- */
export const IChatNew = lib("chat-new");
export const IMemory = lib("memory");

/* ---------- 左栏顶部 新建 / 搜索 / 新建项目 / 产出物：用户要求保留原来的线条图标（2026-10-29） ---------- */
export const ISearchLine = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><circle cx="7" cy="7" r="4.25" /><path d="m10.2 10.2 3.3 3.3" /></svg>
);
export const IFolderPlusLine = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><path d="M2 4.5A1 1 0 0 1 3 3.5h3l1.3 1.5H13a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z" /><path d="M8 7.2v3.6M6.2 9h3.6" /></svg>
);
export const ILayersLine = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}><path d="M8 2.5l5.5 3L8 8.5l-5.5-3z" /><path d="M2.5 8.5L8 11.5l5.5-3" /></svg>
);
