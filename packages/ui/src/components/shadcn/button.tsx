"use client";

import type { ComponentProps } from "react";

/** 原生按钮原语，视觉样式由使用它的区域指定。 */
export function Button({ type = "button", ...props }: ComponentProps<"button">) {
  return <button type={type} data-slot="button" {...props} />;
}
