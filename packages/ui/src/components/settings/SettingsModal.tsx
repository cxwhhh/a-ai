"use client";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api } from "../../lib/client";
import { useDebouncedSave } from "../../lib/debounced-save";
import { currentOption, DEFAULT_SETTINGS, MODEL_VENDORS, modelOptions, reasoningOptions, SUBAGENT_MODEL_ROLES, type ModelVendorId, type Settings, type SubagentModelRole } from "../../../../protocol/src/lib/settings";
import type { ToolInfo, UserMemory } from "../../../../protocol/src/lib/shared";
import { Avatar, type SettingsTab } from "../sidebar/UserMenu";
import { VendorIcon } from "../shared/VendorIcon";
// SettingsModal.css 必须在所有设置子面板之前导入，确保壳层与公共原语先于子面板局部规则声明。
import "./SettingsModal.css";
import { Connections } from "./Connections";
import { SandboxPane } from "./SandboxPane";
import { SkillsPane } from "./SkillsPane";
import { StoragePane } from "./StoragePane";
import { ProfilePane } from "./ProfilePane";
import { UsagePane } from "./UsagePane";
import { CoreLogo } from "../intro/CoreLogo";
import { ICheck, IX } from "../shared/Icons";
import { DesktopUpdateButton } from "../shared/DesktopUpdateButton";
import {
  InlineConfirm,
  SETTINGS_EFFORT_LABEL,
  SettingsChoice,
  SettingsRow as Row,
  SettingsSection as Section,
  SettingsSeg as Seg,
  SettingsStepper as Stepper,
  SettingsSwitch,
  SettingsTabIcon,
  type SettingsMenuPortal,
} from "./SettingsPrimitives";

interface NavTabMeta {
  id: SettingsTab;
  label: string;
  title: string;
  hint: string;
  accent: string;
  icon: React.ReactNode;
}

type NavIconStyle = "glass" | "quiet" | "tinted";
const NAV_STYLE_KEY = "a.settingsNavStyle";

function readNavStyle(): NavIconStyle {
  try {
    const v = localStorage.getItem(NAV_STYLE_KEY);
    if (v === "quiet" || v === "tinted" || v === "glass") return v;
  } catch { /* ignore */ }
  return "glass";
}

/** 左侧 10 项扁平直排（不设分类标题与角标；图标与预览原型保持同一套双色微透线稿，支持“微透琉璃 / 静默唤醒”切换）。 */
const NAV_TABS: NavTabMeta[] = [
  { id: "profile", label: "个人", title: "个人", hint: "管理个人资料与本地账号", accent: "#d97757", icon: <SettingsTabIcon tab="profile" /> },
  { id: "general", label: "通用", title: "通用", hint: "管理外观主题、对话排版与输入方式", accent: "#64748b", icon: <SettingsTabIcon tab="general" /> },
  { id: "model", label: "模型", title: "模型", hint: "选择默认模型并管理服务连接", accent: "#6e56cf", icon: <SettingsTabIcon tab="model" /> },
  { id: "memory", label: "记忆", title: "记忆", hint: "编辑系统提示词并管理长期记忆", accent: "#c026d3", icon: <SettingsTabIcon tab="memory" /> },
  { id: "skills", label: "技能", title: "技能", hint: "管理自动学习和已保存的技能", accent: "#d97757", icon: <SettingsTabIcon tab="skills" /> },
  { id: "agent", label: "运行", title: "运行", hint: "配置执行策略，查看审计日志与工具", accent: "#0284c7", icon: <SettingsTabIcon tab="agent" /> },
  { id: "usage", label: "用量", title: "用量", hint: "查看模型、工具与 Token 用量", accent: "#7c3aed", icon: <SettingsTabIcon tab="usage" /> },
  { id: "storage", label: "存储", title: "存储管理", hint: "查看空间占用、清理缓存与设置配额", accent: "#0d9488", icon: <SettingsTabIcon tab="storage" /> },
  { id: "keys", label: "快捷键", title: "快捷键", hint: "查看输入、导航和运行控制按键", accent: "#d97706", icon: <SettingsTabIcon tab="keys" /> },
  { id: "about", label: "关于", title: "关于", hint: "版本信息与系统架构", accent: "#57534e", icon: <SettingsTabIcon tab="about" /> },
];

/** 设置改动立即更新界面，保存状态由服务端回执驱动。 */
export function SettingsModal(props: {
  tab: SettingsTab;
  user?: string;
  settings: Settings;
  tools: ToolInfo[];
  modKey: string;
  onTab(t: SettingsTab): void;
  onChange(s: Settings): void;
  onClose(): void;
}) {
  const { settings: s, modKey, tab, onClose } = props;
  const currentMeta = NAV_TABS.find((item) => item.id === tab) ?? NAV_TABS[1];
  const [saved, setSaved] = useState<"idle" | "saving" | "saved">("idle");
  const [scrolled, setScrolled] = useState(false);
  const [navStyle, setNavStyle] = useState<NavIconStyle>(readNavStyle);
  const [defaultPrompt, setDefaultPrompt] = useState("");
  const flashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const modalLayer = useRef<HTMLDivElement>(null);
  const navListRef = useRef<HTMLDivElement>(null);
  const scrollBody = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const sliderReady = useRef(false);
  const [navSlider, setNavSlider] = useState<{ y: number; h: number; instant: boolean } | null>(null);

  useEffect(() => {
    if (scrollBody.current) scrollBody.current.scrollTop = 0;
    setScrolled(false);
  }, [tab]);

  // 用实时几何坐标定位选中滑块：仅在 tab 变化时带过渡滑行，尺寸观察器单独挂载且跳过首次触发，避免覆盖动画。
  const syncNavRef = useRef<(instant: boolean) => void>(() => {});
  syncNavRef.current = (instant: boolean) => {
    const list = navListRef.current;
    const active = list?.querySelector<HTMLButtonElement>(".modal-tab.on");
    if (!list || !active) return;
    const y = active.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop;
    setNavSlider({ y: Math.round(y), h: active.offsetHeight, instant });
  };

  useLayoutEffect(() => {
    syncNavRef.current(!sliderReady.current);
    sliderReady.current = true;
  }, [tab]);

  useEffect(() => {
    const list = navListRef.current;
    const onResize = () => syncNavRef.current(true);
    window.addEventListener("resize", onResize);
    if (!list || typeof ResizeObserver === "undefined") {
      return () => window.removeEventListener("resize", onResize);
    }
    let first = true;
    const ro = new ResizeObserver(() => {
      if (first) {
        first = false;
        return;
      }
      syncNavRef.current(true);
    });
    ro.observe(list);
    return () => {
      window.removeEventListener("resize", onResize);
      ro.disconnect();
    };
  }, []);

  useEffect(() => {
    const previouslyFocused = document.activeElement;
    closeButton.current?.focus();
    return () => {
      clearTimeout(flashTimer.current);
      if (previouslyFocused instanceof HTMLElement && previouslyFocused.isConnected) previouslyFocused.focus();
    };
  }, []);

  useEffect(() => {
    api.settings().then((r) => setDefaultPrompt(r.defaultSystemPrompt)).catch(() => {});
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        // 菜单先处理 Esc，下一次 Esc 再关闭设置。
        if (
          (e.target instanceof Element && e.target.closest(".settings-choice-menu, .settings-choice-trigger[aria-expanded='true']"))
          || modalLayer.current?.querySelector(".settings-choice-menu[data-open]")
        ) return;
        e.stopPropagation();
        onClose();
      }
      if (e.key === "Tab" && modalLayer.current && !modalLayer.current.querySelector(".settings-choice-menu[data-open]")) {
        const items = [...modalLayer.current.querySelectorAll<HTMLElement>("button, input, textarea, select, a[href], [tabindex]")]
          .filter((element) => element.tabIndex >= 0 && !element.matches(":disabled") && element.getClientRects().length > 0 && !element.closest("[inert]"));
        const first = items[0];
        const last = items.at(-1);
        if (e.shiftKey ? document.activeElement === first : document.activeElement === last) {
          e.preventDefault();
          (e.shiftKey ? last : first)?.focus();
        }
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const flash = () => {
    setSaved("saved");
    clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => setSaved("idle"), 1500);
  };

  const settingsSave = useDebouncedSave(api.saveSettings, (next) => {
    props.onChange(next);
    flash();
  }, () => setSaved("idle"));

  /** 本地先更新（界面立即生效），再保存到服务端；debounce 用于文本输入 */
  const update = (patch: Partial<Settings>, debounce = 0) => {
    props.onChange({ ...s, ...patch });
    clearTimeout(flashTimer.current);
    setSaved("saving");
    settingsSave.schedule(patch, debounce);
  };

  const displayName = s.name || DEFAULT_SETTINGS.name;

  const changeNavStyle = (next: NavIconStyle) => {
    setNavStyle(next);
    try { localStorage.setItem(NAV_STYLE_KEY, next); } catch { /* ignore */ }
  };

  return (
    <div className="modal-mask" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        className="modal settings-modal"
        data-nav-style={navStyle}
        ref={modalLayer}
        role="dialog"
        aria-modal="true"
        aria-label="设置"
      >
        <nav className="modal-nav" aria-label="设置分类">
          <div className="modal-nav-title">
            <span className="set-brand-mark" aria-hidden>A</span>
            <span>设置</span>
            <kbd className="set-nav-kbd mono" aria-hidden>{modKey},</kbd>
          </div>
          <div className="set-nav-list" ref={navListRef}>
            {navSlider && (
              <div
                className="set-nav-slider"
                aria-hidden
                style={{
                  height: `${navSlider.h}px`,
                  transform: `translateY(${navSlider.y}px)`,
                  transition: navSlider.instant ? "none" : undefined,
                  ["--nav-accent" as string]: currentMeta.accent,
                }}
              />
            )}
            {NAV_TABS.map((t) => {
              const active = tab === t.id;
              return (
                <button
                  type="button"
                  key={t.id}
                  className={`modal-tab ${active ? "on" : ""}`}
                  style={{ ["--tab-accent" as string]: t.accent }}
                  title={t.label}
                  aria-label={t.label}
                  aria-current={active ? "page" : undefined}
                  onClick={() => props.onTab(t.id)}
                >
                  <span className="modal-tab-icon" aria-hidden>{t.icon}</span>
                  <span>{t.label}</span>
                </button>
              );
            })}
          </div>
          <button
            type="button"
            className={`set-nav-footer ${tab === "profile" ? "on" : ""}`}
            title="个人设置"
            aria-label={`个人设置：${displayName}`}
            onClick={() => props.onTab("profile")}
          >
            <Avatar name={displayName} size={28} />
            <span className="set-nav-footer-text">
              <strong className="ellipsis">{displayName}</strong>
              <small className="ellipsis">{props.user || "个人资料与账号"}</small>
            </span>
          </button>
        </nav>

        <section className="modal-main">
          <header className="set-header" data-scrolled={scrolled || undefined}>
            <span className="set-header-icon" style={{ ["--tab-accent" as string]: currentMeta.accent }} aria-hidden>
              {currentMeta.icon}
            </span>
            <div className="set-header-copy">
              <h2>{currentMeta.title}</h2>
              <p title={currentMeta.hint}>{currentMeta.hint}</p>
            </div>
            <span className={`save-state ${saved}`} role="status" aria-live="polite">
              {saved === "saving" ? "保存中…" : saved === "saved" ? <><span className="save-dot" aria-hidden />已保存</> : ""}
            </span>
            <button type="button" ref={closeButton} className="icon-btn set-close-btn" onClick={onClose} title="关闭 Esc" aria-label="关闭设置">
              <IX />
            </button>
          </header>

          <div
            className="modal-body"
            ref={scrollBody}
            onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 8)}
          >
            <div className="set-page" key={tab}>
              {props.tab === "profile" && (
                <ProfilePane
                  name={s.name}
                  user={props.user}
                  onUpdateName={(name, debounce = 0) => update({ name }, debounce)}
                  onOpenMemory={() => props.onTab("memory")}
                />
              )}

              {props.tab === "general" && (
                <>
                  <Section title="外观 · 主题">
                    <div className="set-block theme-cards">
                      {([["light", "浅色"], ["dark", "深色"], ["system", "跟随系统"]] as const).map(([v, label]) => (
                        <button type="button" key={v} className={`theme-card ${s.theme === v ? "on" : ""}`} aria-pressed={s.theme === v} onClick={() => update({ theme: v })}>
                          <span className={`theme-mock ${v}`} aria-hidden>
                            {(v === "system" ? ["light", "dark"] : [v]).map((tone) => (
                              <span key={tone} className={`theme-pane ${tone}`}>
                                <span className="theme-dots"><i /><i /><i /></span>
                                <span className="theme-bars"><b /><b /></span>
                              </span>
                            ))}
                            {s.theme === v && <span className="theme-check"><ICheck width={11} height={11} /></span>}
                          </span>
                          <span className="theme-label">{label}</span>
                        </button>
                      ))}
                    </div>
                    <Row
                      label="侧栏图标风格"
                      hint={
                        navStyle === "glass"
                          ? "微透琉璃：半透明语义色琉璃块 + 悬停柔光"
                          : navStyle === "tinted"
                            ? "微彩线稿：无框低饱和双色线稿，选中提亮"
                            : "静默唤醒：平时保持极净中性线稿，悬停或选中唤醒语义色"
                      }
                    >
                      <Seg
                        ariaLabel="侧栏图标风格"
                        value={navStyle}
                        options={[
                          ["glass", "微透琉璃"],
                          ["quiet", "静默唤醒"],
                          ["tinted", "微彩线稿"],
                        ]}
                        onChange={(v) => changeNavStyle(v as NavIconStyle)}
                      />
                    </Row>
                  </Section>

                  <Section title="外观 · 对话排版">
                    <Row label="对话宽度" hint="调整对话内容占工作区的比例">
                      <Seg
                        ariaLabel="对话宽度"
                        value={s.chatWidth}
                        options={[
                          ["narrow", "窄"],
                          ["normal", "标准"],
                          ["wide", "宽"],
                        ]}
                        onChange={(v) => update({ chatWidth: v as Settings["chatWidth"] })}
                      />
                    </Row>
                    <Row label="字体大小" hint="对话内容和输入框的字号" footer={
                      <div className="set-preview">
                        <div className="set-preview-thread" data-width={s.chatWidth} data-fs={s.fontSize}>
                          <div className="bubble">帮我把这段读取文件改成异步的</div>
                          <p className="set-preview-reply">好的，已将读取逻辑改为 <code className="mono">await fs.readFile</code>，并保留错误处理路径。</p>
                        </div>
                      </div>
                    }>
                      <Seg
                        ariaLabel="字体大小"
                        value={s.fontSize}
                        options={[["small", "小"], ["normal", "标准"], ["large", "大"]]}
                        onChange={(v) => update({ fontSize: v as Settings["fontSize"] })}
                      />
                    </Row>
                  </Section>

                  <Section title="外观 · 侧栏与代码">
                    <Row label="左栏字号" hint="左边栏里的文字：新建、搜索、项目、分组、对话名等（logo 不变）">
                      <Seg
                        ariaLabel="左栏字号"
                        value={s.sideFontSize}
                        options={[
                          ["small", "小"],
                          ["normal", "标准"],
                          ["large", "大"],
                          ["xlarge", "特大"],
                        ]}
                        onChange={(v) => update({ sideFontSize: v as Settings["sideFontSize"] })}
                      />
                    </Row>
                    <Row label="代码字体" hint="应用于代码块、思维链和行内代码" footer={
                      <pre className="set-code-preview">
                        <span className="tok-kw">def</span> <span className="tok-fn">fib</span>(n: <span className="tok-ty">int</span>) -&gt; <span className="tok-ty">int</span>:  <span className="tok-cm"># 0O 1lI {"{}"}[] != =&gt;</span>
                        {"\n    "}
                        <span className="tok-kw">return</span> n <span className="tok-kw">if</span> n &lt; <span className="tok-num">2</span> <span className="tok-kw">else</span> fib(n - <span className="tok-num">1</span>) + fib(n - <span className="tok-num">2</span>)
                      </pre>
                    }>
                      <SettingsChoice name="代码字体" value={s.codeFont} text={CODE_FONT_OPTIONS.find(([v]) => v === s.codeFont)?.[1] ?? CODE_FONT_OPTIONS[0][1]}
                        portalContainer={modalLayer} groups={[{ options: CODE_FONT_OPTIONS.map(([value, label]) => ({ value, label })) }]}
                        renderOption={(option) => <span className="set-code-option" data-code-font={option.value}>{option.label}</span>}
                        onChange={(codeFont) => update({ codeFont: codeFont as Settings["codeFont"] })} />
                    </Row>
                  </Section>

                  <Section title="使用习惯">
                    <Row label="发送方式" hint={s.sendKey === "enter" ? "Enter 发送，Shift+Enter 换行" : `${modKey}Enter 发送，Enter 换行`}>
                      <Seg
                        ariaLabel="发送方式"
                        value={s.sendKey}
                        options={[
                          ["enter", "Enter"],
                          ["mod-enter", `${modKey}Enter`],
                        ]}
                        onChange={(v) => update({ sendKey: v as Settings["sendKey"] })}
                      />
                    </Row>
                    <Row label="自动打开产出" hint="生成网页、文档、代码后自动在右侧打开">
                      <SettingsSwitch ariaLabel="自动打开产出" checked={s.autoOpen} onChange={(v) => update({ autoOpen: v })} />
                    </Row>
                  </Section>
                </>
              )}

              {props.tab === "model" && (
                <>
                  <Section title="新对话默认模型" className="set-model-defaults">
                    <DefaultModelRows settings={s} update={update} portalContainer={modalLayer} />
                  </Section>

                  <Section title="子 Agent 角色模型路由" hint="按子 Agent 角色指定专用模型（留空默认跟随主对话模型）。调研、压缩与复核可选轻量模型以降低成本与延迟。">
                    <SubagentModelRows settings={s} update={update} portalContainer={modalLayer} />
                  </Section>

                  <Section title="对话列表显示厂商" hint="关闭某个厂商开关后，该厂商的模型将不会出现在聊天输入框的模型选择列表中；不会删除已保存的服务连接。">
                    <VendorVisibilityGrid settings={s} update={update} />
                  </Section>

                  <Section bare title="模型服务" hint="接入 Claude、OpenAI、DeepSeek、通义千问、Ollama 以及任意 OpenAI 兼容服务。点模型名可设为新对话的默认模型。">
                    <Connections
                      connections={s.connections}
                      currentModel={s.currentModel}
                      onPick={(m) => update({ currentModel: m, reasoningEffort: "default" })}
                      onSave={async (connections, currentModel) => {
                        clearTimeout(flashTimer.current);
                        setSaved("saving");
                        await settingsSave.save(currentModel ? { connections, currentModel, reasoningEffort: "default" } : { connections });
                      }}
                    />
                  </Section>
                </>
              )}

              {props.tab === "agent" && (
                <SandboxPane skillsEnabled={s.skills} onViewChange={() => { if (scrollBody.current) scrollBody.current.scrollTop = 0; }} tools={props.tools} policy={
                  <Section title="执行策略">
                    <Row label="最大步数" hint="父任务基础步数，默认 128。重复无进展会提前收尾">
                      <Stepper value={s.maxSteps} min={1} max={512} onChange={(v) => update({ maxSteps: v }, 400)} />
                    </Row>
                    <Row label="自动修复轮数" hint="代码运行报错时，把报错发回模型修改再运行；0 表示关闭">
                      <Stepper value={s.maxFixRounds} min={0} max={10} onChange={(v) => update({ maxFixRounds: v }, 400)} />
                    </Row>
                    <Row
                      label="命令确认"
                      hint={
                        s.commandApproval === "ask"
                          ? "未临时授权的终端命令先问你"
                          : s.commandApproval === "auto"
                            ? "终端自动执行，仍受沙箱和拦截规则限制。文件删除和外部写请求另行审批"
                            : "只读命令可自动运行，其余未获临时授权的命令先问你"
                      }
                    >
                      <Seg
                        ariaLabel="命令确认"
                        value={s.commandApproval}
                        options={[
                          ["ask", "每次询问"],
                          ["readonly", "只读自动"],
                          ["auto", "全部自动"],
                        ]}
                        onChange={(v) => update({ commandApproval: v as Settings["commandApproval"] })}
                      />
                    </Row>
                  </Section>
                } />
              )}

              {props.tab === "storage" && <StoragePane />}

              {props.tab === "memory" && (
                <MemoryPane
                  enabled={s.memory}
                  onEnabled={(v) => update({ memory: v })}
                  systemPrompt={s.systemPrompt}
                  defaultPrompt={defaultPrompt}
                  onSystemPrompt={(v, d) => update({ systemPrompt: v }, d)}
                />
              )}

              {props.tab === "skills" && (
                <SkillsPane
                  enabled={s.skills}
                  autoEnable={s.skillAutoEnable}
                  onEnabled={(v) => update({ skills: v })}
                  onAutoEnable={(v) => update({ skillAutoEnable: v })}
                />
              )}

              {props.tab === "usage" && <UsagePane />}

              {props.tab === "keys" && (
                <div className="set-shortcuts">
                  <ShortcutCard title="消息输入" shortcuts={[
                    [s.sendKey === "enter" ? "Enter" : `${modKey}Enter`, "发送"],
                    [s.sendKey === "enter" ? "Shift+Enter" : "Enter", "换行"],
                    ["/", "聚焦输入框"],
                  ]} />
                  <ShortcutCard title="界面导航" shortcuts={[
                    [`${modKey}K`, "新对话"], [`${modKey}B`, "展开 / 收起左栏"], [`${modKey}\\`, "打开 / 关闭任务卡片"],
                  ]} />
                  <ShortcutCard title="设置与控制" shortcuts={[
                    [`${modKey},`, "打开设置"], ["Esc", "停止运行 / 关闭弹窗和大视图"],
                  ]} />
                </div>
              )}

              {props.tab === "about" && (
                <div className="about">
                  <div className="set-card about-brand">
                    <span className="about-logo" aria-hidden><CoreLogo size={40} morph={false} /></span>
                    <div><strong>A.ai</strong> <span className="pill">v0.2.2</span><div className="set-hint">极简、高效的 AI agent</div></div>
                    <DesktopUpdateButton />
                  </div>
                  <Section title="系统架构"><dl className="about-architecture">
                    <dt>前端</dt>
                    <dd>React 19、Vite、TypeScript。Web 和 Electron 使用同一套界面资源。<br /><code>apps/web/</code> · <code>packages/ui/</code></dd>
                    <dt>服务端</dt>
                    <dd>Node.js 原生 HTTP 服务，处理登录、路由、文件和 SSE。Web、桌面与 CLI 共用同一套接口。<br /><code>apps/server/src/main.ts</code></dd>
                    <dt>运行时装配</dt>
                    <dd>使用仓库内的 Cordis 装配 Agent 注册表、任务调度器、模型和工具服务。<br /><code>packages/runtime/src/bootstrap.ts</code></dd>
                    <dt>Agent 循环</dt>
                    <dd>按轮组装上下文、调用模型、执行工具，并把结果带入后续步骤。浏览器刷新后可重新订阅服务进程里仍在执行的任务。<br /><code>packages/agent-loop/src/run.ts</code></dd>
                    <dt>模型与工具</dt>
                    <dd>支持 OpenAI 兼容接口、Anthropic 接口和本地 Mock。工具层提供文件操作、命令与脚本执行，按配置使用审批和沙箱。<br /><code>packages/llm/</code> · <code>packages/tool-runtime/</code></dd>
                    <dt>数据与恢复</dt>
                    <dd>SQLite 保存账号、会话、设置和事件。工作区的内置写入、编辑工具记录检查点，续聊时可核验上次写入。Docker 使用 <code>a-ai-data</code> 数据卷。<br /><code>packages/storage/</code> · <code>packages/session/session-recovery/</code></dd>
                    <dt>学习笔记</dt>
                    <dd><code>docs/学习笔记.md</code></dd>
                  </dl></Section>
                </div>
              )}
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}

/* ---------------- 记忆 ---------------- */

/**
 * 记忆页：A.ai 每次对话都会带上的“背景信息”放在一起管理——
 *   系统提示词（你写给 A.ai 的固定指示）+ 自动总结的长期记忆（关于你、习惯与偏好、错误与反思）。
 * 长期记忆的改动直接 PUT 整份到 /api/memory；系统提示词仍然存在设置里。
 */
function MemoryPane(props: {
  enabled: boolean;
  onEnabled(v: boolean): void;
  systemPrompt: string;
  defaultPrompt: string;
  onSystemPrompt(v: string, debounce: number): void;
}) {
  const [m, setM] = useState<UserMemory | null>(null);
  const [err, setErr] = useState("");
  const [showDefault, setShowDefault] = useState(false);
  const [clearing, setClearing] = useState(false);
  useEffect(() => {
    api.memory().then(setM).catch((e) => setErr(String(e)));
  }, []);

  // 清空和编辑进入同一保存队列，避免尚未发出的文本修改把旧记忆写回来。
  const edits = useDebouncedSave<{ next: UserMemory; clear: boolean }, UserMemory>(
    ({ next, clear }) => clear ? api.clearMemory() : api.saveMemory(next!),
    (next) => { setM(next); setErr(""); },
    (cause) => setErr(cause instanceof Error ? cause.message : String(cause)),
  );
  const save = (next: UserMemory, debounce = 0) => {
    setM(next);
    edits.schedule({ next }, debounce);
  };

  const nonempty = m && (m.profile || m.habits.length > 0 || m.lessons.length > 0);

  return <>
    <Section title="系统提示词" hint="每次调用模型时放在最前面，留空使用内置提示词" action={
      <div className="set-actions">
        <button type="button" className="btn ghost" aria-expanded={showDefault} aria-controls="set-default-prompt"
          onClick={() => setShowDefault((show) => !show)}>{showDefault ? "收起默认提示词" : "查看默认提示词"}</button>
        {props.systemPrompt && <button type="button" className="btn ghost"
          onClick={() => props.onSystemPrompt(DEFAULT_SETTINGS.systemPrompt, 0)}>恢复默认</button>}
      </div>
    }>
      <div className="set-block">
        <textarea className="set-input area" aria-label="系统提示词" rows={7} value={props.systemPrompt}
          placeholder="写下希望 A.ai 始终遵守的要求" onChange={(e) => props.onSystemPrompt(e.target.value, 600)} />
        {showDefault && <div id="set-default-prompt" className="set-prompt-preview">
          <pre className="set-code-preview">{props.defaultPrompt || "默认提示词暂不可用"}</pre>
          <button type="button" className="btn" disabled={!props.defaultPrompt}
            onClick={() => props.onSystemPrompt(props.defaultPrompt, 0)}>填入编辑框</button>
        </div>}
      </div>
    </Section>

    <Section title="长期记忆">
      <Row label="启用记忆" hint="自动总结背景、习惯和反思，并在后续对话中使用">
        <SettingsSwitch ariaLabel="启用记忆" checked={props.enabled} onChange={props.onEnabled} />
      </Row>
      {nonempty && <Row label="清空全部记忆" hint="移除个人资料、习惯和反思记录">
        <InlineConfirm label="清空全部记忆" question="确认清空全部记忆？" onConfirm={async () => {
          setClearing(true);
          try { await edits.save({ clear: true }); }
          finally { setClearing(false); }
        }} />
      </Row>}
      {!props.enabled && <div className="set-notice">长期记忆已暂停，以下记录暂不会注入对话</div>}
    </Section>

    {err && <div className="set-notice error" role="alert">记忆操作失败：{err}</div>}
    {!m ? !err && <p className="set-hint">读取中…</p> : (
      <div className="set-memory-records" data-paused={!props.enabled || undefined} inert={clearing}>
        <Section title="关于你" hint={m.updatedAt ? `最后更新：${new Date(m.updatedAt).toLocaleString()}` : "还没有记忆，多聊几轮会自动生成"}>
          <div className="set-block">
            <textarea className="set-input area" aria-label="关于你" rows={3} value={m.profile}
              placeholder="例如：后端工程师，正在学习 agent 开发"
              onChange={(e) => save({ ...m, profile: e.target.value }, 600)} />
          </div>
        </Section>
        <Section title="习惯与偏好" hint={m.habits.length ? `${m.habits.length} 条` : undefined}>
          {m.habits.length ? m.habits.map((h, i) => (
            <MemItem key={i} onDelete={() => save({ ...m, habits: m.habits.filter((_, j) => j !== i) })}>
              <div className="mem-text">{h}</div>
            </MemItem>
          )) : <div className="set-empty">暂无</div>}
        </Section>
        <Section title="错误与反思" hint="对话中使用的反思和规则，按发生次数排列">
          {m.lessons.length ? m.lessons.map((l, i) => (
            <MemItem key={i} onDelete={() => save({ ...m, lessons: m.lessons.filter((_, j) => j !== i) })}>
              <div className="mem-text">{l.lesson}</div>
              <div className="mem-sub">{l.mistake}{l.count > 1 && <span className="mem-count">{l.count} 次</span>}</div>
            </MemItem>
          )) : <div className="set-empty">暂无</div>}
        </Section>
      </div>
    )}
  </>;
}

/** 一条记忆：文字 + 悬停时右侧出现删除按钮 */
function MemItem(props: { onDelete(): void; children: React.ReactNode }) {
  return (
    <div className="mem-item">
      <div className="mem-body">{props.children}</div>
      <button type="button" className="icon-btn mem-del" onClick={props.onDelete} title="删除" aria-label="删除记忆">
        <IX width={13} height={13} />
      </button>
    </div>
  );
}

/* ---------------- 小组件 ---------------- */

function DefaultModelRows({ settings, update, portalContainer }: {
  settings: Settings;
  update(patch: Partial<Settings>): void;
  portalContainer: SettingsMenuPortal;
}) {
  const groups = new Map<string, { value: string; label: string; detail?: string }[]>();
  for (const model of modelOptions(settings)) {
    const options = groups.get(model.group) ?? [];
    options.push({ value: model.value, label: model.label, detail: model.modelId !== model.label ? model.modelId : undefined });
    groups.set(model.group, options);
  }
  const efforts = reasoningOptions(settings, settings.currentModel);
  const selectedModel = currentOption(settings);
  return (
    <>
      <Row label="默认模型" hint="可以在聊天输入框中单独切换模型">
        <SettingsChoice name="默认模型" value={settings.currentModel}
          text={selectedModel.value === settings.currentModel ? selectedModel.label : "模型不可用"}
          groups={[...groups].map(([label, options]) => ({ label, options }))} portalContainer={portalContainer}
          onChange={(currentModel) => update({ currentModel, reasoningEffort: "default" })} />
      </Row>
      {efforts.length > 1 && <Row label="默认思考强度">
        <SettingsChoice name="默认思考强度" value={settings.reasoningEffort}
          text={efforts.includes(settings.reasoningEffort) ? SETTINGS_EFFORT_LABEL[settings.reasoningEffort] : "不可用"}
          groups={[{ options: efforts.map((value) => ({ value, label: SETTINGS_EFFORT_LABEL[value] })) }]}
          portalContainer={portalContainer} onChange={(value) => {
            const reasoningEffort = efforts.find((effort) => effort === value);
            if (reasoningEffort) update({ reasoningEffort });
          }} />
      </Row>}
    </>
  );
}

function VendorVisibilityGrid({ settings, update }: {
  settings: Settings;
  update(patch: Partial<Settings>): void;
}) {
  const counts = new Map<ModelVendorId, number>();
  for (const option of modelOptions(settings)) {
    counts.set(option.vendor, (counts.get(option.vendor) ?? 0) + 1);
  }
  const hidden = new Set(settings.hiddenModelVendors ?? []);
  const toggle = (vendor: ModelVendorId, shown: boolean) => {
    const next = new Set(settings.hiddenModelVendors ?? []);
    if (shown) next.delete(vendor);
    else next.add(vendor);
    update({ hiddenModelVendors: [...next] });
  };
  return (
    <div className="vendor-vis-grid">
      {MODEL_VENDORS.map((vendor) => {
        const count = counts.get(vendor.id) ?? 0;
        const shown = !hidden.has(vendor.id);
        return (
          <div key={vendor.id} className={`vendor-vis-row${shown ? "" : " off"}`}>
            <span className="vendor-vis-icon" aria-hidden>
              <VendorIcon vendor={vendor.id} size={17} />
            </span>
            <div className="vendor-vis-meta">
              <strong>{vendor.label}</strong>
              <small>{count ? `${count} 个可用模型` : "未配置"}</small>
            </div>
            <SettingsSwitch
              ariaLabel={`在对话中显示 ${vendor.label} 模型`}
              checked={shown}
              onChange={(checked) => toggle(vendor.id, checked)}
            />
          </div>
        );
      })}
    </div>
  );
}

const SUBAGENT_MODEL_ROLE_META: Record<SubagentModelRole, { label: string; hint: string }> = {
  research: { label: "调研角色", hint: "网页与资料检索" },
  review: { label: "审阅角色", hint: "资料核对与缺口审查" },
  analysis: { label: "分析角色", hint: "对比推导与指标整理" },
  implementation: { label: "执行与验证角色", hint: "代码编写、修改与测试" },
  maintenance: { label: "维护任务", hint: "子 Agent 压缩摘要与收尾复核" },
};

/** 复用 SettingsChoice 提供角色级模型覆盖，留空自动回退主对话模型。 */
function SubagentModelRows({ settings: s, update, portalContainer }: { settings: Settings; update: (patch: Partial<Settings>, debounce?: number) => void; portalContainer: SettingsMenuPortal }) {
  const options = modelOptions(s);
  const items = [
    { value: "", label: "跟随主对话模型（默认）" },
    ...options.map((opt) => ({ value: opt.value, label: opt.label })),
  ];
  return <>
    {SUBAGENT_MODEL_ROLES.map((role) => {
      const meta = SUBAGENT_MODEL_ROLE_META[role];
      const current = s.subagentModels?.[role] ?? "";
      const selectedLabel = items.find((item) => item.value === current)?.label ?? (current ? `已删除或不可用 (${current})` : items[0].label);
      return <Row key={role} label={meta.label} hint={meta.hint}>
        <SettingsChoice
          name={meta.label}
          value={current}
          text={selectedLabel}
          portalContainer={portalContainer}
          groups={[{ options: items }]}
          onChange={(value) => {
            const next = { ...(s.subagentModels ?? {}) };
            if (value) next[role] = value;
            else delete next[role];
            update({ subagentModels: Object.keys(next).length ? next : undefined });
          }}
        />
      </Row>;
    })}
  </>;
}

const CODE_FONT_OPTIONS: [Settings["codeFont"], string][] = [
  ["jetbrains", "JetBrains Mono（默认）"],
  ["fira", "Fira Code"],
  ["plex", "IBM Plex Mono"],
  ["source", "Source Code Pro"],
  ["geist", "Geist Mono"],
  ["roboto", "Roboto Mono"],
  ["cascadia", "Cascadia Mono（Windows 11 自带）"],
  ["consolas", "Consolas（Windows 自带）"],
];

function ShortcutCard({ title, shortcuts }: { title: string; shortcuts: [string, string][] }) {
  return <Section title={title}>
    {shortcuts.map(([keys, label]) => <Row key={label} label={label}>
      <span className="set-key-combo">{keys.split("+").map((key, index) => <span key={key}>
        {index > 0 && <span className="kbd-plus">+</span>}<kbd className="kbd">{key}</kbd>
      </span>)}</span>
    </Row>)}
  </Section>;
}
