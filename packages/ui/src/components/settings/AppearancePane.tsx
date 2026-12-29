"use client";

import { useEffect, useState, type CSSProperties } from "react";
import { THEME_PRESETS, type Settings, type ThemePalette } from "../../../../protocol/src/lib/settings";
import { computeThemeVariables, contrastTextFor, normalizeHexColor, resolveIsDark } from "../../lib/theme-palette";
import { cx } from "../../utils/cx";
import { IChevron, IRetry } from "../shared/Icons";
import {
  SettingsChoice,
  SettingsRow as Row,
  SettingsSection as Section,
  SettingsSeg as Seg,
  SettingsSwitch,
  type SettingsMenuPortal,
} from "./SettingsPrimitives";
import "./AppearancePane.css";

export type AppearanceNavStyle = "glass" | "quiet" | "tinted";

const CODE_FONT_OPTIONS: [Settings["codeFont"], string][] = [
  ["jetbrains", "JetBrains Mono（默认）"],
  ["fira", "Fira Code"],
  ["plex", "IBM Plex Mono"],
  ["source", "Source Code Pro"],
  ["geist", "Geist Mono"],
  ["roboto", "Roboto Mono"],
  ["cascadia", "Cascadia Mono（Windows 11 自带）"],
  ["consolas", "Consolas（Windows 自带）"],
];

function MonitorIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="2" y="2.5" width="12" height="8.5" rx="1.6" />
      <path d="M5.5 13.5h5M8 11v2.5" />
    </svg>
  );
}
function SunIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="8" cy="8" r="2.8" />
      <path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1" />
    </svg>
  );
}
function MoonIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M13.2 9.9A5.5 5.5 0 0 1 6.1 2.8a5.6 5.6 0 1 0 7.1 7.1Z" />
    </svg>
  );
}

/**
 * 样式设置页（Appearance）：
 * - Chat：原通用中的发送方式、自动打开产出。
 * - Appearance：主题切换、侧栏图标风格、对比度、对话宽度、字体大小（含自定义 px）、左栏字号、代码字体。
 * - Dark Theme / Light Theme：完全独立的两张配色卡，随时分别定制 Background / Foreground / Accent 与 Preset。
 */
export function AppearancePane(props: {
  settings: Settings;
  modKey: string;
  navStyle: AppearanceNavStyle;
  portalContainer: SettingsMenuPortal;
  onChangeNavStyle(next: AppearanceNavStyle): void;
  update(patch: Partial<Settings>, debounceMs?: number): void;
}) {
  const { settings: s, modKey, navStyle, portalContainer, update } = props;
  const activeIsDark = resolveIsDark(s.theme);
  const modes: ("dark" | "light")[] = activeIsDark ? ["dark", "light"] : ["light", "dark"];

  const clampCustomFont = (value: number) => Math.min(22, Math.max(11, Math.round(value * 2) / 2));

  const updateModePalette = (mode: "dark" | "light", patch: Partial<ThemePalette>, debounceMs = 0) => {
    update(
      {
        themeColors: {
          ...s.themeColors,
          [mode]: { ...s.themeColors[mode], ...patch },
        },
      },
      debounceMs,
    );
  };

  return (
    <>
      <Section title="Chat">
        <Row label="发送方式" hint={s.sendKey === "enter" ? "Enter 发送，Shift+Enter 换行" : `${modKey}Enter 发送，Enter 换行`}>
          <Seg
            ariaLabel="发送方式"
            value={s.sendKey}
            options={[
              ["enter", "Enter"],
              ["mod-enter", `${modKey}Enter`],
            ]}
            onChange={(v) => update({ sendKey: v as Settings["sendKey"] })}
          />
        </Row>
        <Row label="自动打开产出" hint="生成网页、文档、代码后自动在右侧打开">
          <SettingsSwitch ariaLabel="自动打开产出" checked={s.autoOpen} onChange={(v) => update({ autoOpen: v })} />
        </Row>
      </Section>

      <Section title="Appearance">
        <Row label="外观主题" hint="选择界面默认浅色、深色或跟随系统偏好">
          <div className="ap-theme-seg" role="radiogroup" aria-label="外观主题">
            {([
              ["system", "跟随系统", <MonitorIcon key="m" />],
              ["light", "浅色", <SunIcon key="s" />],
              ["dark", "深色", <MoonIcon key="n" />],
            ] as const).map(([val, label, icon]) => (
              <button
                key={val}
                type="button"
                role="radio"
                aria-checked={s.theme === val}
                aria-label={label}
                title={label}
                className={cx("ap-theme-btn", s.theme === val && "on")}
                onClick={() => update({ theme: val })}
              >
                {icon}
              </button>
            ))}
          </div>
        </Row>

        <Row
          label="侧栏图标风格"
          hint={
            navStyle === "glass"
              ? "微透琉璃：半透明语义色琉璃块 + 悬停柔光"
              : navStyle === "tinted"
                ? "微彩线稿：无框低饱和双色线稿，选中提亮"
                : "静默唤醒：平时保持极净中性线稿，悬停或选中唤醒语义色"
          }
        >
          <Seg
            ariaLabel="侧栏图标风格"
            value={navStyle}
            options={[
              ["glass", "微透琉璃"],
              ["quiet", "静默唤醒"],
              ["tinted", "微彩线稿"],
            ]}
            onChange={(v) => props.onChangeNavStyle(v as AppearanceNavStyle)}
          />
        </Row>

        <Row label="对比度" hint="增强边框轮廓、辅助文本与投影分层">
          <Seg
            ariaLabel="对比度"
            value={s.contrast}
            options={[
              ["default", "默认"],
              ["strong", "高对比度"],
            ]}
            onChange={(v) => update({ contrast: v as Settings["contrast"] })}
          />
        </Row>

        <Row label="对话宽度" hint="调整对话内容占工作区的比例（窄 40% · 标准 70% · 宽 90%，输入框固定 40%）">
          <Seg
            ariaLabel="对话宽度"
            value={s.chatWidth}
            options={[
              ["narrow", "窄"],
              ["normal", "标准"],
              ["wide", "宽"],
            ]}
            onChange={(v) => update({ chatWidth: v as Settings["chatWidth"] })}
          />
        </Row>

        <Row
          label="字体大小"
          hint="对话内容和输入框的字号（自定义默认 14px，支持 11–22px）"
          footer={
            <div className="set-preview">
              <div
                className="set-preview-thread"
                data-width={s.chatWidth}
                data-fs={s.fontSize}
                style={s.fontSize === "custom" ? { fontSize: `${s.customFontSize}px` } : undefined}
              >
                <div className="bubble">帮我把这段读取文件改成异步的</div>
                <p className="set-preview-reply">好的，已将读取逻辑改为 <code className="mono">await fs.readFile</code>，并保留错误处理路径。</p>
              </div>
            </div>
          }
        >
          <div className="ap-fs-controls">
            <Seg
              ariaLabel="字体大小"
              value={s.fontSize}
              options={[
                ["small", "小"],
                ["normal", "标准"],
                ["large", "大"],
                ["custom", "自定义"],
              ]}
              onChange={(v) => update({ fontSize: v as Settings["fontSize"] })}
            />
            {s.fontSize === "custom" && (
              <div className="ap-fs-custom" aria-label="自定义字号">
                <button
                  type="button"
                  className="ap-fs-step"
                  aria-label="减小字号"
                  onClick={() => update({ customFontSize: clampCustomFont(s.customFontSize - 0.5) })}
                >
                  −
                </button>
                <input
                  type="number"
                  min={11}
                  max={22}
                  step={0.5}
                  value={s.customFontSize}
                  aria-label="自定义字号像素值"
                  onChange={(e) => {
                    const n = Number(e.target.value);
                    if (Number.isFinite(n)) update({ customFontSize: clampCustomFont(n) }, 120);
                  }}
                />
                <span className="ap-fs-unit">px</span>
                <button
                  type="button"
                  className="ap-fs-step"
                  aria-label="增大字号"
                  onClick={() => update({ customFontSize: clampCustomFont(s.customFontSize + 0.5) })}
                >
                  +
                </button>
              </div>
            )}
          </div>
        </Row>

        <Row label="左栏字号" hint="左边栏里的文字：新建、搜索、项目、分组、对话名等（logo 不变）">
          <Seg
            ariaLabel="左栏字号"
            value={s.sideFontSize}
            options={[
              ["small", "小"],
              ["normal", "标准"],
              ["large", "大"],
              ["xlarge", "特大"],
            ]}
            onChange={(v) => update({ sideFontSize: v as Settings["sideFontSize"] })}
          />
        </Row>

        <Row
          label="代码字体"
          hint="应用于代码块、思维链和行内代码"
          footer={
            <pre className="set-code-preview">
              <span className="tok-kw">def</span> <span className="tok-fn">fib</span>(n: <span className="tok-ty">int</span>) -&gt; <span className="tok-ty">int</span>:  <span className="tok-cm"># 0O 1lI {"{}"}[] != =&gt;</span>
              {"\n    "}
              <span className="tok-kw">return</span> n <span className="tok-kw">if</span> n &lt; <span className="tok-num">2</span> <span className="tok-kw">else</span> fib(n - <span className="tok-num">1</span>) + fib(n - <span className="tok-num">2</span>)
            </pre>
          }
        >
          <SettingsChoice
            name="代码字体"
            value={s.codeFont}
            text={CODE_FONT_OPTIONS.find(([v]) => v === s.codeFont)?.[1] ?? CODE_FONT_OPTIONS[0][1]}
            portalContainer={portalContainer}
            groups={[{ options: CODE_FONT_OPTIONS.map(([value, label]) => ({ value, label })) }]}
            renderOption={(option) => <span className="set-code-option" data-code-font={option.value}>{option.label}</span>}
            onChange={(codeFont) => update({ codeFont: codeFont as Settings["codeFont"] })}
          />
        </Row>
      </Section>

      {/* Light 与 Dark 两套配色彻底分离存储与配置，当前生效的一张置于上方并标注「当前生效」 */}
      {modes.map((mode) => (
        <ThemeColorSection
          key={mode}
          mode={mode}
          active={mode === (activeIsDark ? "dark" : "light")}
          palette={s.themeColors[mode]}
          codeFont={s.codeFont}
          fontSize={s.fontSize}
          customFontSize={s.customFontSize}
          portalContainer={portalContainer}
          onUpdate={(patch, debounceMs) => updateModePalette(mode, patch, debounceMs)}
        />
      ))}
    </>
  );
}

function ThemeColorSection({
  mode,
  active,
  palette,
  codeFont,
  fontSize,
  customFontSize,
  portalContainer,
  onUpdate,
}: {
  mode: "dark" | "light";
  active: boolean;
  palette: ThemePalette;
  codeFont: Settings["codeFont"];
  fontSize: Settings["fontSize"];
  customFontSize: number;
  portalContainer: SettingsMenuPortal;
  onUpdate(patch: Partial<ThemePalette>, debounceMs?: number): void;
}) {
  const [previewOpen, setPreviewOpen] = useState(false);
  const presets = THEME_PRESETS[mode];
  const defaults = presets[0];
  const label = mode === "dark" ? "Dark Theme" : "Light Theme";

  const resolvedBg = palette.background || defaults.background;
  const resolvedFg = palette.foreground || defaults.foreground;
  const resolvedAccent = palette.accent || defaults.accent;
  const isCustom = palette.preset === "custom" || Boolean(palette.background || palette.foreground || palette.accent);

  const presetOptions = [
    ...presets.map((p) => ({ value: p.id, label: p.label })),
    ...(palette.preset === "custom" ? [{ value: "custom", label: "自定义" }] : []),
  ];
  const currentPresetLabel = presetOptions.find((o) => o.value === palette.preset)?.label ?? defaults.label;

  const pickPreset = (presetId: string) => {
    const found = presets.find((p) => p.id === presetId);
    if (!found) return;
    if (found.id === defaults.id) {
      onUpdate({ preset: found.id, background: "", foreground: "", accent: "" });
    } else {
      onUpdate({
        preset: found.id,
        background: found.background,
        foreground: found.foreground,
        accent: found.accent,
      });
    }
  };

  const resetPalette = () => {
    onUpdate({ preset: defaults.id, background: "", foreground: "", accent: "" });
  };

  const previewVars = computeThemeVariables(
    { preset: palette.preset, background: resolvedBg, foreground: resolvedFg, accent: resolvedAccent },
    mode === "dark",
  );
  const previewStyle: CSSProperties = {
    ...(previewVars as CSSProperties),
    background: resolvedBg,
    color: resolvedFg,
    borderColor: mode === "dark" ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.12)",
    fontSize: fontSize === "custom" ? `${customFontSize}px` : fontSize === "small" ? "13px" : fontSize === "large" ? "15.5px" : "14px",
  };

  return (
    <Section
      title={
        <span className="ap-theme-title">
          <span>{label}</span>
          {active && <span className="ap-active-badge">当前生效</span>}
        </span>
      }
    >
      <Row label="Preset">
        <div className="ap-preset-ctl">
          <button
            type="button"
            className="icon-btn ap-reset-btn"
            title={`恢复 ${label} 默认配色`}
            aria-label={`恢复 ${label} 默认配色`}
            disabled={!isCustom}
            onClick={resetPalette}
          >
            <IRetry width={13} height={13} />
          </button>
          <SettingsChoice
            name={`${label} 预设`}
            value={palette.preset}
            text={currentPresetLabel}
            portalContainer={portalContainer}
            groups={[{ options: presetOptions }]}
            onChange={pickPreset}
          />
        </div>
      </Row>

      <Row label="Background">
        <ColorPill
          ariaLabel={`${label} Background`}
          value={resolvedBg}
          onChange={(hex, debounceMs) => onUpdate({ preset: "custom", background: hex }, debounceMs)}
        />
      </Row>

      <Row label="Foreground">
        <ColorPill
          ariaLabel={`${label} Foreground`}
          value={resolvedFg}
          onChange={(hex, debounceMs) => onUpdate({ preset: "custom", foreground: hex }, debounceMs)}
        />
      </Row>

      <Row label="Accent">
        <ColorPill
          ariaLabel={`${label} Accent`}
          value={resolvedAccent}
          onChange={(hex, debounceMs) => onUpdate({ preset: "custom", accent: hex }, debounceMs)}
        />
      </Row>

      <div className="ap-preview-row">
        <button
          type="button"
          className={cx("ap-preview-toggle", previewOpen && "open")}
          aria-expanded={previewOpen}
          onClick={() => setPreviewOpen((v) => !v)}
        >
          <span>Code Preview</span>
          <IChevron width={13} height={13} aria-hidden />
        </button>

        {previewOpen && (
          <div className="ap-code-preview-card" style={previewStyle}>
            <div className="ap-pv-head">
              <span>{label} 预览</span>
              <span
                className="ap-pv-accent-btn"
                style={{ background: resolvedAccent, color: contrastTextFor(resolvedAccent) }}
              >
                Accent
              </span>
            </div>
            <div
              className="ap-pv-bubble"
              style={{
                background: mode === "dark" ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.04)",
                borderColor: mode === "dark" ? "rgba(255,255,255,0.1)" : "rgba(0,0,0,0.09)",
              }}
            >
              帮我优化这段深浅色主题变量派生逻辑
            </div>
            <pre
              className="ap-pv-pre"
              data-code-font={codeFont}
              style={{
                background: mode === "dark" ? "rgba(0,0,0,0.28)" : "rgba(0,0,0,0.04)",
                color: resolvedFg,
              }}
            >
              <span style={{ color: resolvedAccent }}>export function</span>{" "}
              applyTheme(mode: <span style={{ opacity: 0.75 }}>&quot;{mode}&quot;</span>) {"{\n"}
              {"  "}setToken(<span style={{ color: resolvedAccent }}>&quot;--accent&quot;</span>, &quot;{resolvedAccent}&quot;);{"\n"}
              {"}"}
            </pre>
          </div>
        )}
      </div>
    </Section>
  );
}

/** 圆角颜色胶囊：左侧色块触发系统取色器，右侧支持直接输入 Hex 色值。 */
function ColorPill({
  ariaLabel,
  value,
  onChange,
}: {
  ariaLabel: string;
  value: string;
  onChange(hex: string, debounceMs?: number): void;
}) {
  const [text, setText] = useState(value.replace(/^#/, ""));

  useEffect(() => {
    setText(value.replace(/^#/, ""));
  }, [value]);

  const commit = (raw: string, debounceMs = 0) => {
    const norm = normalizeHexColor(raw);
    if (norm) {
      setText(norm.slice(1));
      onChange(norm, debounceMs);
    } else {
      setText(value.replace(/^#/, ""));
    }
  };

  return (
    <div className="ap-color-pill">
      <label className="ap-color-swatch" style={{ backgroundColor: value }} title={`选择 ${ariaLabel} 颜色`}>
        <input
          type="color"
          aria-label={`${ariaLabel} 取色器`}
          value={normalizeHexColor(value) ?? "#000000"}
          onChange={(e) => {
            const norm = normalizeHexColor(e.target.value);
            if (norm) {
              setText(norm.slice(1));
              onChange(norm, 120);
            }
          }}
        />
      </label>
      <span className="ap-color-hash" aria-hidden>#</span>
      <input
        type="text"
        className="ap-color-hex mono"
        aria-label={`${ariaLabel} 十六进制色值`}
        maxLength={7}
        spellCheck={false}
        value={text}
        onChange={(e) => {
          const next = e.target.value.replace(/^#/, "").toUpperCase();
          setText(next);
          if (/^[0-9A-F]{6}$/.test(next)) {
            onChange(`#${next}`, 150);
          }
        }}
        onBlur={() => commit(text)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commit(text);
            (e.currentTarget as HTMLInputElement).blur();
          }
        }}
      />
    </div>
  );
}
