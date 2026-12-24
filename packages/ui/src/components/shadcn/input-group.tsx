"use client";

import type { ComponentProps } from "react";
import { Button } from "./button";

// 对话框底部组合输入区原语，配合 ComposerBar 样式使用。
export function InputGroup(props: ComponentProps<"div">) {
  return <div data-slot="input-group" role="group" {...props} />;
}

/** 点击工具栏空白处可回到输入区，按钮和菜单里的操作仍交给各自控件。 */
export function InputGroupAddon({ align = "block-end", ...props }: ComponentProps<"div"> & { align?: "block-end" }) {
  return (
    <div
      data-slot="input-group-addon"
      data-align={align}
      role="group"
      onClick={(event) => {
        if ((event.target as HTMLElement).closest("button, [role='menu'], input")) return;
        event.currentTarget.parentElement?.querySelector("textarea")?.focus();
      }}
      {...props}
    />
  );
}

export function InputGroupButton({ type = "button", ...props }: ComponentProps<typeof Button>) {
  return <Button type={type} data-slot="input-group-button" {...props} />;
}

export function InputGroupTextarea(props: ComponentProps<"textarea">) {
  return <textarea data-slot="input-group-control" {...props} />;
}
