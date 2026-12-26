import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { ReasoningEffort } from "../../../../protocol/src/agent-events";
import type { SettingsTab } from "../sidebar/UserMenu";
import { IChevron } from "../shared/Icons";
import { Switch } from "../shadcn/switch";
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "../shadcn/dropdown-menu";

export const SETTINGS_EFFORT_LABEL: Record<ReasoningEffort, string> = {
  default: "默认", low: "低", medium: "中", high: "高", xhigh: "极高", max: "最高",
};

/** 设置页的分隔线只落在相邻设置行之间，说明和预览可以随行放在页脚。 */
export function SettingsSection({ title, hint, action, children, bare, className }: {
  title: ReactNode; hint?: string; action?: ReactNode; children: ReactNode; bare?: boolean; className?: string;
}) {
  return <section className="set-sec">
    <div className="set-sec-head">
      <div><h3>{title}</h3>{hint && <div className="set-hint">{hint}</div>}</div>
      {action}
    </div>
    <div className={`${bare ? "set-section-content" : "set-card"}${className ? ` ${className}` : ""}`}>{children}</div>
  </section>;
}

export function SettingsRow({ label, hint, htmlFor, children, footer, stacked, leading }: {
  label: ReactNode; hint?: string; htmlFor?: string; children?: ReactNode; footer?: ReactNode; stacked?: boolean; leading?: ReactNode;
}) {
  return <div className="set-row" data-stacked={stacked || undefined}>
    <div className="set-row-description">
      {leading && <span className="set-row-leading">{leading}</span>}
      <div>
        {htmlFor ? <label className="set-label" htmlFor={htmlFor}>{label}</label> : <div className="set-label">{label}</div>}
        {hint && <div className="set-hint">{hint}</div>}
      </div>
    </div>
    {children != null && <div className="set-ctl">{children}</div>}
    {footer != null && <div className="set-row-footer">{footer}</div>}
  </div>;
}

export function SettingsSwitch({ checked, disabled, onChange, ariaLabel }: {
  checked: boolean; disabled?: boolean; onChange(checked: boolean): void; ariaLabel: string;
}) {
  return <Switch className="switch" checked={checked} disabled={disabled} onCheckedChange={onChange} aria-label={ariaLabel} />;
}

export type SettingsMenuPortal = React.ComponentProps<typeof DropdownMenuContent>["portalContainer"];
type ChoiceOption = { value: string; label: string; detail?: string };

/** 菜单仍挂在弹窗内，避免被正文的滚动区裁切，也能继承设置页的表面颜色。 */
export function SettingsChoice({ name, value, text, groups, onChange, portalContainer, renderOption }: {
  name: string; value: string; text: string; groups: { label?: string; options: ChoiceOption[] }[];
  onChange(value: string): void; portalContainer: SettingsMenuPortal;
  renderOption?(option: ChoiceOption): ReactNode;
}) {
  return <DropdownMenu modal={false}>
    <DropdownMenuTrigger className="set-input settings-choice-trigger" aria-label={`${name} · ${text}`} title={text}>
      <span className="ellipsis">{text}</span><IChevron width={14} height={14} aria-hidden />
    </DropdownMenuTrigger>
    <DropdownMenuContent className="settings-choice-menu" align="end" sideOffset={6} aria-label={name} portalContainer={portalContainer}>
      <DropdownMenuRadioGroup value={value} onValueChange={(next) => { if (next !== value) onChange(next); }}>
        {groups.map(({ label, options }) => <DropdownMenuGroup key={label ?? options[0]?.value ?? name} className="prompt-menu-group">
          {label && <DropdownMenuLabel className="prompt-menu-label">{label}</DropdownMenuLabel>}
          {options.map((option) => <DropdownMenuRadioItem key={option.value} value={option.value} className="prompt-menu-item" closeOnClick>
            <span className="settings-choice-item-text">
              {renderOption?.(option) ?? <span>{option.label}</span>}
              {option.detail && <small>{option.detail}</small>}
            </span>
          </DropdownMenuRadioItem>)}
        </DropdownMenuGroup>)}
      </DropdownMenuRadioGroup>
    </DropdownMenuContent>
  </DropdownMenu>;
}

/** 异步删除失败时保留确认入口和错误，用户可以取消或重试。 */
export function InlineConfirm({ label, question, onConfirm, disabled }: {
  label: string; question: string; onConfirm(): void | Promise<void>; disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const moveFocus = useRef(false);
  useEffect(() => {
    if (!moveFocus.current) return;
    moveFocus.current = false;
    (open ? cancel : trigger).current?.focus();
  }, [open]);
  const toggle = (next: boolean) => {
    moveFocus.current = true;
    setOpen(next);
  };
  const confirm = async () => {
    setBusy(true);
    setError("");
    try { await onConfirm(); toggle(false); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  return open ? <div className="set-confirm">
    <span>{question}</span>
    <button ref={cancel} type="button" className="btn ghost" disabled={busy} onClick={() => { toggle(false); setError(""); }}>取消</button>
    <button type="button" className="btn danger-solid" disabled={busy || disabled} onClick={() => void confirm()}>确认</button>
    {error && <div className="set-notice error" role="alert">{error}</div>}
  </div> : <button ref={trigger} type="button" className="btn danger" disabled={disabled} onClick={() => toggle(true)}>{label}</button>;
}

/** 分段控制器：底层滑块按当前选中按钮的实际宽度平滑滑动，不依赖固定像素假设。 */
export function SettingsSeg({ value, options, onChange, ariaLabel, className }: {
  value: string;
  options: readonly (readonly [string, string])[];
  onChange(v: string): void;
  ariaLabel?: string;
  className?: string;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const readyRef = useRef(false);
  const [slider, setSlider] = useState<{ x: number; w: number; instant: boolean } | null>(null);
  const syncRef = useRef<(instant: boolean) => void>(() => {});
  syncRef.current = (instant: boolean) => {
    const root = rootRef.current;
    const active = root?.querySelector<HTMLButtonElement>("button[data-active='true']");
    if (!root || !active) return;
    setSlider({ x: active.offsetLeft, w: active.offsetWidth, instant });
  };

  useLayoutEffect(() => {
    syncRef.current(!readyRef.current);
    readyRef.current = true;
  }, [value, options.length]);

  // 尺寸观察器只在挂载时绑定一次，并跳过初始回调，避免覆盖选项切换时的滑动动画。
  useEffect(() => {
    const root = rootRef.current;
    if (!root || typeof ResizeObserver === "undefined") return;
    let first = true;
    const ro = new ResizeObserver(() => {
      if (first) {
        first = false;
        return;
      }
      syncRef.current(true);
    });
    ro.observe(root);
    return () => ro.disconnect();
  }, []);

  return (
    <div ref={rootRef} className={`seg text${className ? ` ${className}` : ""}`} role="group" aria-label={ariaLabel}>
      {slider && (
        <span
          className="seg-slider"
          aria-hidden
          style={{
            width: `${slider.w}px`,
            transform: `translateX(${slider.x}px)`,
            transition: slider.instant ? "none" : undefined,
          }}
        />
      )}
      {options.map(([v, label]) => {
        const active = value === v;
        return (
          <button
            key={v}
            type="button"
            data-active={active || undefined}
            aria-pressed={active}
            className={active ? "on" : ""}
            onClick={() => { if (!active) onChange(v); }}
          >
            {label}
          </button>
        );
      })}
    </div>
  );
}

/** 数字步进器：－ 数字 ＋，比原生 number 输入框更好点且自动夹紧范围。 */
export function SettingsStepper({ value, min, max, onChange }: {
  value: number; min: number; max: number; onChange(v: number): void;
}) {
  const set = (next: number) => onChange(Math.min(max, Math.max(min, next)));
  return (
    <div className="stepper">
      <button type="button" onClick={() => set(value - 1)} disabled={value <= min} aria-label="减少">
        −
      </button>
      <span>{value}</span>
      <button type="button" onClick={() => set(value + 1)} disabled={value >= max} aria-label="增加">
        +
      </button>
    </div>
  );
}

/**
 * 设置侧栏与页头专用的 10 枚双色微透线稿图标（24 网格，1.6 线宽 + 低不透明度语义填充）。
 * 独立放在 SettingsPrimitives 中，避免修改 Icons.tsx 影响到主侧栏、输入框或产出物页的既有图标。
 */
export function SettingsTabIcon({ tab }: { tab: SettingsTab }) {
  switch (tab) {
    case "profile":
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden>
          <circle cx="12" cy="8.5" r="3.75" fill="currentColor" fillOpacity={0.16} stroke="currentColor" strokeWidth={1.65} />
          <path d="M5 19.5c.8-3.3 3.4-5.2 7-5.2s6.2 1.9 7 5.2" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" />
        </svg>
      );
    case "general":
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden>
          <circle cx="12" cy="12" r="3.2" fill="currentColor" fillOpacity={0.16} stroke="currentColor" strokeWidth={1.65} />
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case "appearance":
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden>
          <path d="M12 3a9 9 0 1 0 0 18c1.1 0 2-.9 2-2 0-.5-.2-1-.5-1.3-.3-.4-.5-.8-.5-1.3 0-1.1.9-2 2-2h2.2A3.8 3.8 0 0 0 21 10.6C21 6.4 17 3 12 3Z" fill="currentColor" fillOpacity={0.14} stroke="currentColor" strokeWidth={1.6} strokeLinejoin="round" />
          <circle cx="8" cy="10.5" r="1.2" fill="currentColor" />
          <circle cx="11.5" cy="7.5" r="1.2" fill="currentColor" />
          <circle cx="15.5" cy="9" r="1.2" fill="currentColor" />
          <circle cx="8.5" cy="15" r="1.2" fill="currentColor" />
        </svg>
      );
    case "model":
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden>
          <rect x="6.5" y="6.5" width="11" height="11" rx="2.5" fill="currentColor" fillOpacity={0.16} stroke="currentColor" strokeWidth={1.65} />
          <path d="M9.5 2.5v3.5M14.5 2.5v3.5M9.5 18v3.5M14.5 18v3.5M18 9.5h3.5M18 14.5h3.5M2.5 9.5H6M2.5 14.5H6" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" />
        </svg>
      );
    case "memory":
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden>
          <path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z" fill="currentColor" fillOpacity={0.15} stroke="currentColor" strokeWidth={1.6} strokeLinejoin="round" />
          <path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z" fill="currentColor" fillOpacity={0.08} stroke="currentColor" strokeWidth={1.6} strokeLinejoin="round" />
        </svg>
      );
    case "skills":
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden>
          <path d="M12 3l2.2 5.8L20 11l-5.8 2.2L12 19l-2.2-5.8L4 11l5.8-2.2z" fill="currentColor" fillOpacity={0.18} stroke="currentColor" strokeWidth={1.65} strokeLinejoin="round" />
        </svg>
      );
    case "agent":
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden>
          <rect x="3" y="4.5" width="18" height="15" rx="3" fill="currentColor" fillOpacity={0.12} stroke="currentColor" strokeWidth={1.6} />
          <path d="M7.5 10l2.8 2.4-2.8 2.4M12.8 14.8h3.7" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case "usage":
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden>
          <rect x="4" y="12.5" width="3.5" height="7" rx="1.4" fill="currentColor" fillOpacity={0.22} stroke="currentColor" strokeWidth={1.5} />
          <rect x="10.25" y="5" width="3.5" height="14.5" rx="1.4" fill="currentColor" fillOpacity={0.16} stroke="currentColor" strokeWidth={1.5} />
          <rect x="16.5" y="9" width="3.5" height="10.5" rx="1.4" fill="currentColor" fillOpacity={0.2} stroke="currentColor" strokeWidth={1.5} />
        </svg>
      );
    case "storage":
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden>
          <ellipse cx="12" cy="6" rx="8" ry="2.8" fill="currentColor" fillOpacity={0.18} stroke="currentColor" strokeWidth={1.6} />
          <path d="M4 6v12c0 1.55 3.58 2.8 8 2.8s8-1.25 8-2.8V6" stroke="currentColor" strokeWidth={1.6} />
          <path d="M4 12c0 1.55 3.58 2.8 8 2.8s8-1.25 8-2.8" stroke="currentColor" strokeWidth={1.5} />
        </svg>
      );
    case "keys":
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden>
          <rect x="2.5" y="5.5" width="19" height="13" rx="3" fill="currentColor" fillOpacity={0.13} stroke="currentColor" strokeWidth={1.65} />
          <path d="M6.5 10h.01M10 10h.01M14 10h.01M17.5 10h.01M8 14.2h8" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" />
        </svg>
      );
    case "about":
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden>
          <circle cx="12" cy="12" r="8.5" fill="currentColor" fillOpacity={0.13} stroke="currentColor" strokeWidth={1.6} />
          <path d="M12 15.8v-4.2M12 8.3h.01" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" />
        </svg>
      );
  }
}
