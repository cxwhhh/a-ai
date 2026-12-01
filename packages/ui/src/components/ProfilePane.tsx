"use client";
import { useState } from "react";
import { api } from "../lib/client";
import { DEFAULT_SETTINGS } from "../../../protocol/src/lib/settings";
import { Avatar } from "./UserMenu";
import { InlineConfirm, SettingsRow as Row, SettingsSection as Section } from "./SettingsPrimitives";

/**
 * 设置 → 个人：独立承载个人资料与本地账号操作。
 * 名称沿用原有 Settings.name 与 500ms 防抖保存，不新增未持久化的虚假字段；
 * 长期记忆中的“关于你”仍由记忆页统一维护，这里提供直达入口避免两处写入冲突。
 */
export function ProfilePane(props: {
  name: string;
  user?: string;
  onUpdateName(name: string, debounce?: number): void;
  onOpenMemory(): void;
}) {
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const displayName = (nameDraft ?? props.name).trim() || DEFAULT_SETTINGS.name;

  return (
    <>
      <div className="set-card profile-hero">
        <div className="profile-hero-main">
          <Avatar name={displayName} size={52} />
          <div className="profile-hero-copy">
            <div className="profile-hero-title">
              <strong>{displayName}</strong>
              <span className="set-soft-pill" style={{ ["--pill-c" as string]: "#0d9488" }}>本地优先</span>
            </div>
            <div className="set-hint">欢迎语预览：“你好，{displayName}”</div>
          </div>
        </div>
        {props.user && (
          <code className="profile-hero-account mono" title="当前登录账号">{props.user}</code>
        )}
      </div>

      <Section title="个人资料">
        <Row label="显示名称" hint="显示在左下角账号栏和新建对话欢迎语里" htmlFor="set-profile-name">
          <input
            id="set-profile-name"
            className="set-input set-field"
            value={nameDraft ?? (props.name || DEFAULT_SETTINGS.name)}
            maxLength={32}
            onFocus={() => setNameDraft(props.name)}
            onBlur={() => {
              const draft = nameDraft;
              setNameDraft(null);
              if (draft !== null && !draft.trim()) props.onUpdateName(DEFAULT_SETTINGS.name, 0);
            }}
            onChange={(e) => {
              const value = e.target.value;
              setNameDraft(value);
              if (value.trim()) props.onUpdateName(value, 500);
            }}
          />
        </Row>
      </Section>

      <Section title="账号与数据">
        <Row label="当前账号" hint="会话、设置与长期记忆保存在当前账号的本地 SQLite 数据库中">
          <code className="profile-code-chip mono">{props.user || "本地账号"}</code>
        </Row>
        <Row label="个人画像与长期记忆" hint="在「记忆」中查看或编辑 A.ai 对你的角色背景、习惯与偏好总结">
          <button type="button" className="btn" onClick={props.onOpenMemory}>前往记忆设置</button>
        </Row>
        <Row label="退出登录" hint="仅清除当前浏览器登录状态，不会删除本地会话和工作区文件">
          <InlineConfirm
            label="退出登录"
            question="确认退出当前账号？"
            onConfirm={async () => { await api.logout(); }}
          />
        </Row>
      </Section>
    </>
  );
}
