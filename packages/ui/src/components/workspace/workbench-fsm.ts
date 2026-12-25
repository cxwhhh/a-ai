import type { View } from "../../../../protocol/src/lib/outputs";
import type { WorkspaceAppSummary } from "../../../../protocol/src/workspace-app";

export type WorkbenchSection = "outputs" | "agents" | "activity";
export type CanvasMode = "preview" | "source" | "diff";
export type SubagentDetailTab = "chat" | "contract" | "changes";

export type WorkbenchSubagentRef = { id: string; name: string };

export type WorkbenchTab =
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
  activeSection: WorkbenchSection;
  tabs: WorkbenchTab[];
  activeTabId: string | null;
  navStack: NavEntry[];
  quickOpen: boolean;
  tabCache: Record<string, TabViewCache>;
}

/** 仅持久化恢复工作区所需的结构字段，临时导航栈与搜索弹窗不入 localStorage。 */
export interface PersistedWorkbench {
  open: boolean;
  activeSection: WorkbenchSection;
  tabs: WorkbenchTab[];
  activeTabId: string | null;
}

const MAX_TABS = 12;
const MAX_NAV = 20;

export const tabIdForView = (view: View): string =>
  view.type === "artifact" ? `artifact:${view.id}` : `file:${view.path}`;

export const tabIdForApp = (appId: string): string => `app:${appId}`;

export const tabIdForSubagent = (taskId: string): string => `subagent:${taskId}`;

export function tabFromView(view: View, title: string, turnId?: string): WorkbenchTab {
  if (view.type === "artifact") {
    return { id: tabIdForView(view), kind: "artifact", artifactId: view.id, title, source: view.source, turnId };
  }
  return { id: tabIdForView(view), kind: "file", path: view.path, title, source: view.source, turnId };
}

export function initialWorkbenchState(): RightWorkbenchState {
  return {
    open: false,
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
  | { type: "OPEN_TAB"; tab: WorkbenchTab; pushNav?: boolean }
  | { type: "SELECT_TAB"; tabId: string }
  | { type: "CLOSE_TAB"; tabId: string }
  | { type: "SET_LINKED_VIEW"; tabId: string; view: View | null }
  | { type: "UPDATE_TAB_CACHE"; tabId: string; patch: Partial<TabViewCache> }
  | { type: "GO_BACK" }
  | { type: "CLOSE_WORKBENCH" }
  | { type: "SET_QUICK_OPEN"; open: boolean }
  | { type: "RESTORE_SESSION"; persisted?: PersistedWorkbench; legacy?: { view: View | null; list: boolean }; validArtifactIds?: ReadonlySet<string>; resolveTitle?: (view: View) => string }
  | { type: "RESET_SESSION" };

function sectionForTab(tab: WorkbenchTab): WorkbenchSection {
  return tab.kind === "subagent" ? "agents" : "outputs";
}

function pushNavEntry(stack: NavEntry[], entry: NavEntry): NavEntry[] {
  const top = stack[stack.length - 1];
  if (top && top.section === entry.section && top.activeTabId === entry.activeTabId) return stack;
  const next = [...stack, entry];
  return next.length > MAX_NAV ? next.slice(next.length - MAX_NAV) : next;
}

/** 限制常驻页签数量：超出上限时优先淘汰最早的非当前页签，保留当前编辑上下文。 */
function upsertTab(tabs: WorkbenchTab[], tab: WorkbenchTab, tabCache: Record<string, TabViewCache>) {
  const index = tabs.findIndex((item) => item.id === tab.id);
  if (index >= 0) {
    const prev = tabs[index];
    const merged: WorkbenchTab = prev.kind === "subagent" && tab.kind === "subagent"
      ? { ...prev, ...tab, linkedView: tab.linkedView !== undefined ? tab.linkedView : prev.linkedView }
      : { ...prev, ...tab } as WorkbenchTab;
    const nextTabs = tabs.slice();
    nextTabs[index] = merged;
    return { tabs: nextTabs, tabCache };
  }
  const nextTabs = [...tabs, tab];
  const nextCache = { ...tabCache };
  while (nextTabs.length > MAX_TABS) {
    const dropIndex = nextTabs.findIndex((item) => item.id !== tab.id);
    if (dropIndex < 0) break;
    const [dropped] = nextTabs.splice(dropIndex, 1);
    delete nextCache[dropped.id];
  }
  return { tabs: nextTabs, tabCache: nextCache };
}

/** 右侧工作台显式有限状态机：统一收口导航栈、页签驻留与非模态联动分屏，替代分散布尔标志抢占。 */
export function workbenchReducer(state: RightWorkbenchState, action: WorkbenchAction): RightWorkbenchState {
  switch (action.type) {
    case "TOGGLE_SECTION": {
      if (state.open && state.activeSection === action.section && state.activeTabId === null) {
        return { ...state, open: false, quickOpen: false };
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
      const { tabs, tabCache } = upsertTab(state.tabs, action.tab, state.tabCache);
      const shouldPush = action.pushNav !== false && state.open && state.activeTabId !== action.tab.id;
      const navStack = shouldPush
        ? pushNavEntry(state.navStack, { section: state.activeSection, activeTabId: state.activeTabId })
        : state.navStack;
      return {
        ...state,
        open: true,
        activeSection: sectionForTab(action.tab),
        tabs,
        activeTabId: action.tab.id,
        navStack,
        quickOpen: false,
        tabCache,
      };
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
      return { ...state, open: false, navStack: [], quickOpen: false };
    }
    case "CLOSE_WORKBENCH":
      return { ...state, open: false, quickOpen: false };
    case "SET_QUICK_OPEN":
      return { ...state, quickOpen: action.open };
    case "RESTORE_SESSION": {
      const valid = action.validArtifactIds;
      if (action.persisted) {
        const tabs = action.persisted.tabs
          .filter((tab) => tab.kind !== "artifact" || !valid || valid.has(tab.artifactId))
          .slice(-MAX_TABS);
        const validTabIds = new Set(tabs.map((tab) => tab.id));
        const activeTabId = action.persisted.activeTabId && validTabIds.has(action.persisted.activeTabId)
          ? action.persisted.activeTabId
          : null;
        return {
          open: Boolean(action.persisted.open),
          activeSection: action.persisted.activeSection ?? "outputs",
          tabs,
          activeTabId,
          navStack: [],
          quickOpen: false,
          tabCache: {},
        };
      }
      // 兼容旧版 { view, list } 存储格式：避免升级后丢失用户的打开记录。
      const legacy = action.legacy;
      if (legacy?.view && (legacy.view.type === "file" || !valid || valid.has(legacy.view.id))) {
        const title = action.resolveTitle?.(legacy.view)
          ?? (legacy.view.type === "file" ? legacy.view.path.split("/").pop() || legacy.view.path : "产出物");
        const tab = tabFromView(legacy.view, title);
        return {
          open: true,
          activeSection: "outputs",
          tabs: [tab],
          activeTabId: tab.id,
          navStack: [],
          quickOpen: false,
          tabCache: {},
        };
      }
      if (legacy?.list) {
        return { ...initialWorkbenchState(), open: true, activeSection: "outputs" };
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
    activeSection: state.activeSection,
    // 不持久化联动分屏文件句柄与已失效运行态，保持会话恢复干净可控。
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
