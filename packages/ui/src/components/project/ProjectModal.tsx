"use client";
import { useEffect, useRef, useState } from "react";
import type { Project, ProjectMemoryMode } from "../../../../protocol/src/lib/shared";
import { IconPicker } from "../sidebar/IconPicker";
import { IFile, IFolder, IMemory, IPencil, IX } from "../shared/Icons";
import { InlineConfirm, SettingsChoice } from "../settings/SettingsPrimitives";
import "./ProjectModal.css";

interface DesktopWorkspace {
  state(): Promise<{ local?: boolean; canCreateLocal?: boolean }>;
  createLocal(): Promise<{ ok?: boolean; error?: string }>;
}

declare global {
  interface Window { aaiWorkspace?: DesktopWorkspace }
}

const MEMORY_OPTIONS: { value: ProjectMemoryMode; label: string; detail: string }[] = [
  { value: "global", label: "全局记忆", detail: "与日常对话共用偏好与经验" },
  { value: "project", label: "项目独立", detail: "仅在本项目内读写记忆" },
  { value: "off", label: "不用记忆", detail: "不读取也不写入任何记忆" },
];

/**
 * 极简新建项目 / 项目设置弹窗（沿用 A.ai 原生表面色、细线边框与设置原语）：
 * - 顶部直接放置「图标选择 + 项目名称」一体化输入条，去掉冗余的“项目设置”标题与说明框；
 * - 中部单卡片收敛记忆模式、项目规则文件（行内切换编辑）与桌面端存储位置；
 * - 保存时静默保留既有 description / share 字段，确保后端契约向后兼容。
 */
export function ProjectModal(props: {
  project?: Project;
  onSave(p: Omit<Project, "id" | "createdAt">): Promise<void>;
  onDelete?(): Promise<void>;
  onClose(): void;
}) {
  const p = props.project;
  const dialogRef = useRef<HTMLFormElement>(null);
  const [name, setName] = useState(p?.name ?? "");
  const [icon, setIcon] = useState(p?.icon ?? "folder");
  const [rulesFile, setRulesFile] = useState(p?.rulesFile ?? "");
  const [editingRules, setEditingRules] = useState(false);
  const [memory, setMemory] = useState<ProjectMemoryMode>(p?.memory ?? "global");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [device, setDevice] = useState<{ local?: boolean; canCreateLocal?: boolean }>({});

  useEffect(() => {
    let current = true;
    void window.aaiWorkspace?.state().then((state) => { if (current) setDevice(state); }).catch(() => {});
    return () => { current = false; };
  }, []);

  useEffect(() => {
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (editingRules) { setEditingRules(false); return; }
      props.onClose();
    };
    document.addEventListener("keydown", esc);
    return () => document.removeEventListener("keydown", esc);
  }, [props, editingRules]);

  async function submit() {
    if (!name.trim() || busy) return;
    setBusy(true);
    setErr("");
    try {
      await props.onSave({
        name: name.trim(),
        icon,
        description: p?.description ?? "",
        rulesFile: rulesFile.trim(),
        memory,
        share: p?.share ?? true,
      });
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  async function startLocal() {
    setBusy(true);
    setErr("");
    try {
      const result = await window.aaiWorkspace?.createLocal();
      if (!result?.ok) throw new Error(result?.error || "无法打开本地项目");
    } catch (error) {
      setErr(error instanceof Error ? error.message : "无法打开本地项目");
      setBusy(false);
    }
  }

  const memoryOption = MEMORY_OPTIONS.find((m) => m.value === memory) ?? MEMORY_OPTIONS[0];
  const memoryLabel = memoryOption.label;
  const rulesLabel = rulesFile.trim() ? rulesFile.trim().split(/[/\\]/).pop() || rulesFile.trim() : "未设置";

  return (
    <div className="modal-mask" onMouseDown={(e) => e.target === e.currentTarget && props.onClose()}>
      <form
        ref={dialogRef}
        className="pm"
        role="dialog"
        aria-label={p ? p.name : "新建项目"}
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        {/* 顶部精简标签行 + 全宽一体化「图标 + 项目名称」输入条，无冗余标题行 */}
        <div className="pm-name-section">
          <div className="pm-field-head">
            <label className="pm-field-label" htmlFor="pm-name-input">项目名称</label>
            <button type="button" className="icon-btn pm-close" onClick={props.onClose} title="关闭 Esc" aria-label="关闭">
              <IX width={14} height={14} />
            </button>
          </div>
          <div className="pm-name-bar">
            <span className="pm-icon-slot">
              <IconPicker value={icon} size={18} onPick={setIcon} />
            </span>
            <input
              id="pm-name-input"
              className="pm-name-input"
              autoFocus
              value={name}
              maxLength={40}
              aria-label="项目名称"
              placeholder="输入项目名称"
              onChange={(e) => setName(e.target.value)}
            />
          </div>
        </div>

        {/* 单张极简配置卡片 */}
        <div className="pm-card">
          <div className="pm-row">
            <div className="pm-row-main">
              <IMemory width={16} height={16} className="pm-row-ico" aria-hidden />
              <div className="pm-row-text">
                <span className="pm-row-label">记忆模式</span>
                <span className="pm-row-sub">{memoryOption.detail}</span>
              </div>
            </div>
            <div className="pm-row-ctl">
              <SettingsChoice
                name="记忆模式"
                value={memory}
                text={memoryLabel}
                groups={[{ options: MEMORY_OPTIONS }]}
                onChange={(v) => setMemory(v as ProjectMemoryMode)}
                portalContainer={dialogRef}
              />
            </div>
          </div>

          <div className="pm-row">
            <div className="pm-row-main">
              <IFile width={16} height={16} className="pm-row-ico" aria-hidden />
              <div className="pm-row-text">
                <span className="pm-row-label">规则文件</span>
                <span className="pm-row-sub">每轮自动读取的工作区规则路径</span>
              </div>
            </div>
            {editingRules ? (
              <div className="pm-inline-edit">
                <input
                  className="pm-inline-input mono"
                  autoFocus
                  value={rulesFile}
                  placeholder="repo/AGENTS.md"
                  aria-label="项目规则文件路径"
                  onChange={(e) => setRulesFile(e.target.value)}
                  onBlur={() => setEditingRules(false)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") { e.preventDefault(); setEditingRules(false); }
                  }}
                />
              </div>
            ) : (
              <button
                type="button"
                className="pm-value-btn"
                title={rulesFile.trim() || "点击设置规则文件路径"}
                onClick={() => setEditingRules(true)}
              >
                <span className="ellipsis">{rulesLabel}</span>
                <IPencil width={13} height={13} aria-hidden />
              </button>
            )}
          </div>

          {!p && device.canCreateLocal && (
            <div className="pm-row">
              <div className="pm-row-main">
                <IFolder width={16} height={16} className="pm-row-ico" aria-hidden />
                <div className="pm-row-text">
                  <span className="pm-row-label">存储位置</span>
                  <span className="pm-row-sub">选择项目数据默认保存位置</span>
                </div>
              </div>
              <div className="pm-row-ctl">
                <div className="seg text pm-seg">
                  <button type="button" className="on" aria-pressed="true">云端</button>
                  <button type="button" onClick={() => void startLocal()} disabled={busy}>此电脑</button>
                </div>
              </div>
            </div>
          )}
        </div>

        {err && <div className="pm-err" role="alert">{err}</div>}

        <footer className={`pm-foot${p && props.onDelete ? " has-delete" : ""}`}>
          {p && props.onDelete && (
            <InlineConfirm
              label="删除"
              question={`确定删除项目“${p.name}”？`}
              disabled={busy}
              onConfirm={props.onDelete}
            />
          )}
          <div className="pm-foot-actions">
            <button type="button" className="btn ghost" onClick={props.onClose}>
              取消
            </button>
            <button type="submit" className="btn primary" disabled={!name.trim() || busy}>
              {p ? "保存" : "创建"}
            </button>
          </div>
        </footer>
      </form>
    </div>
  );
}
