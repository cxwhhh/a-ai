import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { ReasoningEffort } from "../../../protocol/src/agent-events";
import { IChevron } from "./Icons";
import { Switch } from "./shadcn/switch";
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "./shadcn/dropdown-menu";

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

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const sync = (instant: boolean) => {
      const active = root.querySelector<HTMLButtonElement>("button[data-active='true']");
      if (!active) return;
      setSlider({ x: active.offsetLeft, w: active.offsetWidth, instant });
    };
    sync(!readyRef.current);
    readyRef.current = true;
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => sync(true));
    ro.observe(root);
    return () => ro.disconnect();
  }, [value, options.length]);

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
