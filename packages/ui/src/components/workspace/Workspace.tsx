"use client";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import type { AgentEvent, AgentQueueSnapshot, Groups, Project, Session, SessionMeta, StoredMessage, ToolInfo } from "../../../../protocol/src/lib/shared";
import type { WorkspaceAppSummary } from "../../../../protocol/src/workspace-app";
import { api, ChatHistoryConflict, mod, streamChat, subscribeRun } from "../../lib/client";
import { applyAppearanceToDocument } from "../../lib/theme-palette";
import { createLiveStore, emptyLiveStore, LiveStoreContext } from "../../lib/live";
import { useSubagentSession } from "../../lib/subagent-store";
import { Sidebar, type SessionRunStatus } from "../sidebar/Sidebar";
import { ChatPane, type ConversationView } from "../chat/ChatPane";
import { IDocOutline, IPanelRight } from "../shared/Icons";
import { collectOutputs, type View } from "../../../../protocol/src/lib/outputs";
import { DEFAULT_SETTINGS, currentOption, reasoningOptions, type CommandApprovalMode, type Settings } from "../../../../protocol/src/lib/settings";
import type { AgentEventScope, AgentModelSelection, ReasoningEffort } from "../../../../protocol/src/agent-events";
import { ContextRing, ModelSelector } from "../chat/ComposerBar";
import { PermissionPicker, permissionOverrideForPick } from "../shared/PermissionPicker";
import { joinAttachments, type PendingAttachment } from "../../../../protocol/src/lib/attachments";
import { SettingsModal } from "../settings/SettingsModal";
import { ProjectModal } from "../project/ProjectModal";
import { AgentLogModal } from "../trace/AgentLogModal";
import { ArtifactsPage } from "../outputs/ArtifactsPage";
import { SkillToast } from "../settings/SkillToast";
import type { SettingsTab } from "../sidebar/UserMenu";
import { useWorkspaceLayout } from "./useWorkspaceLayout";
import { RightWorkbench } from "./RightWorkbench";
import { FileWorkspace } from "../outputs/FileWorkspace";
import { ContextPopover } from "./ContextPopover";
import { buildSessionContext } from "./session-context";
import { QuickOpenModal } from "./QuickOpenModal";
import {
  createBrowserSearchTab,
  createBrowserTab,
  createDraftSubagentTab,
  initialWorkbenchState,
  singletonTab,
  tabFromView,
  tabIdForApp,
  tabIdForSubagent,
  toPersistedWorkbench,
  workbenchReducer,
  type WorkbenchSection,
} from "./workbench-fsm";
import {
  coalesce,
  emptySession,
  isTyping,
  loadPanels,
  noTools,
  savePanels,
  type ChatRun,
} from "./workspace-helpers";

async function cancelRun(run: ChatRun, show: (run: ChatRun) => void) {
  if (!run.scope || run.controller.signal.aborted) return;
  try {
    await api.stopRun(run.scope.runId);
    run.controller.abort();
    run.live.reset();
  } catch (error) {
    run.stopRequested = false;
    run.error = error instanceof Error ? error.message : String(error);
  }
  show(run);
}

/** user：当前用户名，用来拼地址 /A.ai/chat/用户名/对话ID；initialId：地址里带的对话 ID */
export function Workspace({ user, initialId }: { user: string; initialId?: string }) {
  const [sessions, setSessions] = useState<SessionMeta[]>([]);
  const [sessionRunStatuses, setSessionRunStatuses] = useState<ReadonlyMap<string, SessionRunStatus>>(() => new Map());
  const [cur, setCurState] = useState<Session>(emptySession);
  const [runView, setRunView] = useState<Pick<ChatRun, "scope" | "running" | "live"> | null>(null);
  const streaming = runView !== null;
  const runId = runView?.scope?.runId ?? null;
  const running = runView?.running ?? noTools;
  const [draftModel, setDraftModel] = useState<AgentModelSelection>();
  const [draftCommandApproval, setDraftCommandApproval] = useState<CommandApprovalMode | null | undefined>();
  const [modelBusyIds, setModelBusyIds] = useState<string[]>([]);
  const [logView, setLogView] = useState<{ sessionId?: string } | null>(null);
  const [queue, setQueue] = useState<AgentQueueSnapshot | null>(null);
  const [queueBusyIds, setQueueBusyIds] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  /** 输入框里的附件：选完文件立刻上传到工作区 uploads/，发送时把路径附在消息末尾 */
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [draftFileSession, setDraftFileSession] = useState("");
  const attachmentSession = useRef<{ key: string; request: Promise<Session> } | null>(null);
  const nextAttachmentKey = useRef(0);
  /** 左栏“项目”里的对话分组 */
  const [groups, setGroups] = useState<Groups>({ groups: [], assign: {} });
  /** 项目列表；projectModal：正在新建（"new"）或修改哪个项目的弹窗 */
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectModal, setProjectModal] = useState<"new" | Project | null>(() =>
    window.aaiWorkspace && new URLSearchParams(location.search).get("newLocalProject") === "1" ? "new" : null);
  /** 中间显示什么：对话，或“产出物”页面 */
  const [page, setPage] = useState<"chat" | "artifacts">("chat");
  const [conversationView, setConversationView] = useState<ConversationView>("chat");
  const [traceScopeVersion, setTraceScopeVersion] = useState(0);
  /** 浏览器式右侧工作台 FSM + 图一动态上下文浮层 */
  const [workbench, dispatchWorkbench] = useReducer(workbenchReducer, undefined, initialWorkbenchState);
  const [contextPopoverOpen, setContextPopoverOpen] = useState(false);
  const [scrollToTurn, setScrollToTurn] = useState<{ id: string; seq: number } | null>(null);
  const scrollSeq = useRef(0);
  const activeTab = workbench.activeTabId ? workbench.tabs.find((tab) => tab.id === workbench.activeTabId) ?? null : null;
  const splitExpanded = Boolean(activeTab?.kind === "subagent" && activeTab.linkedView);
  const locateTurn = useCallback((turnId: string) => {
    setPage("chat");
    setConversationView("chat");
    setScrollToTurn({ id: turnId, seq: ++scrollSeq.current });
  }, []);
  const openSubagent = useCallback((task: { id: string; name: string }) => {
    if (viewKey.current !== curRef.current.id || !curRef.current.projectId) return;
    dispatchWorkbench({
      type: "OPEN_TAB",
      tab: { id: tabIdForSubagent(task.id), kind: "subagent", task, title: task.name },
    });
  }, []);
  const openAppTab = useCallback((app: WorkspaceAppSummary) => {
    dispatchWorkbench({
      type: "OPEN_TAB",
      tab: { id: tabIdForApp(app.id), kind: "app", app, title: app.title },
    });
  }, []);
  const openModule = useCallback((kind: "agents" | "changes" | "terminal" | "files" | "outputs" | "sources" | "browser") => {
    if (kind === "agents" && !curRef.current.projectId) return;
    if (kind === "browser") {
      dispatchWorkbench({ type: "OPEN_TAB", tab: createBrowserTab("") });
      return;
    }
    dispatchWorkbench({ type: "OPEN_TAB", tab: singletonTab(kind) });
  }, []);
  const openBrowserUrl = useCallback((url: string) => {
    dispatchWorkbench({ type: "OPEN_TAB", tab: createBrowserTab(url) });
  }, []);
  const openBrowserSearch = useCallback((query: string) => {
    dispatchWorkbench({ type: "OPEN_TAB", tab: createBrowserSearchTab(query) });
  }, []);
  const openTerminal = useCallback((terminalId?: string) => {
    dispatchWorkbench({
      type: "OPEN_TAB",
      tab: terminalId ? { id: "terminal", kind: "terminal", title: "终端", terminalId } : singletonTab("terminal"),
    });
  }, []);
  const triggerAttach = useCallback(() => {
    const btn = document.querySelector<HTMLButtonElement>(".chat .prompt-attach");
    btn?.click();
  }, []);
  /** 用户设置（服务端保存）；settingsTab 不为 null 时显示设置弹窗 */
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  const workbenchVisible = workbench.open && (page === "chat" || activeTab?.kind === "app");
  const {
    winW,
    setLeftOpen,
    setKeepLeft,
    peek,
    setPeek,
    showPeek,
    hidePeek,
    expandLeft,
    showLeft,
    displayedSidebarWidth,
    sidebarHandleProps,
    rightOpen,
    rightDrawerOpen,
    rightWidth,
    saveViewW,
    startResize,
    resizing,
    chatThreadTarget,
    chatComposerTarget,
  } = useWorkspaceLayout({
    page,
    curId: cur.id,
    conversationView,
    workbenchOpen: workbenchVisible,
    maximized: workbench.maximized,
    splitExpanded,
    hasActiveTab: Boolean(activeTab),
    chatWidth: settings.chatWidth,
  });
  const sideDrawerOpen = showLeft && winW <= 900;
  const uiRef = useRef({ workbench, contextPopoverOpen, rightOpen, rightDrawerOpen, sideDrawerOpen, showLeft });
  uiRef.current = { workbench, contextPopoverOpen, rightOpen, rightDrawerOpen, sideDrawerOpen, showLeft };
  const [fixedTokens, setFixedTokens] = useState({ system: 0, tools: 0 });
  const [tools, setTools] = useState<ToolInfo[]>([]);
  const [modKey, setModKey] = useState("Ctrl+");
  const [settingsTab, setSettingsTab] = useState<SettingsTab | null>(null);
  const closeSettings = useCallback(() => setSettingsTab(null), []);
  /** 上一次运行结束的时间：变了就去看看后台有没有学会新技能（SkillToast） */
  const [runEnd, setRunEnd] = useState(0);
  const [libraryVersion, setLibraryVersion] = useState(0);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  const inputRef = useRef<HTMLTextAreaElement>(null);
  const modelAction = useRef(new Set<string>());
  const queueAction = useRef(new Set<string>());
  const runs = useRef(new Map<string, ChatRun>());
  const viewKey = useRef("draft:0");
  const curRef = useRef(cur);

  const setCur = useCallback((update: Session | ((current: Session) => Session)) => {
    const session = typeof update === "function" ? update(curRef.current) : update;
    curRef.current = session;
    const run = runs.current.get(viewKey.current);
    if (run) run.session = session;
    setCurState(session);
  }, []);

  /** 当草稿会话尚未落库时，从子 Agent 底部输入框发消息前自动创建父会话并同步前端状态。 */
  const ensureSession = useCallback(async (): Promise<string> => {
    if (curRef.current.id) return curRef.current.id;
    const key = viewKey.current;
    if (attachmentSession.current?.key === key) {
      const reserved = await attachmentSession.current.request;
      if (viewKey.current === key) {
        viewKey.current = reserved.id;
        setCur((c) => ({ ...c, ...reserved, messages: c.messages, artifacts: c.artifacts }));
        setSessions((l) => [reserved, ...l.filter((s) => s.id !== reserved.id)]);
      }
      return reserved.id;
    }
    const request = api.createSession(curRef.current.projectId);
    attachmentSession.current = { key, request };
    const created = await request;
    if (viewKey.current === key) {
      viewKey.current = created.id;
      setDraftFileSession(created.id);
      setCur((c) => ({ ...c, ...created, messages: c.messages, artifacts: c.artifacts }));
      setSessions((l) => [created, ...l.filter((s) => s.id !== created.id)]);
    }
    return created.id;
  }, [setCur]);

  /** 只有正在看的会话会更新 React 视图，其他流仍继续积累各自的快照。 */
  const showRun = useCallback((run: ChatRun) => {
    if (viewKey.current !== run.key) return;
    setCur(run.session);
    setRunView(run.controller.signal.aborted ? null : { scope: run.scope, running: run.running, live: run.live });
  }, [setCur]);

  /** 队列可经聊天流和独立请求同时更新，以服务端版本为准。 */
  const applyQueue = useCallback((snapshot: AgentQueueSnapshot) => {
    const newer = (previous: AgentQueueSnapshot | null) =>
      previous?.sessionId === snapshot.sessionId && previous.epoch === snapshot.epoch && previous.version > snapshot.version ? previous : snapshot;
    const run = runs.current.get(snapshot.sessionId);
    if (run) run.queue = newer(run.queue);
    if (viewKey.current === snapshot.sessionId) setQueue(newer);
  }, []);

  useEffect(() => {
    if (!cur.id) return;
    let active = true;
    api.queue(cur.id).then((snapshot) => { if (active) applyQueue(snapshot); }).catch(() => {});
    return () => { active = false; };
  }, [cur.id, applyQueue]);

  /* ---------- 初始化 ---------- */
  useEffect(() => {
    setModKey(mod());
    api
      .info()
      .then((r) => {
        setTools(r.tools ?? []);
        setFixedTokens({ system: r.systemTokens ?? 0, tools: r.toolsTokens ?? 0 });
      })
      .catch(() => {});
    api.list().then(setSessions).catch(() => {});
    api.groups().then(setGroups).catch(() => {});
    api.projects().then(setProjects).catch(() => {});
    api.settings().then((r) => setSettings(r.settings)).catch(() => {});
    // 兼容旧链接 /?s=对话ID
    const id = initialId || new URLSearchParams(location.search).get("s");
    if (id) void open(id);
    inputRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const changeGroups = (g: Groups) => {
    setGroups(g);
    api.saveGroups(g).catch(() => {});
  };

  // 关闭设置后重新取一次：系统提示词可能改了，固定占用的 token 数会变
  useEffect(() => {
    if (settingsTab) return;
    api
      .info()
      .then((r) => setFixedTokens({ system: r.systemTokens ?? 0, tools: r.toolsTokens ?? 0 }))
      .catch(() => {});
  }, [settingsTab]);

  // 主题、对比度、对话宽度、字号与自定义色板统一同步到 <html>；system 模式下监听系统深浅色切换
  useEffect(() => {
    applyAppearanceToDocument(settings);
    if (settings.theme !== "system" || typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => applyAppearanceToDocument(settings);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [
    settings.theme,
    settings.contrast,
    settings.chatWidth,
    settings.fontSize,
    settings.customFontSize,
    settings.sideFontSize,
    settings.codeFont,
    settings.themeColors,
  ]);

  // URL 与当前会话同步：刷新不丢位置。只换地址不跳转（replaceState），页面不会重新加载
  useEffect(() => {
    const base = `/A.ai/chat/${encodeURIComponent(user)}`;
    history.replaceState(null, "", cur.id ? `${base}/${cur.id}` : base);
  }, [cur.id, user]);

  /* ---------- 会话操作 ---------- */
  const stop = useCallback(() => {
    const run = runs.current.get(viewKey.current);
    if (!run) return;
    run.stopRequested = true;
    // 新对话的首帧分配 runId。先记下点击，拿到身份后才能停止正确的任务。
    if (run.scope) void cancelRun(run, showRun);
  }, [showRun]);

  /** 新对话；发送首条消息或添加附件时才在服务端创建。 */
  const newChat = useCallback((projectId?: string) => {
    viewKey.current = `draft:${++openSeq.current}`;
    setRunView(null);
    setQueue(null);
    setLoadingId(null);
    setDraftModel(undefined);
    setDraftCommandApproval(undefined);
    setPage("chat");
    setConversationView("chat");
    setCur({ ...emptySession(), ...(projectId ? { projectId } : {}) });
    dispatchWorkbench({ type: "RESET_SESSION" });
    setError(null);
    setDraft("");
    setAttachments([]);
    setDraftFileSession("");
    attachmentSession.current = null;
    setTimeout(() => inputRef.current?.focus());
  }, [setCur]);

  /* ---------- 项目（单进程持续对话模型） ---------- */
  /** 点左栏项目名：直接进入该项目唯一的持续对话（历史记录 + 输入框 + 右侧子智能体线程与产出），没有则进入绑定该项目的空对话。 */
  function openProject(id: string) {
    const primary = sessions.find((s) => s.projectId === id && !s.archivedAt) ?? sessions.find((s) => s.projectId === id);
    if (primary) {
      setPage("chat");
      void open(primary.id);
    } else {
      newChat(id);
    }
  }
  async function saveProject(p: Omit<Project, "id" | "createdAt">) {
    const editing = projectModal && projectModal !== "new" ? projectModal : null;
    const saved = await api.saveProject(p, editing?.id);
    setProjects((l) => (editing ? l.map((x) => (x.id === saved.id ? saved : x)) : [...l, saved]));
    setProjectModal(null);
    if (!editing) newChat(saved.id);
  }
  /** 换项目图标：先改界面（立刻看到），再存到服务端；失败了改回去 */
  async function setProjectIcon(id: string, icon: string) {
    const p = projects.find((x) => x.id === id);
    if (!p || p.icon === icon) return;
    setProjects((l) => l.map((x) => (x.id === id ? { ...x, icon } : x)));
    try {
      await api.saveProject({ name: p.name, description: p.description, rulesFile: p.rulesFile, memory: p.memory, share: p.share, icon }, id);
    } catch {
      setProjects((l) => l.map((x) => (x.id === id ? { ...x, icon: p.icon } : x)));
    }
  }
  async function deleteProject(id: string) {
    await api.deleteProject(id);
    setProjects((l) => l.filter((x) => x.id !== id));
    // 项目删了，里面的对话回到分组里（服务端外键自动置空，这里同步一下界面）
    setSessions((l) => l.map((s) => (s.projectId === id ? { ...s, projectId: undefined } : s)));
    setCur((c) => (c.projectId === id ? { ...c, projectId: undefined } : c));
  }

  async function archive(target: "session" | "project", id: string, archived: boolean) {
    try {
      await api.archive(target, id, archived);
      const [nextSessions, nextProjects] = await Promise.all([api.list(), api.projects()]);
      setSessions(nextSessions);
      setProjects(nextProjects);
      if (target === "session") setCur((s) => s.id === id ? { ...s, archivedAt: nextSessions.find((item) => item.id === id)?.archivedAt } : s);
      setError(null);
    } catch (error) {
      setError(error instanceof Error ? error.message : "无法更新归档状态");
    }
  }
  async function moveToProject(sessionId: string, projectId: string | null) {
    try { await api.moveSession(sessionId, projectId); }
    catch (error) {
      setError(error instanceof Error ? error.message : "无法移动对话");
      return;
    }
    const pid = projectId ?? undefined;
    setSessions((l) => l.map((s) => (s.id === sessionId ? { ...s, projectId: pid } : s)));
    setCur((c) => c.id === sessionId ? { ...c, projectId: pid } : c);
    setLibraryVersion((v) => v + 1);
  }

  /** 选了文件：先在输入框里显示“上传中”的卡片，每个文件单独上传，哪个失败只标红那一个 */
  function attach(files: File[]) {
    if (isArchived) return;
    const key = viewKey.current;
    const original = curRef.current;
    const items = files.map((f) => ({ key: String(++nextAttachmentKey.current), name: f.name, size: f.size }));
    setAttachments((l) => [...l, ...items]);
    // 同一个草稿并发选多个文件只创建一个会话。请求完成时仍上传到发起时的会话。
    if (!original.id && files.some((file) => file.size <= 50 * 1024 * 1024) && attachmentSession.current?.key !== key) {
      const request = api.createSession(original.projectId);
      attachmentSession.current = { key, request };
      void request.then((session) => {
        if (viewKey.current === key) setDraftFileSession(session.id);
      }, () => {
        if (attachmentSession.current?.request === request) attachmentSession.current = null;
      });
    }
    const reservation = attachmentSession.current?.key === key ? attachmentSession.current.request : undefined;
    items.forEach((it, i) => {
      const f = files[i];
      const done = (patch: Partial<PendingAttachment>) => {
        if (viewKey.current === key) setAttachments((l) => l.map((a) => (a.key === it.key ? { ...a, ...patch } : a)));
      };
      if (f.size > 50 * 1024 * 1024) return done({ error: "超过 50 MB" });
      (original.id ? Promise.resolve(original) : reservation!).then((session) => api.upload(session.id, [f])).then(
        ([r]) => done({ path: r.path, name: r.name }),
        (e) => done({ error: e instanceof Error ? e.message : "上传失败" }),
      );
    });
    inputRef.current?.focus();
  }

  /** 上传失败时保留草稿，防止静默遗漏附件。 */
  async function sendDraft() {
    const key = viewKey.current;
    if (queueAction.current.has(key) || modelAction.current.has(key) || isArchived || attachments.some((a) => !a.path || a.error)) return;
    const paths = attachments.filter((a) => a.path).map((a) => a.path!);
    const text = joinAttachments(draft.trim(), paths);
    if (!text) return;
    const run = runs.current.get(key);
    if (run) {
      if (!run.scope || run.controller.signal.aborted) return;
      const seq = openSeq.current;
      const accepted = await updateQueue({ action: "enqueue", runId: run.scope.runId, message: text });
      if (!accepted || openSeq.current !== seq) return;
      // 请求期间可能又输入了下一条，只清理已经提交的草稿和附件。
      setDraft((value) => value === draft ? "" : value);
      setAttachments((items) => items.filter((item) => !attachments.some((sent) => sent.key === item.key)));
      return;
    }
    setDraft("");
    setAttachments([]);
    await start(text);
  }

  async function updateQueue(input: Parameters<typeof api.updateQueue>[1]): Promise<boolean> {
    const sessionId = curRef.current.id;
    if (!sessionId || queueAction.current.has(sessionId)) return false;
    queueAction.current.add(sessionId);
    setQueueBusyIds([...queueAction.current]);
    try {
      applyQueue(await api.updateQueue(sessionId, input));
      return viewKey.current === sessionId;
    } catch (error) {
      if (viewKey.current === sessionId) setError(error instanceof Error ? error.message : "无法更新排队消息");
      api.queue(sessionId).then(applyQueue).catch(() => {});
      return false;
    } finally {
      queueAction.current.delete(sessionId);
      setQueueBusyIds([...queueAction.current]);
    }
  }

  /** 正在加载的对话 id：左栏马上高亮它，中间先变淡并显示一条细进度条，加载完再淡入 */
  const [loadingId, setLoadingId] = useState<string | null>(null);
  const openSeq = useRef(0);

  /** 默认打开正文。侧栏菜单“子任务”直接进入统一右侧工作台的子 Agent 控制台。 */
  async function open(id: string, artifactId?: string, file?: string, nextView: ConversationView = "chat") {
    setPage("chat");
    const target: View | null = file ? { type: "file", path: file } : artifactId ? { type: "artifact", id: artifactId } : null;
    const seq = ++openSeq.current;
    const effectiveView: ConversationView = nextView === "subagents" ? "chat" : nextView;
    if (id === viewKey.current) {
      setLoadingId(null);
      setSessionRunStatus(id, undefined, "completed");
      if (effectiveView === "trace" || effectiveView === "stats") setTraceScopeVersion((version) => version + 1);
      setConversationView(effectiveView);
      if (nextView === "subagents" && curRef.current.projectId) openModule("agents");
      if (target) openView(target);
      return;
    }
    setLoadingId(id);
    const saved = runs.current.get(id)?.session ?? await api.get(id).catch(() => null);
    if (seq !== openSeq.current) return;
    setLoadingId(null);
    const run = runs.current.get(id);
    const s = run?.session ?? saved;
    if (!s) return;
    setSessionRunStatus(id, undefined, "completed");
    viewKey.current = id;
    setAttachments([]);
    setDraftFileSession("");
    attachmentSession.current = null;
    setConversationView(effectiveView);
    setDraftModel(undefined);
    setDraftCommandApproval(undefined);
    if (run) showRun(run);
    else {
      setCur(s);
      setRunView(null);
    }
    setQueue(run?.queue ?? null);
    setError(run?.error ?? null);
    const p = loadPanels()[id];
    const validArtifactIds = new Set(s.artifacts.map((a) => a.id));
    const resolveTitle = (v: View) => v.type === "file"
      ? v.path.split("/").pop() || v.path
      : s.artifacts.find((a) => a.id === v.id)?.title ?? "产出物";
    if (target) {
      dispatchWorkbench({ type: "RESTORE_SESSION", persisted: p?.workbench, validArtifactIds, resolveTitle, allowThreads: Boolean(s.projectId) });
      dispatchWorkbench({ type: "OPEN_TAB", tab: tabFromView(target, resolveTitle(target)), pushNav: false });
    } else if (nextView === "subagents" && s.projectId) {
      dispatchWorkbench({ type: "RESTORE_SESSION", persisted: p?.workbench, validArtifactIds, resolveTitle, allowThreads: true });
      dispatchWorkbench({ type: "OPEN_TAB", tab: singletonTab("agents"), pushNav: false });
    } else {
      dispatchWorkbench({ type: "RESTORE_SESSION", persisted: p?.workbench, legacy: p, validArtifactIds, resolveTitle, allowThreads: Boolean(s.projectId) });
    }
    if (effectiveView === "chat") setTimeout(() => inputRef.current?.focus());
    if (!run) void reconnect(s);
  }

  async function rename(id: string, title: string) {
    const t = title.slice(0, 80);
    setSessions((l) => l.map((s) => (s.id === id ? { ...s, title: t } : s)));
    const run = runs.current.get(id);
    if (run) run.session = { ...run.session, title: t };
    if (viewKey.current === id) setCur((c) => ({ ...c, title: t }));
    await api.rename(id, t).catch(() => {});
  }

  async function remove(id: string) {
    await api.remove(id);
    const run = runs.current.get(id);
    runs.current.delete(id);
    run?.controller.abort();
    setSessions((l) => l.filter((s) => s.id !== id));
    setSessionRunStatus(id);
    setLibraryVersion((v) => v + 1);
    if (viewKey.current === id) newChat();
  }

  function setSessionRunStatus(id: string, status?: SessionRunStatus, expected?: SessionRunStatus) {
    setSessionRunStatuses((previous) => {
      const current = previous.get(id);
      if (current === status || (expected && current !== expected)) return previous;
      const next = new Map(previous);
      if (status) next.set(id, status);
      else next.delete(id);
      return next;
    });
  }

  /* ---------- 发送与事件处理 ---------- */
  function apply(e: AgentEvent, run: ChatRun) {
    const update = (mutate: (session: Session) => Session) => { run.session = mutate(run.session); };
    switch (e.type) {
      case "session":
        run.turnCompleted = false;
        // 首个事件为草稿分配正式 ID。只有仍停留在该草稿时才更新当前选中键。
        if (run.key !== e.session.id) {
          runs.current.delete(run.key);
          if (viewKey.current === run.key) viewKey.current = e.session.id;
          run.key = e.session.id;
          runs.current.set(run.key, run);
        }
        setSessionRunStatus(e.session.id, "running");
        update((c) => {
          const cut = run.truncateFrom ? c.messages.findIndex((message) => message.id === run.truncateFrom) : -1;
          return { ...c, ...e.session, projectId: e.session.projectId,
            modelSelection: run.modelSelection ?? e.session.modelSelection ?? c.modelSelection,
            // 新问题已经提交，接下来的 message 事件会把它追加到留下的前缀。
            ...(cut >= 0 ? { messages: c.messages.slice(0, cut), artifacts: c.artifacts.filter((a) => a.createdAt < c.messages[cut].createdAt) } : {}),
          };
        });
        run.truncateFrom = undefined;
        setSessions((l) => [{ ...l.find((s) => s.id === e.session.id), ...e.session }, ...l.filter((s) => s.id !== e.session.id)]);
        break;
      case "queue":
        if (e.queue.sessionId === run.key) applyQueue(e.queue);
        break;
      case "message":
        update((c) => {
          const msgs = c.messages.slice();
          // 正常发送的乐观消息由已提交记录替换；排队和引导只在实际提交后加入历史。
          const tmp =
            e.message.role === "user" && !e.message.feedback
              ? msgs.findIndex((m) => m.id.startsWith("tmp"))
              : -1;
          if (tmp >= 0) msgs[tmp] = e.message;
          else if (!msgs.some((m) => m.id === e.message.id)) msgs.push(e.message);
          return { ...c, messages: msgs };
        });
        if (e.message.toolCallId) {
          const { [e.message.toolCallId]: _done, ...rest } = run.running;
          run.running = rest;
        }
        break;
      case "reasoning":
      case "text": {
        // 增量拼接：找到这条 assistant 消息（没有就新建），把 delta 接到 reasoning 或 content 上
        const field = e.type === "text" ? "content" : "reasoning";
        update((c) => {
          const i = c.messages.findIndex((m) => m.id === e.messageId);
          const msgs = c.messages.slice();
          const base: StoredMessage = i < 0 ? { id: e.messageId, role: "assistant", content: "", createdAt: e.createdAt } : msgs[i];
          const next = { ...base, [field]: (base[field] ?? "") + e.delta };
          if (i < 0) msgs.push(next);
          else msgs[i] = next;
          return { ...c, messages: msgs };
        });
        break;
      }
      case "reasoning_summary": {
        // 压缩后的思考摘要增量（或步末降级整段替换），不覆盖 reasoning 原文。
        update((c) => {
          const i = c.messages.findIndex((m) => m.id === e.messageId);
          const msgs = c.messages.slice();
          const base: StoredMessage = i < 0 ? { id: e.messageId, role: "assistant", content: "", createdAt: e.createdAt } : msgs[i];
          const next: StoredMessage = {
            ...base,
            reasoningSummary: e.replace ? e.delta : (base.reasoningSummary ?? "") + e.delta,
            ...(e.format ? { reasoningFormat: e.format } : {}),
          };
          if (i < 0) msgs.push(next);
          else msgs[i] = next;
          return { ...c, messages: msgs };
        });
        break;
      }
      case "tool_input":
        // 工具参数增量：拼到 drafts[index] 上，Trace 用它实时显示正在写的代码；assistant_end 时被完整的 toolCalls 取代
        update((c) => {
          const i = c.messages.findIndex((m) => m.id === e.messageId);
          const msgs = c.messages.slice();
          const base: StoredMessage = i < 0 ? { id: e.messageId, role: "assistant", content: "", createdAt: e.createdAt } : msgs[i];
          const drafts = (base.drafts ?? []).slice();
          const d = drafts[e.index] ?? { name: "", arguments: "" };
          drafts[e.index] = { name: e.name || d.name, arguments: d.arguments + e.delta };
          if (i < 0) msgs.push({ ...base, drafts });
          else msgs[i] = { ...base, drafts };
          return { ...c, messages: msgs };
        });
        break;
      case "assistant_end":
        update((c) => {
          const i = c.messages.findIndex((m) => m.id === e.message.id);
          const msgs = c.messages.slice();
          if (i < 0) msgs.push(e.message);
          else msgs[i] = e.message;
          return { ...c, messages: msgs };
        });
        break;
      case "artifact":
        // 新产出（代码 / 文档 / 网页）直接在右侧大视图打开
        // 同一个 id 再来一次 = 这一轮里改好重新提交的版本，原地替换，不多出一份
        update((c) => ({
          ...c,
          artifacts: c.artifacts.some((a) => a.id === e.artifact.id)
            ? c.artifacts.map((a) => (a.id === e.artifact.id ? e.artifact : a))
            : [...c.artifacts, e.artifact],
        }));
        if (viewKey.current === run.key && settingsRef.current.autoOpen) {
          dispatchWorkbench({
            type: "OPEN_TAB",
            tab: tabFromView({ type: "artifact", id: e.artifact.id }, e.artifact.title),
          });
        }
        break;
      case "error":
        run.error = e.message;
        if (viewKey.current === run.key) setError(run.error);
        break;
      case "tool_start":
        run.running = { ...run.running, [e.callId]: e.startedAt };
        break;
      // 终端实时输出、确认请求由此流的 Trace 行订阅。
      case "tool_output":
      case "approval":
      case "approval_end":
        run.live.apply(e);
        break;
      case "done":
        run.turnCompleted = !e.awaitingUser && !e.interrupted && !e.outputTruncated;
        run.running = {};
        run.live.reset();
        break;
    }
  }

  /**
   * 重新生成 / 编辑后重发：替换当前有效视图的后缀，原问题与后续记录由服务端保留。
   * 等服务端确认再替换视图。版本冲突时保留编辑框，用户核对同步后的历史再提交。
   */
  async function resend(fromId: string, text: string) {
    text = text.trim();
    if (!text || runs.current.has(viewKey.current) || !curRef.current.id) return;
    if (fromId.startsWith("tmp")) return; // 还没存到服务端的临时消息，没法从它截断
    await start(text, fromId);
  }

  async function start(text: string, truncate?: string, queuedId?: string) {
    const key = viewKey.current;
    if (runs.current.has(key) || queueAction.current.has(key) || modelAction.current.has(key) || isArchived) return;
    setError(null);
    const original = curRef.current;
    const requestSessionId = original.id || draftFileSession;
    if (!queuedId && !truncate) setCur((c) => {
      const tmp: StoredMessage = { id: "tmp" + Date.now(), role: "user", content: text, createdAt: Date.now() };
      return { ...c, messages: [...c.messages, tmp] };
    });
    const run: ChatRun = {
      key,
      controller: new AbortController(),
      session: curRef.current,
      truncateFrom: truncate,
      queue: queue?.sessionId === requestSessionId ? queue : null,
      running: {},
      live: createLiveStore(),
      error: null,
    };
    await track(run, original, (onEvent) => streamChat(
      { sessionId: requestSessionId || undefined, revision: original.id && !queuedId ? original.revision : undefined, message: queuedId ? undefined : text, queuedId, truncateFrom: truncate,
        projectId: original.id ? undefined : original.projectId, modelSelection: original.id ? undefined : draftModel,
        multiAgent: original.id || original.projectId ? undefined : original.multiAgent,
        commandApproval: original.id ? undefined : (draftCommandApproval ?? undefined) },
      onEvent, run.controller.signal,
    ));
  }

  /** 回放时历史里已保存的 assistant 消息已有正文，跳过这些消息的增量以免拼接两次。 */
  async function reconnect(session: Session) {
    const scope = await api.activeRun(session.id).catch(() => null);
    if (!scope || runs.current.has(session.id)) return;
    const completed = new Set(session.messages.map((message) => message.id));
    const run: ChatRun = { key: session.id, scope, session, controller: new AbortController(), queue: null, running: {}, live: createLiveStore(), error: null };
    await track(run, session, (onEvent) => subscribeRun(scope.runId, (event) => {
      if ((event.type === "text" || event.type === "reasoning" || event.type === "reasoning_summary" || event.type === "tool_input") && completed.has(event.messageId)) return;
      onEvent(event);
    }, run.controller.signal));
  }

  async function track(run: ChatRun, original: Session, consume: (onEvent: (event: AgentEvent) => void) => Promise<void>) {
    const key = run.key;
    const requestSessionId = original.id;
    runs.current.set(key, run);
    if (requestSessionId) setSessionRunStatus(requestSessionId, "running");
    showRun(run);
    // 每条流各自按帧合并相邻增量，防止不同会话复用消息或调用 ID 时串数据。
    let pending: AgentEvent[] = [];
    let frame = 0;
    let historyConflict = false;
    const flush = () => {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      const events = coalesce(pending);
      pending = [];
      for (const event of events) apply(event, run);
      showRun(run);
    };
    try {
      await consume((event) => {
          if (run.controller.signal.aborted || !event.scope) return;
          if (event.type === "session" && (event.session.id !== event.scope.sessionId || event.runId !== event.scope.runId)) return;
          if (!run.scope) {
            if (event.type !== "session" || (requestSessionId && requestSessionId !== event.scope.sessionId)) return;
            run.scope = event.scope;
            if (run.stopRequested) void cancelRun(run, showRun);
          }
          if (run.scope.sessionId !== event.scope.sessionId || run.scope.runId !== event.scope.runId) return;
          pending.push(event);
          if (!frame) frame = requestAnimationFrame(flush);
        });
    } catch (err) {
      historyConflict = err instanceof ChatHistoryConflict;
      if (!run.controller.signal.aborted) run.error = err instanceof Error ? err.message : String(err);
    } finally {
      flush();
      run.live.reset();
      if (runs.current.get(run.key) !== run) return;
      // 服务端确认的记录决定最终视图。后台任务结束也同步列表，但只能写回同一会话。
      const savedId = run.session.id;
      // done 按轮发出，只有整条流结束后才确认队列里没有下一轮正在执行。
      const completed = run.turnCompleted && !run.error && !run.stopRequested && !run.controller.signal.aborted;
      if (savedId) {
        void api.queue(savedId).then(applyQueue).catch(() => {});
        const selectionBeforeRead = run.modelSelection;
        try {
          const saved = await api.get(savedId);
          if (saved) {
            // 会话读取期间返回的模型保存结果比这一份快照更新。
            run.session = run.modelSelection === selectionBeforeRead ? saved : { ...saved, modelSelection: run.modelSelection };
            if (historyConflict) {
              run.error = run.truncateFrom && !saved.messages.some((message) => message.id === run.truncateFrom)
                ? "原消息已被替换。已同步最新对话，请重新选择要编辑的消息。"
                : "已同步最新对话，请确认后重新发送。";
              historyConflict = false;
            }
            setSessions((items) => items.map((item) => item.id === savedId ? { ...item, updatedAt: saved.updatedAt } : item));
          }
        } catch {
          run.error ??= "无法刷新会话，请刷新页面后确认保存结果";
        }
      } else {
        run.session = original;
      }
      if (historyConflict) run.error = "会话已变化，暂时无法同步。请稍后再试。";
      if (runs.current.get(run.key) !== run) return;
      runs.current.delete(run.key);
      if (savedId) {
        // 如果会话已删除，收尾不再为没有侧栏行的 ID 留下标记。
        setSessionRunStatus(savedId, completed ? "completed" : undefined, "running");
      }
      if (viewKey.current === run.key) {
        setCur(run.session);
        if (run.error) setError(run.error);
        setRunView(null);
      }
      if (savedId) setLibraryVersion((version) => version + 1);
      if (settingsRef.current.skills && !run.controller.signal.aborted) setRunEnd(Date.now());
    }
  }

  /* ---------- 快捷键 ---------- */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Shadow DOM 中的输入目标会被重定向到宿主元素，不能把编辑器里的斜杠当作聊天快捷键。
      if (e.defaultPrevented || (e.target instanceof Element && e.target.closest(".workspace-editing"))) return;
      const m = e.metaKey || e.ctrlKey;
      if (m && e.key === ",") {
        e.preventDefault();
        setSettingsTab("general");
      } else if (m && e.key.toLowerCase() === "k") {
        e.preventDefault();
        newChat();
      } else if (m && e.key.toLowerCase() === "b") {
        e.preventDefault();
        if (uiRef.current.showLeft) setLeftOpen(false);
        else expandLeft();
      } else if (m && e.key.toLowerCase() === "p") {
        e.preventDefault();
        dispatchWorkbench({ type: "SET_QUICK_OPEN", open: !uiRef.current.workbench.quickOpen });
      } else if (m && e.key === "\\") {
        e.preventDefault();
        if (uiRef.current.rightOpen) dispatchWorkbench({ type: "CLOSE_WORKBENCH" });
        else dispatchWorkbench({ type: "OPEN_BROWSER_PANE" });
      } else if (e.key === "Escape" && uiRef.current.contextPopoverOpen) {
        e.preventDefault();
        setContextPopoverOpen(false);
      } else if (e.key === "Escape" && uiRef.current.workbench.quickOpen) {
        e.preventDefault();
        dispatchWorkbench({ type: "SET_QUICK_OPEN", open: false });
      } else if (e.key === "Escape" && uiRef.current.rightOpen) {
        e.preventDefault();
        dispatchWorkbench({ type: "CLOSE_WORKBENCH" });
      } else if (e.key === "Escape" && uiRef.current.sideDrawerOpen) {
        e.preventDefault();
        setLeftOpen(false);
        setKeepLeft(false);
      } else if (e.key === "Escape" && runs.current.has(viewKey.current)) {
        e.preventDefault();
        stop();
      } else if (e.key === "/" && !isTyping(e.target)) {
        e.preventDefault();
        inputRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [newChat, stop]); // eslint-disable-line react-hooks/exhaustive-deps

  const isArchived = !!(cur.archivedAt || projects.some((p) => p.id === cur.projectId && p.archivedAt));
  const multiAgent = Boolean(cur.projectId) || cur.multiAgent !== false;
  const selection = cur.modelSelection ?? (!cur.id ? draftModel : undefined) ?? { model: settings.currentModel, effort: settings.reasoningEffort };
  const chatSettings = { ...settings, currentModel: selection.model, reasoningEffort: selection.effort };
  const modelOption = currentOption(chatSettings);
  const model = modelOption.group === "内置" ? modelOption.label : `${modelOption.group} · ${modelOption.label}`;
  const pickModel = async (value: string, effort: ReasoningEffort = "default") => {
    const key = viewKey.current;
    const run = runs.current.get(key);
    if (modelAction.current.has(key) || (run && !run.scope) || isArchived) return;
    const next: AgentModelSelection = { model: value, effort: reasoningOptions(settings, value).includes(effort) ? effort : "default" };
    const id = curRef.current.id;
    if (!id) {
      setDraftModel(next);
      return;
    }
    modelAction.current.add(id);
    setModelBusyIds([...modelAction.current]);
    try {
      const saved = await api.selectAgentModel(id, next);
      const active = runs.current.get(id);
      if (active) {
        active.modelSelection = saved;
        active.session = { ...active.session, modelSelection: saved };
      }
      if (viewKey.current === id) setCur((s) => ({ ...s, modelSelection: saved }));
    } catch (error) {
      if (viewKey.current === id) setError(error instanceof Error ? error.message : "无法保存对话模型");
    } finally {
      modelAction.current.delete(id);
      setModelBusyIds([...modelAction.current]);
    }
  };

  const { outputs, used } = useMemo(() => {
    const collected = collectOutputs(cur.messages, cur.artifacts);
    const unavailable = new Set(cur.unavailableOutputKeys);
    return { ...collected, outputs: collected.outputs.filter(({ key }) => !unavailable.has(key)) };
  }, [cur.messages, cur.artifacts, cur.unavailableOutputKeys]);

  // 独立工作线程仅在项目内可用；普通对话调用的 Subagent 属于工具生命周期，不在右侧工作台暴露。
  const hasProjectThreads = Boolean(cur.projectId);
  const subagentSession = useSubagentSession(cur.id, {
    enabled: Boolean(cur.id) && hasProjectThreads,
    active: hasProjectThreads && workbenchVisible && (activeTab?.kind === "agents" || activeTab?.kind === "subagent"),
    streaming,
  });
  const projectThreads = hasProjectThreads ? subagentSession.threads : [];
  // 独立线程写盘时主对话消息数可能不变。只跟踪执行进度，避免每段思考都刷新目录。
  const threadFileRevision = projectThreads.map((t) => `${t.id}:${t.status}:${t.metrics?.toolCalls ?? 0}`).join(",");

  // 若会话从项目移出或项目被删除，立即清理工作台残留的独立线程标签页。
  useEffect(() => {
    if (!hasProjectThreads && workbench.tabs.some((t) => t.kind === "agents" || t.kind === "subagent")) {
      dispatchWorkbench({ type: "PURGE_THREAD_TABS" });
    }
  }, [hasProjectThreads, workbench.tabs]);

  const sessionContext = useMemo(() => buildSessionContext({
    messages: cur.messages,
    artifacts: cur.artifacts,
    outputs,
    used,
    subagentsCount: projectThreads.length,
  }), [cur.messages, cur.artifacts, outputs, used, projectThreads.length]);

  const extraApprovals = useMemo(() => (hasProjectThreads ? subagentSession.pendingApprovals : []).map((item) => ({
    sourceLabel: item.taskName,
    approval: item.approval,
    onJump: () => openSubagent({ id: item.taskId, name: item.taskName }),
  })), [hasProjectThreads, subagentSession.pendingApprovals, openSubagent]);

  const syncedTerminalTasks = useRef(new Set<string>());
  const artifactRefreshInflight = useRef(new Set<string>());
  const refreshSessionArtifacts = useCallback((sid: string) => {
    if (!sid || artifactRefreshInflight.current.has(sid)) return;
    artifactRefreshInflight.current.add(sid);
    void api.get(sid).then((fresh) => {
      if (!fresh) return;
      if (viewKey.current === sid) {
        setCur((current) => {
          if (current.id !== sid) return current;
          const existing = new Map(current.artifacts.map((a) => [a.id, a]));
          let changed = false;
          for (const art of fresh.artifacts) {
            const prev = existing.get(art.id);
            if (!prev || prev.content !== art.content || prev.workspaceApp?.revision !== art.workspaceApp?.revision) {
              existing.set(art.id, art);
              changed = true;
            }
          }
          return changed ? { ...current, artifacts: [...existing.values()] } : current;
        });
      }
      setLibraryVersion((v) => v + 1);
    }).catch(() => {}).finally(() => {
      artifactRefreshInflight.current.delete(sid);
    });
  }, [setCur]);

  const sessionApprovalOverride = cur.id ? cur.commandApproval : (draftCommandApproval ?? undefined);
  const effectiveCommandApproval = sessionApprovalOverride ?? settings.commandApproval;
  const pickCommandApproval = async (mode: CommandApprovalMode) => {
    if (isArchived) return;
    const nextOverride = permissionOverrideForPick(mode, settings.commandApproval);
    const sessionId = curRef.current.id;
    if (!sessionId) {
      setDraftCommandApproval(nextOverride);
      return;
    }
    const prevOverride = curRef.current.commandApproval;
    const applyLocal = (val: CommandApprovalMode | undefined) => {
      setCur((c) => (c.id === sessionId ? { ...c, commandApproval: val } : c));
      setSessions((l) => l.map((s) => (s.id === sessionId ? { ...s, commandApproval: val } : s)));
      const run = runs.current.get(sessionId);
      if (run) run.session = { ...run.session, commandApproval: val };
    };
    applyLocal(nextOverride ?? undefined);
    try {
      await api.setCommandApproval(sessionId, nextOverride);
    } catch (err) {
      applyLocal(prevOverride);
      if (viewKey.current === sessionId) setError(err instanceof Error ? err.message : "无法保存命令权限模式");
    }
  };

  // 仅依赖稳定的 syncSubagentTask 引用：useSubagentSession 每次渲染都会返回新包装对象，
  // 若把整个 subagentSession 放进 deps，会导致详情页轮询 useEffect 反复取消并死循环重拉。
  const syncSubagentTask = subagentSession.syncTask;
  const handleSyncSubagentTask = useCallback((record: import("../../../../subagent/subagent-recovery/src/ownership-claim").TaskRecord) => {
    syncSubagentTask(record);
    const sid = curRef.current.id;
    if (!sid || record.sessionId !== sid) return;
    const known = new Set(curRef.current.artifacts.map((a) => a.id));
    const hasMissingArtifact = Boolean(record.result?.artifactIds?.some((aid) => !known.has(aid)));
    const terminalWithOutputs = record.status !== "running" && record.status !== "queued" &&
      Boolean(record.result?.writtenPaths?.length || record.result?.artifactIds?.length) &&
      !syncedTerminalTasks.current.has(record.id);
    if (terminalWithOutputs) syncedTerminalTasks.current.add(record.id);
    if (hasMissingArtifact || terminalWithOutputs) refreshSessionArtifacts(sid);
  }, [syncSubagentTask, refreshSessionArtifacts]);

  // 流式运行推进或结束时触发一次温和刷新，及时同步项目内的独立工作线程。
  const prevStreaming = useRef(streaming);
  useEffect(() => {
    if (hasProjectThreads && prevStreaming.current && !streaming && cur.id) subagentSession.refresh();
    prevStreaming.current = streaming;
  }, [hasProjectThreads, streaming, cur.id, subagentSession.refresh]); // eslint-disable-line react-hooks/exhaustive-deps

  // 同一文件重复打开会复用页签，仍需重新读盘，特别是第一次点击早于写入完成时。
  const [fileOpenRevision, bumpFileOpenRevision] = useReducer((revision: number) => revision + 1, 0);
  const openView = useCallback((v: View, title?: string, turnId?: string) => {
    if (v.type === "file") bumpFileOpenRevision();
    const resolvedTitle = title ?? (v.type === "file"
      ? v.path.split("/").pop() || v.path
      : curRef.current.artifacts.find((a) => a.id === v.id)?.title ?? "产出物");
    const resolvedTurn = turnId ?? outputs.find((item) => (
      item.view.type === v.type && (v.type === "artifact" ? item.view.type === "artifact" && item.view.id === v.id : item.view.type === "file" && item.view.path === v.path)
    ))?.turnId;
    dispatchWorkbench({ type: "OPEN_TAB", tab: tabFromView(v, resolvedTitle, resolvedTurn) });
  }, [outputs]);

  const toggleWorkbench = useCallback((section: WorkbenchSection) => {
    if (!uiRef.current.rightOpen) setKeepLeft(false);
    if (section === "agents") dispatchWorkbench({ type: "OPEN_TAB", tab: singletonTab("agents") });
    else if (section === "outputs") dispatchWorkbench({ type: "OPEN_TAB", tab: singletonTab("outputs") });
    else dispatchWorkbench({ type: "OPEN_TAB", tab: singletonTab("changes") });
  }, [setKeepLeft]);

  // 按会话持久化右侧工作台状态（兼容旧版 { view, list } 字段）。
  useEffect(() => {
    if (!cur.id) return;
    const legacyView: View | null = activeTab?.kind === "artifact"
      ? { type: "artifact", id: activeTab.artifactId }
      : activeTab?.kind === "file"
        ? { type: "file", path: activeTab.path }
        : null;
    savePanels(cur.id, {
      view: legacyView,
      list: workbench.open && !legacyView,
      workbench: toPersistedWorkbench(workbench),
    });
  }, [cur.id, workbench, activeTab]);

  const activeProject = cur.projectId ? projects.find((p) => p.id === cur.projectId) : undefined;

  const sidebarProps = {
    // 当前对话有没有文件，直接用前端算好的 outputs（生成过程中就能实时出现图标）
    sessions: sessions.map((s) => (s.id === cur.id ? { ...s, hasFiles: outputs.length > 0 } : s)),
    sessionRunStatuses,
    currentId: page === "artifacts" ? undefined : loadingId ?? cur.id,
    viewingDetails: conversationView !== "chat",
    model,
    userName: settings.name,
    modKey,
    groups,
    onGroupsChange: changeGroups,
    onOpenSettings: setSettingsTab,
    onNew: () => newChat(),
    onOpen: (id: string, view?: ConversationView) => void open(id, undefined, undefined, view),
    artifactsActive: page === "artifacts",
    onOpenArtifacts: () => {
      setKeepLeft(false);
      setPeek(false);
      setPage("artifacts");
    },
    projects,
    onNewProject: () => setProjectModal("new"),
    onEditProject: (p: Project) => setProjectModal(p),
    onDeleteProject: (id: string) => void deleteProject(id),
    onOpenProject: openProject,
    activeProjectId: page === "chat" ? cur.projectId : undefined,
    onMoveToProject: (sid: string, pid: string | null) => void moveToProject(sid, pid),
    onDelete: remove,
    onRename: rename,
    onArchive: (target: "session" | "project", id: string, archived: boolean) => void archive(target, id, archived),
    onAgentLog: (sessionId?: string) => setLogView({ sessionId }),
  };

  const content = (
    <div
      className={`app ${showLeft ? "left-open" : ""} ${rightOpen ? "right-open" : ""} ${resizing ? "resizing" : ""}`}
      style={{
        "--side-w": `${displayedSidebarWidth}px`,
        "--chat-thread-target": `${chatThreadTarget}px`,
        "--chat-composer-target": `${chatComposerTarget}px`,
        "--canvas-w": `${rightWidth}px`,
      } as React.CSSProperties}
    >
      {sideDrawerOpen && (
        <div
          className="side-drawer-scrim"
          aria-hidden="true"
          onClick={() => {
            setLeftOpen(false);
            setKeepLeft(false);
          }}
        />
      )}
      {showLeft ? (
        <Sidebar {...sidebarProps} resizeHandle={<div {...sidebarHandleProps} />} onCollapse={() => { setLeftOpen(false); setKeepLeft(false); }} />
      ) : (
        <>
          {/* 收起后：左边缘一条看不见的感应区，鼠标碰到就弹出悬浮左栏 */}
          <div className="side-edge" onMouseEnter={showPeek} />
          {peek && <Sidebar {...sidebarProps} floating onCollapse={expandLeft} onMouseEnter={showPeek} onMouseLeave={hidePeek} />}
        </>
      )}
      {page === "artifacts" ? (
        <ArtifactsPage
          projects={projects}
          libraryVersion={libraryVersion}
          leftOpen={showLeft}
          modKey={modKey}
          onToggleLeft={expandLeft}
          onOpen={(sid, aid, file) => void open(sid, aid, file)}
          onOpenApp={openAppTab}
          onCreate={(text) => {
            // 产出物页顶部的“新建”卡片：开一个新对话，输入框预填开头，光标放到末尾（newChat 先清空草稿，这里再填）
            newChat();
            setDraft(text);
            setTimeout(() => {
              const el = inputRef.current;
              if (el) (el.focus(), el.setSelectionRange(text.length, text.length));
            }, 30);
          }}
        />
      ) : (
        <ChatPane
          conversationView={conversationView}
          traceScopeVersion={traceScopeVersion}
          onConversationView={setConversationView}
          title={cur.title}
          subagentThreads={projectThreads}
          isProject={hasProjectThreads}
          onOpenSubagent={hasProjectThreads ? openSubagent : undefined}
          onOpenAgentsPanel={hasProjectThreads ? () => openModule("agents") : undefined}
          projectName={activeProject?.name}
          projectIcon={activeProject?.icon}
          onProjectIcon={activeProject ? (icon: string) => setProjectIcon(activeProject.id, icon) : undefined}
          onRename={cur.id && !activeProject ? (t: string) => rename(cur.id, t) : undefined}
          messages={cur.messages}
          artifacts={cur.artifacts}
          outputs={outputs}
          onOpenView={(v) => openView(v)}
          running={running}
          streaming={streaming}
          archived={isArchived}
          error={error}
          draft={draft}
          setDraft={setDraft}
          inputRef={inputRef}
          leftOpen={showLeft}
          rightOpen={rightOpen}
          viewOpen={rightOpen}
          extraApprovals={extraApprovals}
          onApprovalResolved={subagentSession.refresh}
          scrollToTurn={scrollToTurn}
          sendKey={settings.sendKey}
          permissionSelector={
            <PermissionPicker
              scope="conversation"
              value={effectiveCommandApproval}
              inherited={settings.commandApproval}
              disabled={isArchived}
              onChange={(mode) => void pickCommandApproval(mode)}
            />
          }
          modelSelector={
            <ModelSelector
              settings={chatSettings}
              onPickModel={(value) => void pickModel(value, value === settings.currentModel ? settings.reasoningEffort : "default")}
              onPickEffort={(effort) => void pickModel(selection.model, effort)}
              modelDisabled={isArchived || modelBusyIds.includes(cur.id) || (streaming && !runId)}
              streaming={streaming}
              onManage={() => setSettingsTab("model")}
            />
          }
          contextStatus={
            <ContextRing
              settings={chatSettings}
              messages={cur.messages}
              systemTokens={fixedTokens.system}
              toolsTokens={fixedTokens.tools}
              onUsage={() => setSettingsTab("usage")}
            />
          }
          composerMenu={{
            onOpenWorkspace: () => dispatchWorkbench({ type: "SET_QUICK_OPEN", open: true }),
            onOpenSettings: setSettingsTab,
          }}
          modKey={modKey}
          onSend={() => void sendDraft()}
          queue={queue?.sessionId === cur.id ? queue.items : []}
          queueReady={!!runId}
          queueBusy={queueBusyIds.includes(cur.id)}
          onSteer={(id) => { if (runId) void updateQueue({ action: "steer", runId, id }); }}
          onRemoveQueued={(id) => void updateQueue({ action: "remove", id })}
          onContinueQueue={(id) => void start("", undefined, id)}
          attachments={attachments}
          onAttach={attach}
          onRemoveAttachment={(k) => setAttachments((l) => l.filter((a) => a.key !== k))}
          onAnswer={(t) => void start(t)}
          onResend={(id, t) => void resend(id, t)}
          sessionId={cur.id}
          traceSessions={sessions}
          traceProjects={projects}
          loading={!!loadingId}
          onStop={stop}
          onOpenArtifact={(id) => openView({ type: "artifact", id })}
          onOpenFile={(path) => openView({ type: "file", path })}
          onToggleLeft={expandLeft}
          onToggleRight={() => toggleWorkbench("outputs")}
          dockControl={(() => {
            const alertCount = hasProjectThreads ? subagentSession.pendingApprovals.length : 0;
            const badgeCount = alertCount || sessionContext.changes.files.length || outputs.length || (hasProjectThreads ? subagentSession.activeCount : 0);
            return (
              <div className="dock-strip" role="group" aria-label="右侧工作台">
                <div className="out-wrap">
                  <button
                    type="button"
                    data-context-popover-trigger="1"
                    className={`icon-btn dock-icon-btn ${contextPopoverOpen ? "on" : ""} ${alertCount > 0 ? "has-alert" : ""}`}
                    title="会话模块与内容"
                    aria-label="会话模块与内容"
                    aria-expanded={contextPopoverOpen}
                    onClick={() => setContextPopoverOpen((open) => !open)}
                  >
                    <IDocOutline width={15} height={15} aria-hidden />
                    {alertCount > 0 ? (
                      <span className="dock-alert-dot" aria-label={`${alertCount} 项待审批`}>{alertCount}</span>
                    ) : badgeCount > 0 ? (
                      <span className="dock-num">{badgeCount}</span>
                    ) : null}
                  </button>
                  <ContextPopover
                    open={contextPopoverOpen}
                    sessionId={cur.id}
                    context={sessionContext}
                    outputs={outputs}
                    threads={projectThreads}
                    threadsEnabled={hasProjectThreads}
                    onOpenChanges={() => openModule("changes")}
                    onOpenFiles={() => openModule("files")}
                    onOpenSources={() => openModule("sources")}
                    onOpenOutputs={() => openModule("outputs")}
                    onOpenTerminal={openTerminal}
                    onOpenAgents={() => openModule("agents")}
                    onOpenSubagent={openSubagent}
                    onOpenBrowser={openBrowserUrl}
                    onOpenPlugins={() => setSettingsTab("skills")}
                    onOpenNewTab={() => dispatchWorkbench({ type: "OPEN_NEW_TAB" })}
                    onClose={() => setContextPopoverOpen(false)}
                  />
                </div>
                {!rightOpen && (
                  <button
                    type="button"
                    className="icon-btn dock-icon-btn"
                    title={`打开右侧工作台 ${modKey}\\`}
                    aria-label="打开右侧工作台"
                    onClick={() => {
                      setContextPopoverOpen(false);
                      dispatchWorkbench({ type: "OPEN_BROWSER_PANE" });
                    }}
                  >
                    <IPanelRight width={15} height={15} aria-hidden />
                  </button>
                )}
              </div>
            );
          })()}
          userName={settings.name !== DEFAULT_SETTINGS.name ? settings.name : user}
          onDismissError={() => setError(null)}
        />
      )}
      {rightDrawerOpen && (
        <div className="task-drawer-scrim" aria-hidden="true" onClick={() => dispatchWorkbench({ type: "CLOSE_WORKBENCH" })} />
      )}
      <FileWorkspace onSaved={bumpFileOpenRevision} archived={isArchived} onQuote={(quote) => {
        setDraft((value) => (value ? value + "\n\n" : "") + quote + "\n");
        if (rightDrawerOpen) dispatchWorkbench({ type: "CLOSE_WORKBENCH" });
        else if (workbench.maximized) dispatchWorkbench({ type: "TOGGLE_MAXIMIZE" });
        requestAnimationFrame(() => inputRef.current?.focus());
      }}>
      {rightOpen && (
        <div className="right">
          <div className="resize-handle" onPointerDown={startResize} onDoubleClick={() => saveViewW(null)} title="拖动调整宽度，双击恢复" />
          <RightWorkbench
            state={workbench}
            sessionId={cur.id}
            fileSessionId={cur.id || draftFileSession}
            ensureSession={ensureSession}
            context={sessionContext}
            messages={cur.messages}
            artifacts={cur.artifacts}
            outputs={outputs}
            used={used}
            archived={isArchived}
            multiAgent={multiAgent}
            threadsEnabled={hasProjectThreads}
            refreshKey={`${fileOpenRevision}:${cur.messages.length}:${attachments.filter((item) => item.path).length}:${threadFileRevision}`}
            sendKey={settings.sendKey}
            modKey={modKey}
            settings={settings}
            chatSettings={chatSettings}
            sessionCommandApproval={sessionApprovalOverride}
            onUpdateSubagentModel={(next) => {
              const prev = settings.subagentModels ?? {};
              const updated = next ? { ...prev, default: next } : (() => {
                const { default: _removed, ...rest } = prev;
                return Object.keys(rest).length ? rest : undefined;
              })();
              setSettings((s) => ({ ...s, subagentModels: updated }));
              void api.saveSettings({ subagentModels: updated }).then((saved) => setSettings(saved)).catch(() => {});
            }}
            onManageModels={() => setSettingsTab("model")}
            composerMenu={{
              onOpenWorkspace: () => dispatchWorkbench({ type: "SET_QUICK_OPEN", open: true, fromSubagent: true }),
              onOpenSettings: setSettingsTab,
            }}
            subagents={{
              threads: projectThreads,
              loading: subagentSession.loading,
              loadingOlder: subagentSession.loadingOlder,
              hasMore: subagentSession.hasMore,
              error: subagentSession.error,
              activeCount: hasProjectThreads ? subagentSession.activeCount : 0,
              approvalCount: hasProjectThreads ? subagentSession.pendingApprovals.length : 0,
              refresh: subagentSession.refresh,
              loadOlder: () => void subagentSession.loadOlder(),
              syncTask: handleSyncSubagentTask,
            }}
            onNewTab={() => dispatchWorkbench({ type: "OPEN_NEW_TAB" })}
            onSelectTab={(tabId) => dispatchWorkbench({ type: "SELECT_TAB", tabId })}
            onCloseTab={(tabId) => dispatchWorkbench({ type: "CLOSE_TAB", tabId })}
            onUpdateTab={(tabId, patch) => dispatchWorkbench({ type: "UPDATE_TAB", tabId, patch })}
            onOpenModule={openModule}
            onOpenView={openView}
            onOpenSubagent={openSubagent}
            onNewSubagent={() => { if (hasProjectThreads) dispatchWorkbench({ type: "OPEN_TAB", tab: createDraftSubagentTab() }); }}
            onOpenBrowser={openBrowserUrl}
            onSearchWeb={openBrowserSearch}
            onLinkedViewChange={(tabId, view) => dispatchWorkbench({ type: "SET_LINKED_VIEW", tabId, view })}
            onUpdateTabCache={(tabId, patch) => dispatchWorkbench({ type: "UPDATE_TAB_CACHE", tabId, patch })}
            onToggleMaximize={() => dispatchWorkbench({ type: "TOGGLE_MAXIMIZE" })}
            onLocateTurn={locateTurn}
            onAttach={!isArchived ? triggerAttach : undefined}
            onClose={() => dispatchWorkbench({ type: "CLOSE_WORKBENCH" })}
          />
        </div>
      )}
      </FileWorkspace>
      <QuickOpenModal
        open={!!workbench.quickOpen}
        fileSessionId={cur.id || draftFileSession}
        outputs={outputs}
        used={used}
        threads={projectThreads}
        threadsEnabled={hasProjectThreads}
        onOpenView={typeof workbench.quickOpen === "object" && workbench.quickOpen.subagentTabId === activeTab?.id
          ? (view) => dispatchWorkbench({ type: "SET_LINKED_VIEW", tabId: activeTab.id, view })
          : openView}
        onOpenSubagent={openSubagent}
        onOpenSection={(section) => {
          if (section === "agents") openModule("agents");
          else if (section === "activity") openModule("changes");
          else openModule("outputs");
        }}
        onClose={() => dispatchWorkbench({ type: "SET_QUICK_OPEN", open: false })}
      />
      {logView && <AgentLogModal key={logView.sessionId ?? "all"} sessionId={logView.sessionId} onClose={() => setLogView(null)} />}
      {projectModal && (
        <ProjectModal
          project={projectModal === "new" ? undefined : projectModal}
          onSave={saveProject}
          onDelete={projectModal !== "new" ? async () => { await deleteProject(projectModal.id); setProjectModal(null); } : undefined}
          onClose={() => setProjectModal(null)}
        />
      )}
      <SkillToast runEnd={runEnd} onOpen={() => setSettingsTab("skills")} />
      {settingsTab && (
        <SettingsModal
          tab={settingsTab}
          user={user}
          settings={settings}
          tools={tools}
          modKey={modKey}
          onTab={setSettingsTab}
          onChange={setSettings}
          onClose={closeSettings}
        />
      )}
    </div>
  );
  return <LiveStoreContext.Provider value={runView?.live ?? emptyLiveStore}>{content}</LiveStoreContext.Provider>;
}
