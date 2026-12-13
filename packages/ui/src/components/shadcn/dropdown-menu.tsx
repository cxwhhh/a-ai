"use client";

import {
  cloneElement,
  createContext,
  isValidElement,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type CSSProperties,
  type HTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { cx } from "../../utils/cx";
import { ICheck } from "../shared/Icons";

interface MenuCtxValue {
  open: boolean;
  setOpen(next: boolean): void;
  triggerRef: RefObject<HTMLElement | null>;
  popupRef: RefObject<HTMLDivElement | null>;
  menuId: string;
}

const MenuCtx = createContext<MenuCtxValue | null>(null);
const RadioCtx = createContext<{ value: string; onValueChange?(v: string): void } | null>(null);

/** 原生 React 弹出菜单原语，不依赖 Base UI，保持通用弹窗与设置选择菜单的行为兼容。 */
export function DropdownMenu({
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  modal: _modal,
  children,
}: {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?(open: boolean): void;
  modal?: boolean;
  children: ReactNode;
}) {
  const [ownOpen, setOwnOpen] = useState(defaultOpen);
  const triggerRef = useRef<HTMLElement | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const menuId = useId();
  const open = controlledOpen ?? ownOpen;

  const setOpen = useCallback(
    (next: boolean) => {
      if (controlledOpen === undefined) setOwnOpen(next);
      onOpenChange?.(next);
    },
    [controlledOpen, onOpenChange],
  );

  return (
    <MenuCtx.Provider value={{ open, setOpen, triggerRef, popupRef, menuId }}>
      {children}
    </MenuCtx.Provider>
  );
}

export function DropdownMenuTrigger({
  render,
  children,
  onClick,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  render?: ReactElement<Record<string, unknown>>;
}) {
  const ctx = useContext(MenuCtx);
  const handleClick = (event: ReactMouseEvent<HTMLButtonElement>) => {
    onClick?.(event);
    if (!event.defaultPrevented && ctx) ctx.setOpen(!ctx.open);
  };

  const triggerProps: Record<string, unknown> = {
    ...props,
    ref: ctx?.triggerRef,
    "aria-haspopup": "menu",
    "aria-expanded": ctx?.open ?? false,
    "aria-controls": ctx?.open ? ctx.menuId : undefined,
    "data-popup-open": ctx?.open ? "" : undefined,
    onClick: handleClick,
  };

  if (render && isValidElement(render)) {
    const existingClick = render.props.onClick as ((e: ReactMouseEvent<HTMLButtonElement>) => void) | undefined;
    return cloneElement(render, {
      ...triggerProps,
      onClick: (event: ReactMouseEvent<HTMLButtonElement>) => {
        existingClick?.(event);
        handleClick(event);
      },
      children: children ?? (render.props.children as ReactNode),
    });
  }

  return (
    <button type="button" {...(triggerProps as ButtonHTMLAttributes<HTMLButtonElement>)}>
      {children}
    </button>
  );
}

type PortalContainer = Element | DocumentFragment | RefObject<HTMLElement | null> | null;

/** 如果弹层挂载在带有 backdrop-filter / transform 等属性的容器内，fixed 定位相对该包含块而非视口。 */
function getFixedContainingBlockRect(container: Element | DocumentFragment): { top: number; left: number; width: number; height: number } {
  let el: HTMLElement | null = container instanceof HTMLElement ? container : null;
  while (el && el !== document.body && el !== document.documentElement) {
    const cs = getComputedStyle(el);
    const backdrop = cs.getPropertyValue("backdrop-filter") || cs.getPropertyValue("-webkit-backdrop-filter");
    const contain = cs.contain || "";
    const willChange = cs.willChange || "";
    if (
      (backdrop && backdrop !== "none")
      || cs.transform !== "none"
      || cs.filter !== "none"
      || cs.perspective !== "none"
      || /(?:^|\s)(layout|paint|strict|content)(?:\s|$)/.test(contain)
      || /(?:^|,\s*)(transform|filter|backdrop-filter)(?:\s|,|$)/.test(willChange)
    ) {
      const r = el.getBoundingClientRect();
      return { top: r.top, left: r.left, width: r.width, height: r.height };
    }
    el = el.parentElement;
  }
  return { top: 0, left: 0, width: window.innerWidth, height: window.innerHeight };
}

export function DropdownMenuContent({
  align = "start",
  side = "bottom",
  sideOffset = 4,
  portalContainer,
  className,
  style,
  children,
  ...props
}: HTMLAttributes<HTMLDivElement> & {
  align?: "start" | "center" | "end";
  side?: "top" | "bottom";
  sideOffset?: number;
  portalContainer?: PortalContainer;
}) {
  const ctx = useContext(MenuCtx);
  const [pos, setPos] = useState<{ top: number; left: number; anchorWidth: number; availHeight: number } | null>(null);
  const resolvedContainer = typeof document === "undefined"
    ? null
    : portalContainer && "current" in portalContainer
      ? portalContainer.current ?? document.body
      : portalContainer ?? document.body;

  const syncPosition = useCallback(() => {
    const trigger = ctx?.triggerRef.current;
    if (!trigger || !resolvedContainer) return;
    const rect = trigger.getBoundingClientRect();
    const cb = getFixedContainingBlockRect(resolvedContainer);
    const popup = ctx?.popupRef.current;
    const popupW = popup?.offsetWidth ?? Math.max(rect.width, 180);
    const popupH = popup?.offsetHeight ?? 260;

    const relTop = rect.top - cb.top;
    const relBottom = rect.bottom - cb.top;
    const relLeft = rect.left - cb.left;
    const relRight = rect.right - cb.left;

    let left = align === "end" ? relRight - popupW : align === "center" ? relLeft + (rect.width - popupW) / 2 : relLeft;
    left = Math.max(8, Math.min(Math.max(8, cb.width - popupW - 8), left));

    const spaceBelow = Math.max(100, cb.height - relBottom - sideOffset - 8);
    const spaceAbove = Math.max(100, relTop - sideOffset - 8);
    const openUp = side === "top" || (spaceBelow < Math.min(popupH, 220) && spaceAbove > spaceBelow);
    const availHeight = openUp ? spaceAbove : spaceBelow;
    const top = openUp ? Math.max(8, relTop - sideOffset - Math.min(popupH, availHeight)) : relBottom + sideOffset;

    setPos({ top, left, anchorWidth: rect.width, availHeight });
  }, [align, ctx, resolvedContainer, side, sideOffset]);

  useLayoutEffect(() => {
    if (!ctx?.open) {
      setPos(null);
      return;
    }
    syncPosition();
    const raf = requestAnimationFrame(syncPosition);
    return () => cancelAnimationFrame(raf);
  }, [ctx?.open, syncPosition]);

  useEffect(() => {
    if (!ctx?.open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && (ctx.popupRef.current?.contains(target) || ctx.triggerRef.current?.contains(target))) return;
      ctx.setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        ctx.setOpen(false);
        ctx.triggerRef.current?.focus();
      }
    };
    const onScroll = (event: Event) => {
      const target = event.target as Node | null;
      if (target && ctx.popupRef.current?.contains(target)) return;
      syncPosition();
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", syncPosition);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", syncPosition);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [ctx, syncPosition]);

  useEffect(() => {
    if (!ctx?.open) return;
    const popup = ctx.popupRef.current;
    if (!popup) return;
    const selected = popup.querySelector<HTMLElement>("[aria-checked='true']:not([data-disabled]), [role^='menuitem']:not([data-disabled])");
    selected?.focus({ preventScroll: true });
  }, [ctx?.open, ctx?.popupRef]);

  if (!ctx?.open || !resolvedContainer) return null;

  const container = resolvedContainer;

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    props.onKeyDown?.(event);
    const popup = ctx.popupRef.current;
    if (!popup) return;
    const items = [...popup.querySelectorAll<HTMLElement>("[role='menuitemradio']:not([data-disabled]), [role='menuitem']:not([data-disabled])")];
    if (!items.length) return;
    const idx = items.indexOf(document.activeElement as HTMLElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      items[(idx + 1) % items.length]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      items[(idx - 1 + items.length) % items.length]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      items[items.length - 1]?.focus();
    }
  };

  return createPortal(
    <div
      className="prompt-menu-positioner"
      style={{
        position: "fixed",
        top: pos?.top ?? -9999,
        left: pos?.left ?? -9999,
        visibility: pos ? "visible" : "hidden",
      }}
    >
      <div
        ref={ctx.popupRef}
        id={ctx.menuId}
        role="menu"
        data-open=""
        data-slot="dropdown-menu-content"
        className={cx("prompt-menu", className)}
        style={{
          ...style,
          ["--anchor-width" as string]: `${pos?.anchorWidth ?? 180}px`,
          ["--available-height" as string]: `${pos?.availHeight ?? 400}px`,
        } as CSSProperties}
        onKeyDown={handleKeyDown}
        {...props}
      >
        {children}
      </div>
    </div>,
    container,
  );
}

export function DropdownMenuGroup({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div role="group" className={className} {...props} />;
}

export function DropdownMenuLabel({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div role="presentation" className={className} {...props} />;
}

export function DropdownMenuSeparator({ className }: { className?: string }) {
  return <hr className={className} />;
}

export function DropdownMenuRadioGroup({
  value,
  onValueChange,
  className,
  children,
}: {
  value: string;
  onValueChange?(value: string): void;
  className?: string;
  children: ReactNode;
}) {
  return (
    <RadioCtx.Provider value={{ value, onValueChange }}>
      <div role="radiogroup" className={className}>
        {children}
      </div>
    </RadioCtx.Provider>
  );
}

export function DropdownMenuRadioItem({
  value,
  disabled,
  closeOnClick = true,
  className,
  children,
  onClick,
  ...props
}: HTMLAttributes<HTMLButtonElement> & {
  value: string;
  disabled?: boolean;
  closeOnClick?: boolean;
}) {
  const menu = useContext(MenuCtx);
  const radio = useContext(RadioCtx);
  const checked = radio?.value === value;
  const select = () => {
    if (disabled) return;
    radio?.onValueChange?.(value);
    if (closeOnClick) menu?.setOpen(false);
  };

  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={checked}
      disabled={disabled}
      data-slot="dropdown-menu-radio-item"
      data-checked={checked ? "" : undefined}
      data-disabled={disabled ? "" : undefined}
      className={className}
      onMouseEnter={(e) => { if (!disabled) e.currentTarget.setAttribute("data-highlighted", ""); }}
      onMouseLeave={(e) => { e.currentTarget.removeAttribute("data-highlighted"); }}
      onFocus={(e) => { if (!disabled) e.currentTarget.setAttribute("data-highlighted", ""); }}
      onBlur={(e) => { e.currentTarget.removeAttribute("data-highlighted"); }}
      onClick={(e) => {
        onClick?.(e);
        if (!e.defaultPrevented) select();
      }}
      {...props}
    >
      {children}
      {checked && (
        <span className="prompt-menu-check" aria-hidden>
          <ICheck width={15} height={15} />
        </span>
      )}
    </button>
  );
}

export function DropdownMenuItem({
  disabled,
  closeOnClick = true,
  className,
  children,
  onClick,
  ...props
}: HTMLAttributes<HTMLButtonElement> & {
  disabled?: boolean;
  closeOnClick?: boolean;
}) {
  const menu = useContext(MenuCtx);
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      data-disabled={disabled ? "" : undefined}
      className={className}
      onMouseEnter={(e) => { if (!disabled) e.currentTarget.setAttribute("data-highlighted", ""); }}
      onMouseLeave={(e) => { e.currentTarget.removeAttribute("data-highlighted"); }}
      onClick={(e) => {
        onClick?.(e);
        if (!e.defaultPrevented && closeOnClick && !disabled) menu?.setOpen(false);
      }}
      {...props}
    >
      {children}
    </button>
  );
}
