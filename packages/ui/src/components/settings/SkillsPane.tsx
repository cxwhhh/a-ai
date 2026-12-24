"use client";
import { useEffect, useId, useState } from "react";
import { api } from "../../lib/client";
import { useDebouncedSave } from "../../lib/debounced-save";
import type { Skill } from "../../../../protocol/src/lib/shared";
import { IChevron, IPlus } from "../shared/Icons";
import { InlineConfirm, SettingsRow, SettingsSection, SettingsSwitch } from "./SettingsPrimitives";
import "./SkillsPane.css";

/**
 * 设置 → 技能：A.ai 从你的使用中总结出来的“做某类任务的固定做法”（见 src/lib/agent/learn.ts）。
 *   上面两个开关：要不要自动学习、新技能要不要先给你确认
 *   下面按状态分三组：待确认（启用 / 不要）、已启用、已停用。点一行展开，可以改名字、说明和步骤，
 *   看它是怎么来的、改过几次，恢复上一版，停用或删除。
 * 改动即时保存（停止输入 600ms 后 PATCH /api/skills/[id]）。
 */
export function SkillsPane(props: { enabled: boolean; autoEnable: boolean; onEnabled(v: boolean): void; onAutoEnable(v: boolean): void }) {
  const [list, setList] = useState<Skill[] | null>(null);
  const [err, setErr] = useState("");
  const [createError, setCreateError] = useState("");
  const [creating, setCreating] = useState(false);
  const [open, setOpen] = useState<string | null>(null);

  useEffect(() => {
    api.skills().then(setList).catch((e) => setErr(String(e)));
  }, []);

  const replace = (s: Skill) => setList((l) => (l ? l.map((x) => (x.id === s.id ? s : x)) : l));
  const remove = async (s: Skill) => {
    await api.deleteSkill(s.id);
    setList((l) => l?.filter((x) => x.id !== s.id) ?? l);
  };
  const add = async () => {
    setCreating(true);
    setCreateError("");
    try {
      const names = new Set(list?.map((s) => s.name));
      let name = "新技能";
      for (let i = 2; names.has(name); i++) name = `新技能 ${i}`;
      const s = await api.createSkill({ name, description: "当用户…时", body: "## 适用场景\n\n## 步骤\n1. \n\n## 用户的固定要求\n\n## 注意事项\n\n## 怎么验证做对了\n" });
      setList((l) => [s, ...(l ?? [])]);
      setOpen(s.id);
    } catch (e) {
      setCreateError(e instanceof Error ? e.message : String(e));
    } finally { setCreating(false); }
  };

  const groups: [Skill["status"], string, string][] = [
    ["pending", "待确认", "A.ai 自动总结出来的，你点“启用”后才会用"],
    ["active", "已启用", "对话时提示词里只放名字和一句话，任务对得上时 A.ai 才读取全文"],
    ["disabled", "已停用", "不会被使用。成功率太低的技能会被自动停到这里"],
  ];

  return (
    <>
      <SettingsSection title="自动学习">
        <SettingsRow label="启用技能" hint="把反复做的事或成功完成的复杂任务总结为技能">
          <SettingsSwitch ariaLabel="启用技能" checked={props.enabled} onChange={props.onEnabled} />
        </SettingsRow>
        <SettingsRow label="新技能自动启用" hint={props.autoEnable ? "总结后直接启用" : "总结后进入待确认列表"}>
          <SettingsSwitch ariaLabel="新技能自动启用" checked={props.autoEnable} disabled={!props.enabled} onChange={props.onAutoEnable} />
        </SettingsRow>
      </SettingsSection>
      {!props.enabled && <div className="set-notice">技能系统已暂停，仍可查看和编辑已有技能</div>}

      {err ? (
        <div className="set-hint">读取失败：{err}</div>
      ) : !list ? (
        <div className="set-hint">读取中…</div>
      ) : (
        <>
          {groups.map(([status, title, hint]) => {
            const items = list.filter((s) => s.status === status);
            return (
              <SettingsSection key={status} title={<>{title}{items.length > 0 && <span className="set-count">{items.length}</span>}</>}
                hint={hint} action={status === "active" && <button type="button" className="btn" disabled={creating} onClick={() => void add()}>
                  <IPlus width={13} height={13} /> 新建
                </button>}>
                {status === "active" && createError && <div className="set-notice error" role="alert">{createError}</div>}
                {items.length ? items.map((s) => (
                  <SkillItem key={s.id} skill={s} open={open === s.id} onToggle={() => setOpen(open === s.id ? null : s.id)}
                    onChange={replace} onDelete={() => remove(s)} />
                )) : <div className="set-empty">{status === "active" ? "暂无已启用的技能" : status === "pending" ? "暂无待确认的技能" : "暂无已停用的技能"}</div>}
              </SettingsSection>
            );
          })}
        </>
      )}
    </>
  );
}

/** 一个技能：收起时一行（名字、说明、用过几次）；展开后可以编辑 */
function SkillItem(props: { skill: Skill; open: boolean; onToggle(): void; onChange(s: Skill): void; onDelete(): Promise<void> }) {
  const { skill: s } = props;
  const formId = useId();
  const [draft, setDraft] = useState({ name: s.name, description: s.description, body: s.body });
  const [error, setError] = useState("");
  const edits = useDebouncedSave<Partial<Pick<Skill, "name" | "description" | "body" | "status">> & { restore?: true }, Skill>(
    ({ restore, ...patch }) => api.updateSkill(s.id, restore ? { restore } : patch),
    (next) => { props.onChange(next); setError(""); },
    (error) => setError(error instanceof Error ? error.message : String(error)),
  );

  // 服务端的内容变了（恢复上一版、自动改进）：编辑框跟着更新
  useEffect(() => {
    if (!edits.busy()) setDraft({ name: s.name, description: s.description, body: s.body });
  }, [s.name, s.description, s.body]);

  const save = (patch: Partial<typeof draft>) => {
    setDraft((d) => ({ ...d, ...patch }));
    edits.schedule(patch, 600);
  };
  const act = async (patch: Parameters<typeof api.updateSkill>[1]) => {
    await edits.save(patch).catch(() => { /* 已由保存回调显示失败。 */ });
  };

  const meta = [
    s.uses ? `用过 ${s.uses} 次 · 顺利 ${Math.round((s.successes / s.uses) * 100)}%` : "还没用过",
    `v${s.version}`,
    s.source === "auto" ? "自动总结" : "手动新建",
  ].join(" · ");

  return (
    <div className={`sk-item ${props.open ? "open" : ""}`}>
      <div className="sk-head">
        <button className="sk-main" onClick={props.onToggle} aria-expanded={props.open}>
          <IChevron className="sk-chev" width={12} height={12} />
          <span className="sk-text">
            <span className="sk-name">{s.name}</span>
            <span className="sk-desc">{s.description}</span>
            <span className="sk-meta">{meta}</span>
          </span>
        </button>
        {s.status === "pending" && (
          <div className="sk-quick">
            <button className="btn primary" onClick={() => act({ status: "active" })}>
              启用
            </button>
            <InlineConfirm label="不要" question={`删除技能「${s.name}」？`} onConfirm={props.onDelete} />
          </div>
        )}
      </div>

      {props.open && (
        <div className="sk-edit">
          <div className="form-grid">
            <label htmlFor={`${formId}-name`}>名字</label>
            <input id={`${formId}-name`} className="set-input" value={draft.name} maxLength={40} onChange={(e) => save({ name: e.target.value })} />
            <label htmlFor={`${formId}-description`}>什么时候用</label>
            <input id={`${formId}-description`} className="set-input" value={draft.description} maxLength={200} onChange={(e) => save({ description: e.target.value })} />
            <div className="form-note">A.ai 靠这一句判断要不要用这个技能，写出能触发它的关键词</div>
            <label htmlFor={`${formId}-body`}>步骤</label>
            <textarea id={`${formId}-body`} className="set-input area" rows={8} value={draft.body} onChange={(e) => save({ body: e.target.value })} />
          </div>
          {error && <div className="set-notice error" role="alert">{error}</div>}
          {s.history.length > 0 && (
            <ul className="sk-hist">
              {s.history.map((h, i) => (
                <li key={i}>
                  <span>{new Date(h.at).toLocaleString()}</span>
                  {h.note}
                </li>
              ))}
            </ul>
          )}
          <div className="set-actions">
            {s.previous && (
              <button className="btn ghost" onClick={() => act({ restore: true })} title="自动改进改坏了？回到改之前的内容">
                恢复到 v{s.previous.version}
              </button>
            )}
            {s.status === "active" ? (
              <button className="btn" onClick={() => act({ status: "disabled" })}>
                停用
              </button>
            ) : (
              <button className="btn" onClick={() => act({ status: "active" })}>
                启用
              </button>
            )}
            {s.status !== "pending" && <InlineConfirm label="删除" question={`删除技能「${s.name}」？`} onConfirm={props.onDelete} />}
          </div>
        </div>
      )}
    </div>
  );
}
