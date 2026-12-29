import type { View } from "../../../../protocol/src/lib/outputs";
import type { WorkspaceAppSummary } from "../../../../protocol/src/workspace-app";
import { searchTabTitle } from "./browser-search";

export type WorkbenchSection = "outputs" | "agents" | "activity";
export type CanvasMode = "preview" | "source" | "diff";
export type SubagentDetailTab = "chat" | "contract" | "changes";

export type WorkbenchSubagentRef = { id: string; name: string };

/**
 * 浏览器隐喻下的同构标签页判别联合：
 * - 单例模块：changes / files / sources / outputs / agents / terminal（默认）
 * - 多实例页签：newtab / browser / file / artifact / app / subagent
 */
export type WorkbenchTab =
  | { id: string; kind: "newtab"; title: string }
  | { id: string; kind: "changes"; title: string; selectedPath?: string }
  | { id: string; kind: "files"; title: string }
  | { id: string; kind: "sources"; title: string }
  | { id: string; kind: "outputs"; title: string }
  | { id: string; kind: "terminal"; title: string; terminalId?: string }
  | { id: string; kind: "browser"; title: string; url: string; searchQuery?: string }
  | { id: string; kind: "agents"; title: string }
  | { id: string; kind: "artifact"; artifactId: string; title: string; source?: boolean; turnId?: string }
  | { id: string; kind: "file"; path: string; title: string; source?: boolean; turnId?: string }
  | { id: string; kind: "app"; app: WorkspaceAppSummary; title: string }
  | { id: string; kind: "subagent"; task: WorkbenchSubagentRef; title: string; linkedView?: View | null };

export interface TabViewCache {
  canvasMode?: CanvasMode;
  treeOpen?: boolean;
  detailTab?: SubagentDetailTab;
}

export interface NavEntry {
  section: WorkbenchSection;
  activeTabId: string | null;
}

export interface RightWorkbenchState {
  open: boolean;
  maximized: boolean;
  activeSection: WorkbenchSection;
  tabs: WorkbenchTab[];
  activeTabId: string | null;
  navStack: NavEntry[];
  /** false 为关闭，true 为普通打开。子对话选文件时保留来源页签，避免切走并卸载草稿。 */
  quickOpen: boolean | { subagentTabId: string };
  tabCache: Record<string, TabViewCache>;
}

/** 仅持久化恢复工作区所需的结构字段，临时导航栈与搜索弹窗不入 localStorage。 */
export interface PersistedWorkbench {
  open: boolean;
  maximized?: boolean;
  activeSection: WorkbenchSection;
  tabs: WorkbenchTab[];
  activeTabId: string | null;
}

const MAX_TABS = 12;
const MAX_NAV = 20;
let seqCounter = 0;

export const tabIdForView = (view: View): string =>
  view.type === "artifact" ? `artifact:${view.id}` : `file:${view.path}`;

export const tabIdForApp = (appId: string): string => `app:${appId}`;

export const tabIdForSubagent = (taskId: string): string => `subagent:${taskId}`;

export const createNewTab = (id = `newtab:${Date.now()}:${++seqCounter}`): WorkbenchTab => ({
  id,
  kind: "newtab",
  title: "新标签页",
});

/** 创建尚未落库的草稿线程页签（仅项目内可用），发送首条消息后通过 UPDATE_TAB 晋升为真实线程页签。 */
export const createDraftSubagentTab = (id = `subagent:draft:${Date.now()}:${++seqCounter}`): WorkbenchTab => ({
  id,
  kind: "subagent",
  task: { id: "", name: "新线程" },
  title: "新线程",
});

export function createBrowserTab(url: string, id = `browser:${Date.now()}:${++seqCounter}`): WorkbenchTab {
  let title = "浏览器";
  try {
    if (url.trim()) {
      const parsed = new URL(url);
      title = parsed.host || url;
    }
  } catch {
    if (url.trim()) title = url.slice(0, 32);
  }
  return { id, kind: "browser", url, title };
}

/** 新建页原位进入搜索，真实网页和后退历史由当前右栏的临时浏览器维护。 */
export function createBrowserSearchTab(query: string, id = `browser:${Date.now()}:${++seqCounter}`): WorkbenchTab {
  const trimmed = String(query ?? "").trim();
  return { id, kind: "browser", url: "", searchQuery: trimmed, title: searchTabTitle(trimmed) };
}

export function singletonTab(kind: "changes" | "files" | "sources" | "outputs" | "terminal" | "agents"): WorkbenchTab {
  switch (kind) {
    case "changes": return { id: "changes", kind: "changes", title: "变更" };
    case "files": return { id: "files", kind: "files", title: "文件" };
    case "sources": return { id: "sources", kind: "sources", title: "引用源" };
    case "outputs": return { id: "outputs", kind: "outputs", title: "产出物" };
    case "terminal": return { id: "terminal", kind: "terminal", title: "终端" };
    case "agents": return { id: "agents", kind: "agents", title: "线程" };
  }
}

export function tabFromView(view: View, title: string, turnId?: string): WorkbenchTab {
  if (view.type === "artifact") {
    return { id: tabIdForView(view), kind: "artifact", artifactId: view.id, title, source: view.source, turnId };
  }
  return { id: tabIdForView(view), kind: "file", path: view.path, title, source: view.source, turnId };
}

export function initialWorkbenchState(): RightWorkbenchState {
  return {
    open: false,
    maximized: false,
    activeSection: "outputs",
    tabs: [],
    activeTabId: null,
    navStack: [],
    quickOpen: false,
    tabCache: {},
  };
}

export type WorkbenchAction =
  | { type: "TOGGLE_SECTION"; section: WorkbenchSection }
  | { type: "OPEN_SECTION"; section: WorkbenchSection }
  | { type: "OPEN_BROWSER_PANE" }
  | { type: "OPEN_NEW_TAB"; tabId?: string }
  | { type: "OPEN_TAB"; tab: WorkbenchTab; pushNav?: boolean; replaceNewTab?: boolean }
  | { type: "UPDATE_TAB"; tabId: string; patch: Partial<WorkbenchTab> }
  | { type: "SELECT_TAB"; tabId: string }
  | { type: "CLOSE_TAB"; tabId: string }
  | { type: "SET_LINKED_VIEW"; tabId: string; view: View | null }
  | { type: "UPDATE_TAB_CACHE"; tabId: string; patch: Partial<TabViewCache> }
  | { type: "TOGGLE_MAXIMIZE" }
  | { type: "GO_BACK" }
  | { type: "CLOSE_WORKBENCH" }
  | { type: "SET_QUICK_OPEN"; open: boolean; fromSubagent?: boolean }
  | { type: "RESTORE_SESSION"; persisted?: PersistedWorkbench; legacy?: { view: View | null; list: boolean }; validArtifactIds?: ReadonlySet<string>; resolveTitle?: (view: View) => string; allowThreads?: boolean }
  | { type: "PURGE_THREAD_TABS" }
  | { type: "RESET_SESSION" };

function sectionForTab(tab: WorkbenchTab): WorkbenchSection {
  return tab.kind === "subagent" || tab.kind === "agents" ? "agents" : "outputs";
}

function pushNavEntry(stack: NavEntry[], entry: NavEntry): NavEntry[] {
  const top = stack[stack.length - 1];
  if (top && top.section === entry.section && top.activeTabId === entry.activeTabId) return stack;
  const next = [...stack, entry];
  return next.length > MAX_NAV ? next.slice(next.length - MAX_NAV) : next;
}

/** 限制常驻页签数量：超出上限时优先淘汰最早的非当前页签，保留当前编辑上下文。 */
function upsertTab(tabs: WorkbenchTab[], tab: WorkbenchTab, tabCache: Record<string, TabViewCache>, replaceId?: string) {
  const existingIndex = tabs.findIndex((item) => item.id === tab.id);
  if (existingIndex >= 0) {
    const prev = tabs[existingIndex];
    const merged: WorkbenchTab = prev.kind === "subagent" && tab.kind === "subagent"
      ? { ...prev, ...tab, linkedView: tab.linkedView !== undefined ? tab.linkedView : prev.linkedView }
      : { ...prev, ...tab } as WorkbenchTab;
    let nextTabs = tabs.slice();
    nextTabs[existingIndex] = merged;
    let nextCache = tabCache;
    // 从空白新标签页跳转到已存在页签时，顺带清除那个空白新标签页，避免垃圾页堆积。
    if (replaceId && replaceId !== tab.id) {
      nextTabs = nextTabs.filter((item) => item.id !== replaceId);
      nextCache = { ...tabCache };
      delete nextCache[replaceId];
    }
    return { tabs: nextTabs, tabCache: nextCache };
  }

  let nextTabs = tabs.slice();
  const nextCache = { ...tabCache };
  if (replaceId) {
    const replaceIdx = nextTabs.findIndex((item) => item.id === replaceId);
    if (replaceIdx >= 0) {
      nextTabs[replaceIdx] = tab;
      delete nextCache[replaceId];
      return { tabs: nextTabs, tabCache: nextCache };
    }
  }

  nextTabs.push(tab);
  while (nextTabs.length > MAX_TABS) {
    const dropIndex = nextTabs.findIndex((item) => item.id !== tab.id);
    if (dropIndex < 0) break;
    const [dropped] = nextTabs.splice(dropIndex, 1);
    delete nextCache[dropped.id];
  }
  return { tabs: nextTabs, tabCache: nextCache };
}

/** 浏览器式右侧工作台 FSM：统一管理多页签实例、In-place New Tab 替换、最大化、导航栈与联动分屏。 */
export function workbenchReducer(state: RightWorkbenchState, action: WorkbenchAction): RightWorkbenchState {
  switch (action.type) {
    case "OPEN_BROWSER_PANE": {
      if (state.tabs.length > 0) {
        const activeTabId = state.activeTabId && state.tabs.some((t) => t.id === state.activeTabId)
          ? state.activeTabId
          : state.tabs[state.tabs.length - 1].id;
        return { ...state, open: true, activeTabId, quickOpen: false };
      }
      const tab = createNewTab();
      return { ...state, open: true, tabs: [tab], activeTabId: tab.id, activeSection: "outputs", quickOpen: false };
    }
    case "OPEN_NEW_TAB": {
      const tab = createNewTab(action.tabId);
      const { tabs, tabCache } = upsertTab(state.tabs, tab, state.tabCache);
      const navStack = state.open && state.activeTabId !== null
        ? pushNavEntry(state.navStack, { section: state.activeSection, activeTabId: state.activeTabId })
        : state.navStack;
      return { ...state, open: true, tabs, activeTabId: tab.id, navStack, quickOpen: false, tabCache };
    }
    case "TOGGLE_SECTION": {
      if (state.open && state.activeSection === action.section && state.activeTabId === null) {
        return { ...state, open: false, maximized: false, quickOpen: false };
      }
      const navStack = state.open && state.activeTabId !== null
        ? pushNavEntry(state.navStack, { section: state.activeSection, activeTabId: state.activeTabId })
        : state.navStack;
      return { ...state, open: true, activeSection: action.section, activeTabId: null, navStack, quickOpen: false };
    }
    case "OPEN_SECTION": {
      const navStack = state.open && (state.activeTabId !== null || state.activeSection !== action.section)
        ? pushNavEntry(state.navStack, { section: state.activeSection, activeTabId: state.activeTabId })
        : state.navStack;
      return { ...state, open: true, activeSection: action.section, activeTabId: null, navStack, quickOpen: false };
    }
    case "OPEN_TAB": {
      const currentTab = state.tabs.find((item) => item.id === state.activeTabId);
      const replaceId = action.replaceNewTab !== false && currentTab?.kind === "newtab" && action.tab.kind !== "newtab"
        ? currentTab.id
        : undefined;
      const { tabs, tabCache } = upsertTab(state.tabs, action.tab, state.tabCache, replaceId);
      // 在预览中切换文件或点击上级目录时，让新页签继续显示文件树。
      const carryTree = action.tab.kind === "file" && currentTab && state.tabCache[currentTab.id]?.treeOpen
        && tabCache[action.tab.id]?.treeOpen === undefined;
      const shouldPush = action.pushNav !== false && !replaceId && state.open && state.activeTabId !== action.tab.id;
      const navStack = shouldPush
        ? pushNavEntry(state.navStack, { section: state.activeSection, activeTabId: state.activeTabId })
        : state.navStack;
      return {
        ...state,
        open: true,
        activeSection: sectionForTab(action.tab),
        tabs,
        activeTabId: action.tab.id,
        navStack: replaceId ? state.navStack.filter((e) => e.activeTabId !== replaceId) : navStack,
        quickOpen: false,
        tabCache: carryTree ? { ...tabCache, [action.tab.id]: { ...tabCache[action.tab.id], treeOpen: true } } : tabCache,
      };
    }
    case "UPDATE_TAB": {
      const index = state.tabs.findIndex((item) => item.id === action.tabId);
      if (index < 0) return state;
      const updated = { ...state.tabs[index], ...action.patch } as WorkbenchTab;
      // 草稿子 Agent 发送首条消息后晋升为真实 ID 时，同步迁移 activeTabId/tabCache/navStack 并去重。
      if (updated.id !== action.tabId) {
        const tabs = state.tabs
          .filter((item, i) => i === index || item.id !== updated.id)
          .map((item) => (item.id === action.tabId ? updated : item));
        const tabCache = { ...state.tabCache };
        if (tabCache[action.tabId]) {
          tabCache[updated.id] = tabCache[action.tabId];
          delete tabCache[action.tabId];
        }
        const navStack = state.navStack.map((entry) => (
          entry.activeTabId === action.tabId ? { ...entry, activeTabId: updated.id } : entry
        ));
        return {
          ...state,
          tabs,
          tabCache,
          navStack,
          activeTabId: state.activeTabId === action.tabId ? updated.id : state.activeTabId,
        };
      }
      const tabs = state.tabs.slice();
      tabs[index] = updated;
      return { ...state, tabs };
    }
    case "SELECT_TAB": {
      const target = state.tabs.find((item) => item.id === action.tabId);
      if (!target) return state;
      const navStack = state.open && state.activeTabId !== target.id
        ? pushNavEntry(state.navStack, { section: state.activeSection, activeTabId: state.activeTabId })
        : state.navStack;
      return {
        ...state,
        open: true,
        activeSection: sectionForTab(target),
        activeTabId: target.id,
        navStack,
        quickOpen: false,
      };
    }
    case "CLOSE_TAB": {
      const index = state.tabs.findIndex((item) => item.id === action.tabId);
      if (index < 0) return state;
      const tabs = state.tabs.filter((item) => item.id !== action.tabId);
      const tabCache = { ...state.tabCache };
      delete tabCache[action.tabId];
      const navStack = state.navStack.filter((entry) => entry.activeTabId !== action.tabId);
      if (state.activeTabId !== action.tabId) {
        return { ...state, tabs, tabCache, navStack };
      }
      if (tabs.length === 0) {
        return { ...state, open: false, maximized: false, tabs: [], tabCache, navStack: [], activeTabId: null };
      }
      const neighbor = tabs[index] ?? tabs[index - 1] ?? null;
      return {
        ...state,
        tabs,
        tabCache,
        navStack,
        activeTabId: neighbor ? neighbor.id : null,
        activeSection: neighbor ? sectionForTab(neighbor) : state.activeSection,
      };
    }
    case "SET_LINKED_VIEW": {
      const index = state.tabs.findIndex((item) => item.id === action.tabId && item.kind === "subagent");
      if (index < 0) return state;
      const target = state.tabs[index];
      if (target.kind !== "subagent") return state;
      const tabs = state.tabs.slice();
      tabs[index] = { ...target, linkedView: action.view };
      return { ...state, tabs };
    }
    case "UPDATE_TAB_CACHE": {
      const prev = state.tabCache[action.tabId] ?? {};
      return { ...state, tabCache: { ...state.tabCache, [action.tabId]: { ...prev, ...action.patch } } };
    }
    case "TOGGLE_MAXIMIZE":
      return { ...state, maximized: !state.maximized };
    case "GO_BACK": {
      const active = state.tabs.find((item) => item.id === state.activeTabId);
      if (active?.kind === "subagent" && active.linkedView) {
        return workbenchReducer(state, { type: "SET_LINKED_VIEW", tabId: active.id, view: null });
      }
      const validIds = new Set(state.tabs.map((item) => item.id));
      const nextStack = state.navStack.slice();
      while (nextStack.length) {
        const prev = nextStack.pop()!;
        const exists = prev.activeTabId === null || validIds.has(prev.activeTabId);
        const different = prev.activeTabId !== state.activeTabId || prev.section !== state.activeSection;
        if (exists && different) {
          return { ...state, activeSection: prev.section, activeTabId: prev.activeTabId, navStack: nextStack, quickOpen: false };
        }
      }
      if (state.activeTabId !== null) {
        return { ...state, activeTabId: null, navStack: [], quickOpen: false };
      }
      return { ...state, open: false, maximized: false, navStack: [], quickOpen: false };
    }
    case "CLOSE_WORKBENCH":
      return { ...state, open: false, maximized: false, quickOpen: false };
    case "SET_QUICK_OPEN": {
      const owner = action.open && action.fromSubagent && state.tabs.find(tab => tab.id === state.activeTabId && tab.kind === "subagent");
      return { ...state, quickOpen: owner ? { subagentTabId: owner.id } : action.open };
    }
    case "PURGE_THREAD_TABS": {
      const tabs = state.tabs.filter((tab) => tab.kind !== "agents" && tab.kind !== "subagent");
      if (tabs.length === state.tabs.length && state.activeSection !== "agents") return state;
      const tabCache = { ...state.tabCache };
      for (const tab of state.tabs) {
        if (tab.kind === "agents" || tab.kind === "subagent") delete tabCache[tab.id];
      }
      const validIds = new Set(tabs.map((tab) => tab.id));
      const navStack = state.navStack.filter((entry) => entry.section !== "agents" && (entry.activeTabId === null || validIds.has(entry.activeTabId)));
      const activeTabId = state.activeTabId && validIds.has(state.activeTabId)
        ? state.activeTabId
        : (tabs.length ? tabs[tabs.length - 1].id : null);
      return {
        ...state,
        open: state.open && tabs.length > 0,
        maximized: state.open && tabs.length > 0 ? state.maximized : false,
        activeSection: state.activeSection === "agents" ? "outputs" : state.activeSection,
        tabs,
        activeTabId,
        navStack,
        quickOpen: typeof state.quickOpen === "object" && !validIds.has(state.quickOpen.subagentTabId) ? false : state.quickOpen,
        tabCache,
      };
    }
    case "RESTORE_SESSION": {
      const valid = action.validArtifactIds;
      const allowThreads = action.allowThreads !== false;
      if (action.persisted) {
        const tabs = action.persisted.tabs
          .filter((tab) => tab.kind !== "artifact" || !valid || valid.has(tab.artifactId))
          .filter((tab) => allowThreads || (tab.kind !== "agents" && tab.kind !== "subagent"))
          .slice(-MAX_TABS);
        const validTabIds = new Set(tabs.map((tab) => tab.id));
        const activeTabId = action.persisted.activeTabId && validTabIds.has(action.persisted.activeTabId)
          ? action.persisted.activeTabId
          : (tabs.length ? tabs[tabs.length - 1].id : null);
        const rawSection = action.persisted.activeSection ?? "outputs";
        return {
          open: Boolean(action.persisted.open && (tabs.length > 0 || activeTabId !== null)),
          maximized: Boolean(action.persisted.maximized),
          activeSection: !allowThreads && rawSection === "agents" ? "outputs" : rawSection,
          tabs,
          activeTabId,
          navStack: [],
          quickOpen: false,
          tabCache: {},
        };
      }
      const legacy = action.legacy;
      if (legacy?.view && (legacy.view.type === "file" || !valid || valid.has(legacy.view.id))) {
        const title = action.resolveTitle?.(legacy.view)
          ?? (legacy.view.type === "file" ? legacy.view.path.split("/").pop() || legacy.view.path : "产出物");
        const tab = tabFromView(legacy.view, title);
        return {
          open: true,
          maximized: false,
          activeSection: "outputs",
          tabs: [tab],
          activeTabId: tab.id,
          navStack: [],
          quickOpen: false,
          tabCache: {},
        };
      }
      if (legacy?.list) {
        const tab = singletonTab("outputs");
        return { ...initialWorkbenchState(), open: true, tabs: [tab], activeTabId: tab.id, activeSection: "outputs" };
      }
      return initialWorkbenchState();
    }
    case "RESET_SESSION":
      return initialWorkbenchState();
  }
}

export function toPersistedWorkbench(state: RightWorkbenchState): PersistedWorkbench {
  return {
    open: state.open,
    maximized: state.maximized,
    activeSection: state.activeSection,
    tabs: state.tabs.map((tab) => tab.kind === "subagent" ? { ...tab, linkedView: null } : tab),
    activeTabId: state.activeTabId,
  };
}

/** 计算 Canvas 正交三态（预览 / 完整源码 / 改动）及安全回退后的当前激活模式。 */
export function resolveCanvasModes(params: {
  canPreview: boolean;
  hasSource: boolean;
  hasDiff: boolean;
  requested?: CanvasMode;
  preferred?: CanvasMode;
}): { modes: CanvasMode[]; active: CanvasMode } {
  const modes: CanvasMode[] = [];
  if (params.canPreview) modes.push("preview");
  if (params.hasSource || !params.canPreview) modes.push("source");
  if (params.hasDiff) modes.push("diff");
  if (!modes.length) modes.push("source");
  if (params.requested && modes.includes(params.requested)) return { modes, active: params.requested };
  if (params.preferred && modes.includes(params.preferred)) return { modes, active: params.preferred };
  return { modes, active: modes[0] };
}
