import type { Settings, ThemePalette } from "../../../protocol/src/lib/settings";

const MANAGED_CSS_VARS = [
  "--surface",
  "--sidebar-bg",
  "--base",
  "--surface-2",
  "--soft",
  "--fg",
  "--fg-2",
  "--fg-3",
  "--accent",
  "--accent-fg",
  "--focus-ring",
  "--user-bg",
  "--user-fg",
  "--user-accent",
] as const;

/** 规范化十六进制颜色字符串（支持 #RGB / #RRGGBB / 无井号）；非法输入返回 null。 */
export function normalizeHexColor(raw: string): string | null {
  const trimmed = raw.trim().replace(/^#/, "");
  if (/^[0-9a-f]{3}$/i.test(trimmed)) {
    return `#${trimmed.split("").map((ch) => ch + ch).join("").toUpperCase()}`;
  }
  if (/^[0-9a-f]{6}$/i.test(trimmed)) {
    return `#${trimmed.toUpperCase()}`;
  }
  return null;
}

/** 计算给定十六进制底色上的高对比度前景色（基于 WCAG sRGB 相对亮度）。 */
export function contrastTextFor(hex: string): "#0b0b0d" | "#ffffff" {
  const norm = normalizeHexColor(hex);
  if (!norm) return "#ffffff";
  const channel = (offset: number) => {
    const v = parseInt(norm.slice(offset, offset + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const lum = 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
  return lum > 0.42 ? "#0b0b0d" : "#ffffff";
}

/**
 * 将用户自定义的 Background / Foreground / Accent 派生为完整的语义化 CSS 变量表。
 * 保持空值字段不输出，确保未定制时 100% 沿用内置主题 Token。
 */
export function computeThemeVariables(palette: ThemePalette, isDark: boolean): Record<string, string> {
  const out: Record<string, string> = {};
  const bg = normalizeHexColor(palette.background);
  const fg = normalizeHexColor(palette.foreground);
  const accent = normalizeHexColor(palette.accent);

  if (bg) {
    out["--user-bg"] = bg;
    out["--surface"] = bg;
    if (isDark) {
      out["--sidebar-bg"] = `color-mix(in srgb, ${bg} 76%, #000000)`;
      out["--base"] = `color-mix(in srgb, ${bg} 82%, #000000)`;
      out["--surface-2"] = `color-mix(in srgb, ${bg} 92%, #ffffff)`;
      out["--soft"] = `color-mix(in srgb, ${bg} 86%, #ffffff)`;
    } else {
      out["--sidebar-bg"] = `color-mix(in srgb, ${bg} 96%, #000000)`;
      out["--base"] = `color-mix(in srgb, ${bg} 95%, #000000)`;
      out["--surface-2"] = `color-mix(in srgb, ${bg} 98%, #000000)`;
      out["--soft"] = `color-mix(in srgb, ${bg} 93%, #000000)`;
    }
  }

  if (fg) {
    out["--user-fg"] = fg;
    out["--fg"] = fg;
    out["--fg-2"] = isDark
      ? `color-mix(in srgb, ${fg} 68%, transparent)`
      : `color-mix(in srgb, ${fg} 66%, transparent)`;
    out["--fg-3"] = isDark
      ? `color-mix(in srgb, ${fg} 44%, transparent)`
      : `color-mix(in srgb, ${fg} 42%, transparent)`;
  }

  if (accent) {
    out["--user-accent"] = accent;
    out["--accent"] = accent;
    out["--accent-fg"] = contrastTextFor(accent);
    out["--focus-ring"] = accent;
  }

  return out;
}

/** 解析当前设置的实际深浅色极性。 */
export function resolveIsDark(theme: Settings["theme"]): boolean {
  if (theme === "dark") return true;
  if (theme === "light") return false;
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches;
}

/** 将主题、对比度、排版与自定义色板同步写入 <html> 根节点。 */
export function applyAppearanceToDocument(settings: Settings): void {
  if (typeof document === "undefined") return;
  const el = document.documentElement;
  if (settings.theme === "system") el.removeAttribute("data-theme");
  else el.setAttribute("data-theme", settings.theme);

  el.setAttribute("data-width", settings.chatWidth);
  el.setAttribute("data-fs", settings.fontSize);
  el.setAttribute("data-side-fs", settings.sideFontSize);
  el.setAttribute("data-code-font", settings.codeFont);
  el.setAttribute("data-contrast", settings.contrast);

  if (settings.fontSize === "custom") {
    el.style.setProperty("--chat-fs", `${settings.customFontSize}px`);
  } else {
    el.style.removeProperty("--chat-fs");
  }

  const isDark = resolveIsDark(settings.theme);
  const palette = isDark ? settings.themeColors.dark : settings.themeColors.light;
  const vars = computeThemeVariables(palette, isDark);

  for (const key of MANAGED_CSS_VARS) {
    const val = vars[key];
    if (val) el.style.setProperty(key, val);
    else el.style.removeProperty(key);
  }
}
