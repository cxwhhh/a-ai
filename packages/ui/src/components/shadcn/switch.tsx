"use client";

import type { ComponentProps } from "react";
import { cx } from "../../utils/cx";

/** 原生无样式开关原语，用 data-checked / data-disabled 供各区域 CSS 驱动轨道与滑块。 */
export function Switch({
  checked = false,
  disabled = false,
  onCheckedChange,
  onClick,
  className,
  ...props
}: Omit<ComponentProps<"button">, "onChange"> & {
  checked?: boolean;
  onCheckedChange?: (checked: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      data-slot="switch"
      data-checked={checked ? "" : undefined}
      data-disabled={disabled ? "" : undefined}
      disabled={disabled}
      className={cx("shadcn-switch", className)}
      onClick={(e) => {
        onClick?.(e);
        if (!e.defaultPrevented && !disabled) onCheckedChange?.(!checked);
      }}
      {...props}
    >
      <span data-slot="switch-thumb" />
    </button>
  );
}
