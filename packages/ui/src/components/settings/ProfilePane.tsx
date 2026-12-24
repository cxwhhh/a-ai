"use client";
import { useEffect, useState } from "react";
import { api } from "../../lib/client";
import { useDebouncedSave } from "../../lib/debounced-save";
import { DEFAULT_SETTINGS } from "../../../../protocol/src/lib/settings";
import type { UserMemory } from "../../../../protocol/src/lib/shared";
import { Avatar, setAvatarTone, useAvatarTone, type AvatarTone } from "../sidebar/UserMenu";
import { InlineConfirm, SettingsRow as Row, SettingsSection as Section } from "./SettingsPrimitives";
import "./ProfilePane.css";

const AVATAR_SWATCHES: { tone: AvatarTone; label: string; dot: string; glow: string }[] = [
  { tone: "blue", label: "澄空蓝", dot: "#60a5fa", glow: "#3b82f6" },
  { tone: "lime", label: "青柠绿", dot: "#84cc16", glow: "#65a30d" },
  { tone: "pink", label: "绯樱粉", dot: "#f472b6", glow: "#ec4899" },
  { tone: "neutral", label: "静谧灰", dot: "#a8a29e", glow: "#78716c" },
];

function greetingPrefix() {
  const h = new Date().getHours();
  return h < 6 ? "夜深了" : h < 12 ? "早上好" : h < 18 ? "下午好" : "晚上好";
}

/**
 * 设置 → 个人：独立承载个人资料、头像配色、个人简介（与长期记忆中的“关于你”同源）及本地账号操作。
 * 名称沿用原有 Settings.name（500ms 防抖保存），简介直接读写 /api/memory，保证全部表单均为真实持久化能力。
 */
export function ProfilePane(props: {
  name: string;
  user?: string;
  onUpdateName(name: string, debounce?: number): void;
  onOpenMemory(): void;
}) {
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const [memory, setMemory] = useState<UserMemory | null>(null);
  const [memErr, setMemErr] = useState("");
  const tone = useAvatarTone();

  useEffect(() => {
    api.memory().then(setMemory).catch((e) => setMemErr(String(e)));
  }, []);

  const memorySave = useDebouncedSave<{ next: UserMemory }, UserMemory>(
    ({ next }) => api.saveMemory(next!),
    (saved) => { setMemory(saved); setMemErr(""); },
    (cause) => setMemErr(cause instanceof Error ? cause.message : String(cause)),
  );

  const displayName = (nameDraft ?? props.name).trim() || DEFAULT_SETTINGS.name;
  const welcomeName = displayName !== DEFAULT_SETTINGS.name ? displayName : (props.user || displayName);
  const activeSwatch = AVATAR_SWATCHES.find((s) => s.tone === tone) ?? AVATAR_SWATCHES[0];

  return (
    <>
      <div
        className="set-card profile-hero"
        style={{ ["--profile-glow" as string]: activeSwatch.glow }}
      >
        <div className="profile-hero-main">
          <Avatar name={displayName} size={52} color={tone} />
          <div className="profile-hero-copy">
            <div className="profile-hero-title">
              <strong>{displayName}</strong>
              <span className="set-soft-pill" style={{ ["--pill-c" as string]: "#0d9488" }}>本地优先</span>
            </div>
            <div className="profile-hero-bio ellipsis">
              {memory?.profile?.trim() || `欢迎语预览：“${greetingPrefix()}，${welcomeName}”`}
            </div>
          </div>
        </div>
        <div className="profile-swatches" role="group" aria-label="头像配色">
          <span className="profile-swatch-label">头像配色</span>
          {AVATAR_SWATCHES.map((sw) => (
            <button
              key={sw.tone}
              type="button"
              className={`profile-swatch${tone === sw.tone ? " active" : ""}`}
              style={{ background: sw.dot, ["--sw-c" as string]: sw.dot }}
              title={sw.label}
              aria-label={sw.label}
              aria-pressed={tone === sw.tone}
              onClick={() => setAvatarTone(sw.tone)}
            />
          ))}
        </div>
      </div>

      <Section title="基本信息">
        <Row
          label="显示名称"
          hint={`新建对话欢迎语将显示为：“${greetingPrefix()}，${welcomeName}”`}
          htmlFor="set-profile-name"
        >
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
        <Row
          label="角色与个人简介"
          hint="同步保存在「记忆 → 关于你」中，开启长期记忆后会在对话中帮助 A.ai 理解你的背景"
          htmlFor="set-profile-bio"
          stacked
          footer={
            <>
              <textarea
                id="set-profile-bio"
                className="set-input area"
                rows={3}
                disabled={!memory && !memErr}
                value={memory?.profile ?? ""}
                placeholder={memory ? "例如：全栈工程师，偏好先确认方案再改代码" : "读取个人简介中…"}
                onChange={(e) => {
                  if (!memory) return;
                  const next = { ...memory, profile: e.target.value };
                  setMemory(next);
                  memorySave.schedule({ next }, 600);
                }}
              />
              {memErr && <div className="set-notice error" role="alert" style={{ marginTop: 8 }}>个人简介保存失败：{memErr}</div>}
            </>
          }
        />
      </Section>

      <Section title="账号与数据">
        <Row label="当前账号" hint="会话、设置与长期记忆保存在当前账号的本地 SQLite 数据库中">
          <code className="profile-code-chip mono">{props.user || "本地账号"}</code>
        </Row>
        <Row
          label="长期记忆与习惯"
          hint={
            memory
              ? `已沉淀 ${memory.habits.length} 条习惯偏好、${memory.lessons.length} 条反思规则`
              : "在「记忆」中管理 A.ai 自动总结的长期偏好与反思"
          }
        >
          <button type="button" className="btn" onClick={props.onOpenMemory}>管理记忆</button>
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
