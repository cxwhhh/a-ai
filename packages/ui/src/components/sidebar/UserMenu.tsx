"use client";
import { useEffect, useRef, useState } from "react";
import { IChart, IGear, IInfo, IKeyboard, ILogout, IUpDown } from "../shared/Icons";
import { api } from "../../lib/client";
import { cx } from "../../utils/cx";
import { DesktopUpdateButton } from "../shared/DesktopUpdateButton";
import "./UserMenu.css";

export type SettingsTab = "profile" | "general" | "appearance" | "model" | "agent" | "memory" | "skills" | "usage" | "storage" | "keys" | "about";
export type AvatarTone = "blue" | "lime" | "pink" | "neutral";

const AVATAR_TONE_KEY = "a.avatarColor";
const AVATAR_TONE_EVENT = "a:avatar-tone";

function readAvatarTone(): AvatarTone {
  try {
    const v = localStorage.getItem(AVATAR_TONE_KEY);
    if (v === "blue" || v === "lime" || v === "pink" || v === "neutral") return v;
  } catch { /* 隐私模式或非浏览器环境回退默认色 */ }
  return "blue";
}

/** 更新头像主题色并通知侧栏、账号菜单与个人页同步，样式由 UserMenu.css 中的 .aai-avatar 承载。 */
export function setAvatarTone(tone: AvatarTone) {
  try { localStorage.setItem(AVATAR_TONE_KEY, tone); } catch { /* ignore */ }
  window.dispatchEvent(new CustomEvent<AvatarTone>(AVATAR_TONE_EVENT, { detail: tone }));
}

export function useAvatarTone(): AvatarTone {
  const [tone, setTone] = useState<AvatarTone>(readAvatarTone);
  useEffect(() => {
    const onTone = (e: Event) => {
      const next = (e as CustomEvent<AvatarTone>).detail;
      if (next === "blue" || next === "lime" || next === "pink" || next === "neutral") setTone(next);
    };
    window.addEventListener(AVATAR_TONE_EVENT, onTone);
    return () => window.removeEventListener(AVATAR_TONE_EVENT, onTone);
  }, []);
  return tone;
}

/**
 * 左下角：头像 + 名字。点击弹出菜单（仿 Claude），再从菜单进入设置的各个页面。
 * 点菜单外任意位置或按 Esc 关闭。
 */
export function UserMenu(props: { name: string; model: string; modKey: string; onOpenSettings(tab: SettingsTab): void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  const go = (tab: SettingsTab) => {
    setOpen(false);
    props.onOpenSettings(tab);
  };

  return (
    <div className="account" ref={ref}>
      {open && (
        <div className="user-pop" role="menu">
          <div className="user-pop-head">
            <Avatar name={props.name} size={32} />
            <div className="user-pop-id">
              <div className="ellipsis">{props.name}</div>
            </div>
          </div>
          <div className="user-pop-sep" />
          <button className="user-pop-item" role="menuitem" onClick={() => go("general")}>
            <IGear />
            <span>设置</span>
          </button>
          <button className="user-pop-item" role="menuitem" onClick={() => go("usage")}>
            <IChart />
            <span>用量</span>
          </button>
          <button className="user-pop-item" role="menuitem" onClick={() => go("keys")}>
            <IKeyboard />
            <span>快捷键</span>
          </button>
          <div className="user-pop-sep" />
          <button className="user-pop-item" role="menuitem" onClick={() => go("about")}>
            <IInfo />
            <span>关于 A.ai</span>
          </button>
          <button className="user-pop-item" role="menuitem" onClick={() => api.logout()}>
            <ILogout />
            <span>退出登录</span>
          </button>
        </div>
      )}

      <div className="account-row">
        <button className={`user-btn ${open ? "on" : ""}`} onClick={() => setOpen((v) => !v)} aria-haspopup="menu" aria-expanded={open}>
          <Avatar name={props.name} size={28} />
          <span className="user-id ellipsis">{props.name}</span>
          <IUpDown className="user-caret" width={14} height={14} />
        </button>
        <DesktopUpdateButton onAction={() => setOpen(false)} />
      </div>
    </div>
  );
}

/** 统一头像首字规则，空名称时显示问号。 */
function avatarInitial(name: string) {
  return Array.from(name.trim())[0]?.toUpperCase() ?? "?";
}

/** 账户弹窗、侧栏与设置页统一复用原生头像圆盘与所选主题色。 */
export function Avatar({ name, size, color }: { name: string; size: number; color?: AvatarTone }) {
  const tone = useAvatarTone();
  const activeTone = color ?? tone;
  return (
    <span
      className={cx("aai-avatar", `tone-${activeTone}`)}
      style={{ width: size, height: size, fontSize: Math.max(11, Math.round(size * 0.42)) }}
      aria-hidden
    >
      {avatarInitial(name)}
    </span>
  );
}
