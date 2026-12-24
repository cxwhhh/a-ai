"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ArtifactMeta, Project } from "../../../../protocol/src/lib/shared";
import type { WorkspaceAppSummary } from "../../../../protocol/src/workspace-app";
import { api } from "../../lib/client";
import { ICode, IDoc, IFolder, IGlobe, IMore, IPanelLeft, ISearch, IX } from "../shared/Icons";
import { CreationCardsSection } from "./CreationCards";
import { WebThumbnail } from "./WebThumbnail";
import "./ArtifactsPage.css";

/** 每种产出物：名字、小图标（卡片底部）。颜色在 CSS 里按 c-html / c-markdown / c-code 区分 */
const KIND: Record<ArtifactMeta["kind"], { label: string; icon: React.ReactNode }> = {
  html: { label: "网页", icon: <IGlobe width={18} height={18} /> },
  markdown: { label: "文档", icon: <IDoc width={18} height={18} /> },
  code: { label: "代码", icon: <ICode width={18} height={18} /> },
};

type SavedCategory = "chart" | ArtifactMeta["kind"];
type LibraryEntry = Omit<ArtifactMeta, "sessionId" | "sessionTitle" | "size"> & (
  | { app?: undefined; sessionId: string; sessionTitle: string }
  | { app: WorkspaceAppSummary; sessionId?: undefined; sessionTitle?: undefined }
);

/** 排列方式按钮的两个小图标：四宫格 = 卡片，三条横线 = 列表（同 Finder） */
const IGridView = () => (
  <svg width={15} height={15} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.3} strokeLinejoin="round">
    <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1" />
    <rect x="9" y="2.5" width="4.5" height="4.5" rx="1" />
    <rect x="2.5" y="9" width="4.5" height="4.5" rx="1" />
    <rect x="9" y="9" width="4.5" height="4.5" rx="1" />
  </svg>
);
const IListView = () => (
  <svg width={15} height={15} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.3} strokeLinecap="round">
    <path d="M5.5 4h8M5.5 8h8M5.5 12h8" />
    <circle cx="2.8" cy="4" r=".6" fill="currentColor" />
    <circle cx="2.8" cy="8" r=".6" fill="currentColor" />
    <circle cx="2.8" cy="12" r=".6" fill="currentColor" />
  </svg>
);
const IChartIcon = () => (
  <svg width={18} height={18} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
    <path d="M3 4v16h18M7 16v-3h3v3m2 0v-5h3v5m2 0V8h3v8M7 9l5-4 3 1 4-3" />
  </svg>
);

/** 产出物属于哪个色系：SVG 算“图表”（粉），其余按类型（网页蓝 / 文档黄 / 代码绿） */
function tone(a: Pick<ArtifactMeta, "svg" | "kind">): SavedCategory {
  return a.svg ? "chart" : a.kind;
}
function toneIcon(a: Pick<ArtifactMeta, "svg" | "kind">) {
  return a.svg ? <IChartIcon /> : KIND[a.kind].icon;
}

/**
 * “产出物”页面集中展示当前账号保存的文件、会话产出和已部署应用。
 * 文件和快照回到原对话打开，已部署应用直接进入账号应用预览。
 */
export function ArtifactsPage(props: {
  projects: Project[];
  libraryVersion: number;
  leftOpen: boolean;
  modKey: string;
  onToggleLeft(): void;
  /** 打开产出物：artifactId 是面板里的产出物；file 是生成的文件（Word / Excel / PPT），按文件打开 */
  onOpen(sessionId: string, artifactId?: string, file?: string): void;
  onOpenApp(app: WorkspaceAppSummary): void;
  /** 顶部创建卡片：新开一个对话，输入框里预先填好 text */
  onCreate(text: string): void;
}) {
  const [list, setList] = useState<ArtifactMeta[] | null>(null);
  const [apps, setApps] = useState<WorkspaceAppSummary[] | null>(null);
  const [appsError, setAppsError] = useState("");
  const [err, setErr] = useState("");
  const [q, setQ] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  /** 按项目筛选："" = 全部，"any" = 在任意项目里，项目 id = 某个项目，"none" = 项目外（不在任何项目里） */
  const [proj, setProj] = useState("");
  /** 排列方式：grid = 卡片（像 Finder 的图标视图），list = 文件列表（像 Finder 的列表视图）。记在 localStorage 里 */
  const [view, setView] = useState<"grid" | "list">("grid");
  useEffect(() => {
    try {
      if (localStorage.getItem("a.artsView") === "list") setView("list");
    } catch {}
  }, []);
  const pickView = (v: "grid" | "list") => {
    setView(v);
    try {
      localStorage.setItem("a.artsView", v);
    } catch {}
  };
  /** 列表视图里哪一行的 ⋯ 菜单开着（产出物 id），点外面就关 */
  const [rowMenu, setRowMenu] = useState<string | null>(null);
  const rowMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!rowMenu) return;
    const close = (e: MouseEvent) => !rowMenuRef.current?.contains(e.target as Node) && setRowMenu(null);
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [rowMenu]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    api.artifacts(signal).then((items) => {
      if (!signal.aborted) { setList(items); setErr(""); }
    }, (error) => {
      if (!signal.aborted) setErr(error instanceof Error ? error.message : "无法读取产出物");
    });
    api.workspaceApps(signal).then((items) => {
      if (!signal.aborted) { setApps(items); setAppsError(""); }
    }, (error) => {
      if (!signal.aborted) setAppsError(error instanceof Error ? error.message : "无法读取账号应用");
    });
    return () => controller.abort();
  }, [props.libraryVersion]);

  const entries = useMemo<LibraryEntry[]>(() => {
    const deployed: LibraryEntry[] = (apps ?? []).map((app) => ({
      id: `app:${app.id}`, kind: "html", title: app.title, snippet: "", createdAt: app.updatedAt, projectId: app.projectId, app,
    }));
    return [...(list ?? []), ...deployed].sort((a, b) => b.createdAt - a.createdAt);
  }, [list, apps]);
  const shown = useMemo(() => {
    const kw = q.trim().toLowerCase();
    const inProj = (a: LibraryEntry) => !proj || (proj === "none" ? !a.projectId : proj === "any" ? !!a.projectId : a.projectId === proj);
    return entries.filter(
      (a) =>
        inProj(a) &&
        (!kw || a.title.toLowerCase().includes(kw) || a.sessionTitle?.toLowerCase().includes(kw)),
    );
  }, [entries, q, proj]);

  // 三个标签后面的数量（不受搜索影响，表示这一类一共有多少）
  const counts = useMemo(() => {
    const inProj = entries.filter((a) => a.projectId).length;
    return { all: entries.length, inProj, none: entries.length - inProj };
  }, [entries]);

  const projName = (id?: string) => props.projects.find((p) => p.id === id)?.name;
  const openEntry = (entry: LibraryEntry) => {
    if (entry.app) props.onOpenApp(entry.app);
    else props.onOpen(entry.sessionId, entry.file ? undefined : entry.id, entry.file);
  };
  const description = (entry: LibraryEntry) => [entry.title, projName(entry.projectId), entry.sessionTitle].filter(Boolean).join(" · ");

  return (
    <main className="chat arts">
      <header className="chat-head">
        {!props.leftOpen && (
          <button className="icon-btn" onClick={props.onToggleLeft} title={`展开左栏 ${props.modKey}B`}>
            <IPanelLeft />
          </button>
        )}
      </header>
      <div className="arts-scroll">
        <div className="arts-inner">
          {/* 标题（2026-10-29 重做）：大一号、加粗、字距收紧，右边灰色写总数；下面一行小字说明这页放的是什么 */}
          <div className="arts-top">
            <h1>产出物</h1>
            {entries.length > 0 && <span className="arts-total">{entries.length} 个</span>}
          </div>
          <p className="arts-desc">对话里生成的文件、网页和已部署应用</p>

          {appsError && <p className="arts-desc" role="status">云端应用读取失败：{appsError}</p>}
          {err && <p className="arts-desc" role="status">本地产出读取失败：{err}</p>}

          <CreationCardsSection onCreate={props.onCreate} />

          {/* 工具栏（2026-10-29 重做）：左边是三个下划线标签，意思直接写在字上，后面带数量：
              全部 / 在项目中 / 不在项目中。选“在项目中”时，下面再出一行项目名小标签，可以只看某一个项目。
              右边是搜索和排列方式。整行底下一条细线，选中的标签下面一道深色粗线压在这条线上 */}
          <div className="arts-bar">
            <div className="arts-tabs" role="tablist">
              {(
                [
                  ["", "全部", counts.all],
                  ["any", "在项目中", counts.inProj],
                  ["none", "不在项目中", counts.none],
                ] as const
              ).map(([k, label, n]) => {
                const on = k === "any" ? !!proj && proj !== "none" : proj === k;
                return (
                  <button key={k} role="tab" aria-selected={on} className={on ? "on" : ""} onClick={() => setProj(k)}>
                    {label}
                    <span className="arts-tab-n">{n}</span>
                  </button>
                );
              })}
            </div>
            <div className="arts-bar-right">
              {/* 搜索：平时只是一个放大镜图标，点一下向左展开成输入框；没输入内容时失焦就收回去，Esc 清空并收起 */}
              <div className={`arts-search ${searchOpen || q ? "open" : ""}`}>
                <input
                  ref={searchRef}
                  placeholder="搜索标题或对话"
                  value={q}
                  tabIndex={searchOpen || q ? 0 : -1}
                  onChange={(e) => setQ(e.target.value)}
                  onBlur={() => !q && setSearchOpen(false)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") (setQ(""), setSearchOpen(false), e.currentTarget.blur());
                  }}
                />
                {q ? (
                  <button className="icon-btn" onClick={() => (setQ(""), searchRef.current?.focus())} title="清空">
                    <IX width={12} height={12} />
                  </button>
                ) : (
                  <button
                    className="icon-btn"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      setSearchOpen((o) => !o);
                      if (!searchOpen) setTimeout(() => searchRef.current?.focus(), 0);
                    }}
                    title="搜索"
                  >
                    <ISearch width={15} height={15} />
                  </button>
                )}
              </div>
              <div className="arts-view" role="group" aria-label="排列方式">
                <button className={view === "grid" ? "on" : ""} onClick={() => pickView("grid")} title="卡片">
                  <IGridView />
                </button>
                <button className={view === "list" ? "on" : ""} onClick={() => pickView("list")} title="列表">
                  <IListView />
                </button>
              </div>
            </div>
          </div>
          {proj && proj !== "none" && props.projects.length > 0 && (
            <div className="arts-chips">
              <button className={proj === "any" ? "on" : ""} onClick={() => setProj("any")}>
                所有项目
              </button>
              {props.projects.map((p) => (
                <button key={p.id} className={proj === p.id ? "on" : ""} onClick={() => setProj(p.id)}>
                  <IFolder width={12} height={12} />
                  <span className="ellipsis">{p.name}</span>
                </button>
              ))}
            </div>
          )}


          {!entries.length && ((!list && !err) || (!apps && !appsError)) ? (
            <div className="arts-empty">读取中…</div>
          ) : !shown.length ? (
            <div className="arts-empty">
              {entries.length ? "没有符合条件的产出物。" : err || appsError ? "暂时无法显示产出物。" : "还没有产出物。在对话里让 A.ai 做网页、写文档或代码，做好的成品会自动收集到这里。"}
            </div>
            ) : view === "list" ? (
            // 列表视图：像 Finder 的列表，一行一个文件；表头固定，列 = 名称 / 类型 / 来源 / 创建时间
            // 列表视图（2026-10-29 改成 Claude 产出物列表的样子）：没有表头和外框，每行 = 彩色小图标块 + 标题，
            // 右边是“创建于 X 前”和一个 ⋯ 按钮（打开 / 打开所在对话 / 复制标题）。来源对话放在鼠标悬停提示里
            <div className="arts-list">
              {shown.map((a) => (
                <div
                  key={a.id}
                  className={`arts-row ${rowMenu === a.id ? "menu-open" : ""}`}
                  role="button"
                  tabIndex={0}
                  onClick={() => openEntry(a)}
                  onKeyDown={(e) => { if (e.key === "Enter" && e.target === e.currentTarget) openEntry(a); }}
                  title={description(a)}
                >
                  <span className={`arts-row-ico c-${tone(a)}`}>{toneIcon(a)}</span>
                  <span className="arts-row-title ellipsis">{a.title}</span>
                  {a.app && <span className="art-cloud">云端</span>}
                  <span className="arts-when">{a.snapshotOnly ? "会话快照 · " : ""}{a.app ? "更新于" : "创建于"} {ago(a.createdAt)}</span>
                  <div className="arts-more-wrap" ref={rowMenu === a.id ? rowMenuRef : undefined} onClick={(e) => e.stopPropagation()}>
                    <button className="icon-btn arts-more" title="更多" onClick={() => setRowMenu((m) => (m === a.id ? null : a.id))}>
                      <IMore width={16} height={16} />
                    </button>
                    {rowMenu === a.id && (
                      <div className="row-menu">
                        <button className="pop-item" onClick={() => { setRowMenu(null); openEntry(a); }}>打开</button>
                        {a.sessionId && <button className="pop-item" onClick={() => { setRowMenu(null); if (a.sessionId) props.onOpen(a.sessionId); }}>打开所在对话</button>}
                        <button
                          className="pop-item"
                          onClick={() => {
                            setRowMenu(null);
                            void navigator.clipboard?.writeText(a.title).catch(() => {});
                          }}
                        >
                          复制标题
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="arts-grid">
              {shown.map((a) => (
                <button key={a.id} className="art-card" onClick={() => openEntry(a)} title={description(a)}>
                  {/* 仿 Claude 的产出物卡片：底板上“立着”一张小页面，只露出上半截。
                      2026-10-29：四种类型的小页面长得不一样，一眼能分开——
                      文档 = 白纸（衬线标题 + 正文）；代码 = 深色编辑器（文件名标签 + 行号 + 等宽字）；
                      网页 = 浏览器窗口（三个圆点 + 地址栏 + 色块横幅）；图表 = 白底直接显示图。
                      底板和下面的图标块都带上这一类的颜色（和顶部新建卡片同一套：网页蓝、文档黄、代码绿、图表粉） */}
                  <div className={`art-preview p-${tone(a)} c-${tone(a)}`}>
                    <div className="art-page">
                      {a.app ? <WebThumbnail appId={a.app.id} revision={a.app.revision} /> : a.svg ? (
                        // SVG 用 <img> 画：图片里的脚本不会执行，比直接插进页面安全
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(a.svg)}`} alt="" />
                      ) : a.kind === "code" ? (
                        <>
                          <div className="art-bar">
                            <i />
                            <i />
                            <i />
                            <span>{a.language || "code"}</span>
                          </div>
                          <div className="art-code">
                            {(a.snippet || "").split("\n").slice(0, 9).map((l, i) => (
                              <span key={i}>
                                <em>{i + 1}</em>
                                {l || " "}
                              </span>
                            ))}
                          </div>
                        </>
                      ) : a.kind === "html" ? (
                        <>
                          <div className="art-bar">
                            <i />
                            <i />
                            <i />
                            <span />
                          </div>
                          <div className="art-web">
                            <b>{a.title}</b>
                            <span className="art-hero" />
                            <span>{a.snippet || "（空）"}</span>
                          </div>
                        </>
                      ) : (
                        <>
                          <b className="art-page-title">{a.title}</b>
                          <span>{a.snippet || "（空）"}</span>
                        </>
                      )}
                    </div>
                  </div>
                  <div className="art-meta">
                    <span className={`art-meta-ico c-${tone(a)}`}>{toneIcon(a)}</span>
                    <div className="art-meta-text">
                      <div className="art-title-line"><div className="art-title ellipsis">{a.title}</div>{a.app && <span className="art-cloud">云端</span>}</div>
                      <div className="art-sub ellipsis">
                        {a.svg ? "SVG" : a.file ? a.file.split(".").pop()!.toUpperCase() : a.kind === "code" && a.language ? a.language : KIND[a.kind].label}{a.snapshotOnly ? " · 会话快照" : ""} · {a.app ? "更新于" : "创建于"} {ago(a.createdAt)}
                      </div>
                    </div>
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </main>
  );
}

function ago(ts: number) {
  const s = (Date.now() - ts) / 1000;
  if (s < 60) return "刚刚";
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)} 天前`;
  return new Date(ts).toLocaleDateString();
}
