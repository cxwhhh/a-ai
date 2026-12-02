"use client";

import { cloneElement, createContext, isValidElement, useContext, useState, type ComponentProps, type ReactElement } from "react";
import { cx } from "../../utils/cx";

interface CollapsibleCtx {
  open: boolean;
  setOpen: (next: boolean) => void;
}

const Ctx = createContext<CollapsibleCtx | null>(null);

/** 原生折叠组，目录按钮和子列表共享展开状态（支持受控与非受控）。 */
export function Collapsible({
  open: controlled,
  defaultOpen = false,
  onOpenChange,
  children,
  className,
  ...props
}: ComponentProps<"div"> & {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const [uncontrolled, setUncontrolled] = useState(defaultOpen);
  const open = controlled !== undefined ? controlled : uncontrolled;
  const setOpen = (next: boolean) => {
    if (controlled === undefined) setUncontrolled(next);
    onOpenChange?.(next);
  };
  return (
    <Ctx.Provider value={{ open, setOpen }}>
      <div data-slot="collapsible" data-open={open ? "" : undefined} className={className} {...props}>
        {children}
      </div>
    </Ctx.Provider>
  );
}

export function CollapsibleTrigger({
  render,
  onClick,
  className,
  children,
  ...props
}: ComponentProps<"button"> & {
  render?: ReactElement<Record<string, unknown>>;
}) {
  const ctx = useContext(Ctx);
  const open = ctx?.open ?? false;
  const handleClick: React.MouseEventHandler<HTMLButtonElement> = (e) => {
    onClick?.(e);
    if (!e.defaultPrevented && !props.disabled) ctx?.setOpen(!open);
  };
  if (render && isValidElement(render)) {
    const rp = render.props as Record<string, unknown> & { onClick?: React.MouseEventHandler<HTMLButtonElement>; className?: string };
    return cloneElement(render, {
      ...props,
      "data-slot": "collapsible-trigger",
      "aria-expanded": open,
      className: cx(rp.className, className),
      onClick: (e: React.MouseEvent<HTMLButtonElement>) => {
        rp.onClick?.(e);
        handleClick(e);
      },
      children: children ?? (rp.children as React.ReactNode),
    });
  }
  return (
    <button
      type="button"
      data-slot="collapsible-trigger"
      aria-expanded={open}
      className={className}
      onClick={handleClick}
      {...props}
    >
      {children}
    </button>
  );
}

export function CollapsibleContent({
  children,
  ...props
}: ComponentProps<"div">) {
  const ctx = useContext(Ctx);
  if (!ctx?.open) return null;
  return (
    <div data-slot="collapsible-content" {...props}>
      {children}
    </div>
  );
}
