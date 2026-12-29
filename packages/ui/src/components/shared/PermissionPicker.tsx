"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { CommandApprovalMode } from "../../../../protocol/src/lib/settings";
import { InputGroupButton } from "../shadcn/input-group";
import { ICheck, IChevron, IInfo, ILock, IShield, IShieldAlert } from "./Icons";
import { usePopStage } from "./ModelPicker";
import { cx } from "../../utils/cx";
import "../chat/ComposerBar.css";

export interface PermissionOptionMeta {
  id: CommandApprovalMode;
  label: string;
  shortLabel: string;
  desc: string;
}

export const PERMISSION_OPTIONS: readonly PermissionOptionMeta[] = [
  {
    id: "ask",
    label: "每次询问",
    shortLabel: "询问",
    desc: "在沙箱中运行；执行命令与敏感操作前先询问。",
  },
  {
    id: "readonly",
    label: "自动",
    shortLabel: "自动",
    desc: "自动放行只读命令；写入与敏感操作前先询问。",
  },
  {
    id: "auto",
    label: "Turbo",
    shortLabel: "Turbo",
    desc: "免确认自动执行沙箱内全部命令（仍受安全拦截保护）。",
  },
];

/** 解析当前生效权限与要提交的覆盖值（选中与继承值相同时返回 null，表示清空覆盖恢复继承）。 */
export function resolvePermissionState(
  override: CommandApprovalMode | null | undefined,
  inherited: CommandApprovalMode,
): { effective: CommandApprovalMode; isInherited: boolean } {
  const effective = override ?? inherited;
  return { effective, isInherited: effective === inherited };
}

export function permissionOverrideForPick(
  next: CommandApprovalMode,
  inherited: CommandApprovalMode,
): CommandApprovalMode | null {
  return next === inherited ? null : next;
}

function ModeIcon({ mode, size = 16 }: { mode: CommandApprovalMode; size?: number }) {
  if (mode === "ask") return <ILock width={size} height={size} aria-hidden />;
  if (mode === "auto") return <IShieldAlert width={size} height={size} aria-hidden />;
  return <IShield width={size} height={size} aria-hidden />;
}

/**
 * 对话/线程级命令权限选择器：
 * - 视觉对齐参考图：紧凑胶囊触发器 + Portal 卡片弹层（顶部范围标题 + 3 档选项 + 来源徽标 + 右侧勾选）；
 * - 复用 usePopStage 动画与全局 CSS 变量，z-index 60 高于 Spotlight 弹窗避免被裁切。
 */
export function PermissionPicker(props: {
  scope: "conversation" | "thread";
  value: CommandApprovalMode;
  inherited: CommandApprovalMode;
  inheritedLabel?: string;
  disabled?: boolean;
  onChange(next: CommandApprovalMode): void;
}) {
  const { scope, value, inherited, disabled, onChange } = props;
  const inheritedLabel = props.inheritedLabel ?? "来自设置";
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number; openUp: boolean } | null>(null);
  const stage = usePopStage(open, 140);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const popId = useId();

  const current = PERMISSION_OPTIONS.find((item) => item.id === value) ?? PERMISSION_OPTIONS[1];
  const scopeTitle = scope === "thread" ? "当前线程" : "当前对话";
  const scopeHint = scope === "thread"
    ? "仅影响此线程的命令确认策略；选择与继承项相同将恢复继承"
    : "仅影响此对话（及其未单独覆盖的线程）的命令确认策略；沙箱拦截与敏感操作审批始终生效";

  const syncPosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const popW = Math.min(340, window.innerWidth - 20);
    const popH = popRef.current?.offsetHeight ?? 232;
    const left = Math.max(10, Math.min(window.innerWidth - popW - 10, rect.left));
    const spaceAbove = rect.top - 12;
    const spaceBelow = window.innerHeight - rect.bottom - 12;
    const openUp = spaceAbove >= popH || spaceAbove >= spaceBelow;
    const top = openUp
      ? Math.max(10, rect.top - 8 - popH)
      : Math.min(window.innerHeight - popH - 10, rect.bottom + 8);
    setPos({ top, left, openUp });
  }, []);

  useLayoutEffect(() => {
    if (!stage.mounted) {
      setPos(null);
      return;
    }
    syncPosition();
    const raf = requestAnimationFrame(syncPosition);
    return () => cancelAnimationFrame(raf);
  }, [stage.mounted, syncPosition]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && (popRef.current?.contains(target) || triggerRef.current?.contains(target))) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", syncPosition);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", syncPosition);
    };
  }, [open, syncPosition]);

  return (
    <div className="perm-anchor">
      <InputGroupButton
        ref={triggerRef}
        className={cx("perm-trigger", open && "on", value === "auto" && "is-turbo")}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? popId : undefined}
        aria-label={`${scopeTitle}权限：${current.label}`}
        title={`${scopeTitle}权限：${current.label}（${current.desc}）`}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="perm-trigger-ico"><ModeIcon mode={value} size={13} /></span>
        <span className="perm-trigger-label">{current.shortLabel}</span>
        <IChevron width={11} height={11} className="perm-trigger-chev" aria-hidden />
      </InputGroupButton>

      {stage.mounted && typeof document !== "undefined" && createPortal(
        <div
          ref={popRef}
          id={popId}
          role="menu"
          aria-label={`${scopeTitle}权限管理`}
          className="perm-pop"
          data-state={stage.entered && pos ? "open" : "closed"}
          data-dir={pos?.openUp === false ? "down" : "up"}
          style={{
            top: pos?.top ?? -9999,
            left: pos?.left ?? -9999,
            visibility: pos ? "visible" : "hidden",
          }}
        >
          <div className="perm-head">
            <span>{scopeTitle}</span>
            <span className="perm-head-info" title={scopeHint} aria-label={scopeHint}>
              <IInfo width={13} height={13} aria-hidden />
            </span>
          </div>
          <div className="perm-list">
            {PERMISSION_OPTIONS.map((opt) => {
              const selected = value === opt.id;
              const isInherited = inherited === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  className={cx("perm-item", selected && "on", opt.id === "auto" && "is-turbo")}
                  onClick={() => {
                    setOpen(false);
                    if (opt.id !== value) onChange(opt.id);
                    triggerRef.current?.focus();
                  }}
                >
                  <span className="perm-item-ico"><ModeIcon mode={opt.id} size={16} /></span>
                  <span className="perm-item-body">
                    <span className="perm-item-title-row">
                      <span className="perm-item-title">{opt.label}</span>
                      {isInherited && (
                        <span className="perm-source-badge" title={`当前默认继承自${inheritedLabel === "来自设置" ? "全局运行设置" : "主对话权限"}`}>
                          {inheritedLabel}
                          <IInfo width={11} height={11} aria-hidden />
                        </span>
                      )}
                    </span>
                    <span className="perm-item-desc">{opt.desc}</span>
                  </span>
                  {selected && (
                    <span className="perm-item-check" aria-hidden>
                      <ICheck width={15} height={15} />
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
