"use client";

/** 新建产出物卡片的四类 Claude 编辑风插画标识。 */
export type CreationIllustrationKind = "html" | "markdown" | "code" | "office";

/** 网页卡片插画：错层视窗画框 × 冰川蓝太阳波浪。 */
export function WebIllustration() {
  return (
    <svg className="art-illo" viewBox="0 0 80 64" fill="none" aria-hidden>
      {/* 错位半透后框（Riso 版画叠印感） */}
      <rect x="20" y="7" width="48" height="38" rx="9" fill="var(--fill-b)" />
      {/* 错位冰蓝圆日 */}
      <circle cx="51" cy="24" r="7.5" fill="var(--fill-a)" />
      {/* 前景手绘工程画框 */}
      <rect x="13" y="13" width="48" height="38" rx="8" stroke="var(--ink)" strokeWidth="1.65" />
      <path d="M13 22.5h48" stroke="var(--ink)" strokeWidth="1.4" />
      <circle cx="19.5" cy="18" r="1.15" fill="var(--ink)" />
      <circle cx="24" cy="18" r="1.15" fill="var(--ink)" />
      <circle cx="28.5" cy="18" r="1.15" fill="var(--ink)" />
      {/* 地平线波浪 + 星点 */}
      <path d="M19 41c5.5-5 11.5-5 17 0s11.5 5 18 0" stroke="var(--ink)" strokeWidth="1.6" strokeLinecap="round" />
      <path d="M21 34.5c4.5-3.5 9.5-3.5 14 0" stroke="var(--ink)" strokeWidth="1.35" strokeLinecap="round" opacity="0.65" />
      <circle cx="48" cy="27" r="4" stroke="var(--ink)" strokeWidth="1.45" />
      <path d="M68 48v4M66 50h4" stroke="var(--ink)" strokeWidth="1.4" strokeLinecap="round" opacity="0.7" />
    </svg>
  );
}

/** 文档卡片插画：双层叠印纸卷 × 斜落钢笔尖与墨迹弧线。 */
export function DocIllustration() {
  return (
    <svg className="art-illo" viewBox="0 0 80 64" fill="none" aria-hidden>
      {/* 后层微微旋转的暖琥珀叠印纸页 */}
      <rect x="26" y="10" width="32" height="40" rx="6" transform="rotate(8 42 30)" fill="var(--fill-a)" />
      <rect x="18" y="14" width="30" height="38" rx="6" transform="rotate(-5 33 33)" fill="var(--fill-b)" />
      {/* 前景雕版线条纸页 */}
      <path d="M21 15a5 5 0 0 1 5-5h15.5L51 19.5V47a5 5 0 0 1-5 5H26a5 5 0 0 1-5-5Z" stroke="var(--ink)" strokeWidth="1.65" strokeLinejoin="round" />
      <path d="M41.5 10v6.5a3 3 0 0 0 3 3H51" stroke="var(--ink)" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" />
      {/* 版式线条 */}
      <path d="M27.5 25.5h15M27.5 32h13M27.5 38.5h8" stroke="var(--ink)" strokeWidth="1.5" strokeLinecap="round" />
      {/* 斜落钢笔尖 + 飘逸墨迹弧线 */}
      <path d="m48 39 11.5-11.5a2.6 2.6 0 0 1 3.7 3.7L51.7 42.7 46 44.5Z" fill="var(--fill-a)" stroke="var(--ink)" strokeWidth="1.55" strokeLinejoin="round" />
      <path d="M39 45.5c2.2 1.8 4.8 1.6 7-.8" stroke="var(--ink)" strokeWidth="1.35" strokeLinecap="round" opacity="0.7" />
    </svg>
  );
}

/** 代码卡片插画：翡翠青叠印折带尖括号 + 语法节点。 */
export function CodeIllustration() {
  return (
    <svg className="art-illo" viewBox="0 0 80 64" fill="none" aria-hidden>
      {/* 错位半透几何轨道环与色块 */}
      <circle cx="40" cy="32" r="21" fill="var(--fill-b)" />
      <path d="M29 22 18.5 32.5 29 43" stroke="var(--fill-a)" strokeWidth="6" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M51 21 61.5 31.5 51 42" stroke="var(--fill-a)" strokeWidth="6" strokeLinecap="round" strokeLinejoin="round" />
      {/* 精雕线性尖括号与斜杠 */}
      <path d="M28 21 16.5 32 28 43" stroke="var(--ink)" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M52 21 63.5 32 52 43" stroke="var(--ink)" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M44 17.5 36 46.5" stroke="var(--ink)" strokeWidth="1.8" strokeLinecap="round" />
      {/* 漂浮语法星点与制图圆弧 */}
      <circle cx="62" cy="17" r="2.2" fill="var(--fill-a)" stroke="var(--ink)" strokeWidth="1.35" />
      <path d="M16 18.5c4-4.5 9.5-7 15.5-7.5" stroke="var(--ink)" strokeWidth="1.3" strokeLinecap="round" opacity="0.5" />
      <rect x="16" y="47" width="4" height="4" rx="1" transform="rotate(45 18 49)" stroke="var(--ink)" strokeWidth="1.35" opacity="0.7" />
    </svg>
  );
}

/** 办公卡片插画：包豪斯几何扇形 + 阶梯柱体 + 上升趋势弧线。 */
export function OfficeIllustration() {
  return (
    <svg className="art-illo" viewBox="0 0 80 64" fill="none" aria-hidden>
      {/* 错位半透圆盘与阶梯柱色块 */}
      <circle cx="28" cy="27" r="13" fill="var(--fill-a)" />
      <rect x="44" y="28" width="8.5" height="20" rx="3" fill="var(--fill-b)" />
      <rect x="55" y="19" width="8.5" height="29" rx="3" fill="var(--fill-a)" />
      {/* 前景极简画幅线稿 */}
      <path d="M16 49h49" stroke="var(--ink)" strokeWidth="1.5" strokeLinecap="round" opacity="0.55" />
      {/* 左上方切片饼图 */}
      <circle cx="27" cy="30" r="10.5" stroke="var(--ink)" strokeWidth="1.65" />
      <path d="M27 19.5V30h10.5" stroke="var(--ink)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      {/* 阶梯圆角柱体 */}
      <rect x="42.5" y="31" width="7" height="18" rx="2.5" stroke="var(--ink)" strokeWidth="1.6" />
      <rect x="53.5" y="21.5" width="7" height="27.5" rx="2.5" stroke="var(--ink)" strokeWidth="1.6" />
      {/* 灵动趋势弧线 + 星标节点 */}
      <path d="M22 17c9-5 21-4.5 34.5-2" stroke="var(--ink)" strokeWidth="1.4" strokeLinecap="round" strokeDasharray="2.5 3" opacity="0.7" />
      <circle cx="57" cy="14.5" r="2.3" fill="var(--fill-a)" stroke="var(--ink)" strokeWidth="1.4" />
    </svg>
  );
}

/** 按类型分发对应的编辑风封面插画。 */
export function CreationIllustration({ kind }: { kind: CreationIllustrationKind }) {
  if (kind === "html") return <WebIllustration />;
  if (kind === "markdown") return <DocIllustration />;
  if (kind === "code") return <CodeIllustration />;
  return <OfficeIllustration />;
}
