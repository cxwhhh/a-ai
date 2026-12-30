"use client";

import { useRef, useState } from "react";
import type { CommandApprovalMode, Settings, SubagentModelSelection } from "../../../../protocol/src/lib/settings";
import type { Artifact, StoredMessage } from "../../../../protocol/src/lib/shared";
import type { OutputItem, UsedItem, View } from "../../../../protocol/src/lib/outputs";
import { extOf, iconForExt, normalizeOutputPath } from "../../../../protocol/src/lib/outputs";
import { subagentIcon } from "../../../../protocol/src/lib/agentIcons";
import type { SubagentThread, TaskRecord } from "../../../../subagent/subagent-recovery/src/ownership-claim";
import { cx } from "../../utils/cx";
import type { ComposerMenu } from "../chat/ChatPane";
import { FileExtBadge, KindIcon } from "../shared/KindIcon";
import { IconPicker } from "../sidebar/IconPicker";
import {
  IChevron,
  IDocOutline,
  IFile,
  IFileEdit,
  IFolder,
  IGlobe,
  IMaximize,
  IPanelRight,
  IPlus,
  IRestore,
  ITerminal,
  IThreads,
  IX,
} from "../shared/Icons";
import { Canvas } from "../outputs/Canvas";
import { WorkspaceAppCanvas } from "../outputs/WorkspaceAppCanvas";
import { OutputsPanel } from "../outputs/OutputsPanel";
import { SubagentConsole } from "../subagent/SubagentConsole";
import { SubagentConversation } from "../subagent/SubagentConversation";
import { NewTabPage } from "./NewTabPage";
import { ChangesPage } from "./ChangesPage";
import { TerminalPage } from "./TerminalPage";
import { SourcesPage } from "./SourcesPage";
import { BrowserPage } from "./BrowserPage";
import type { SessionContextSummary } from "./session-context";
import { tabIdForSubagent, tabIdForView, type RightWorkbenchState, type TabViewCache, type WorkbenchTab } from "./workbench-fsm";
import "./RightWorkbench.css";

/**
 * 图二：浏览器式多标签工作区壳层（Browser-Metaphor Tabbed Shell）。
 * - 顶部 40px 标签栏共用新建、最大化和收起操作。
 * - 所有模块（Changes / Files / Sources / Outputs / Terminal / Browser / Side chat / Artifacts / New Tab）均作为同构 Tab Page 渲染。
 */
export function RightWorkbench(props: {
  state: RightWorkbenchState;
  sessionId: string;
  fileSessionId: string;
  ensureSession(): Promise<string>;
  context: SessionContextSummary;
  messages: StoredMessage[];
  artifacts: Artifact[];
  outputs: OutputItem[];
  used: UsedItem[];
  archived: boolean;
  multiAgent: boolean;
  /** 仅项目内对话启用右侧独立线程方框与线程页签。 */
  threadsEnabled?: boolean;
  refreshKey: string;
  sendKey: "enter" | "mod-enter";
  modKey: string;
  settings: Settings;
  chatSettings?: Settings;
  sessionCommandApproval?: CommandApprovalMode;
  onUpdateSubagentModel(next: SubagentModelSelection | null): void;
  onManageModels(): void;
  composerMenu: ComposerMenu;
  subagents: {
    threads: SubagentThread[];
    loading: boolean;
    loadingOlder: boolean;
    hasMore: boolean;
    error: string;
    activeCount: number;
    approvalCount: number;
    refresh(): void;
    loadOlder(): void;
    syncTask(record: TaskRecord): void;
  };
  onNewTab(): void;
  onSelectTab(tabId: string): void;
  onCloseTab(tabId: string): void;
  onUpdateTab(tabId: string, patch: Partial<WorkbenchTab>): void;
  onOpenModule(kind: "agents" | "changes" | "terminal" | "files" | "outputs" | "sources" | "browser"): void;
  onOpenView(view: View, title?: string, turnId?: string): void;
  onOpenSubagent(task: { id: string; name: string }): void;
  onNewSubagent(): void;
  onOpenBrowser(url: string): void;
  onSearchWeb(query: string): void;
  onLinkedViewChange(tabId: string, view: View | null): void;
  onUpdateTabCache(tabId: string, patch: Partial<TabViewCache>): void;
  onToggleMaximize(): void;
  onLocateTurn(turnId: string): void;
  onAttach?(): void;
  onClose(): void;
}) {
  const { state, subagents, context } = props;
  const threadsEnabled = props.threadsEnabled !== false;
  const visibleTabs = threadsEnabled ? state.tabs : state.tabs.filter((t) => t.kind !== "agents" && t.kind !== "subagent");
  const activeTab = state.activeTabId
    ? visibleTabs.find((t) => t.id === state.activeTabId) ?? visibleTabs[visibleTabs.length - 1] ?? null
    : visibleTabs[visibleTabs.length - 1] ?? null;

  const browser = useRef<{ back(): void }>(null);
  const [location, setLocation] = useState<{ id: string; host: string; canGoBack: boolean }>();
  const current = activeTab?.kind === "browser" && location?.id === activeTab.id ? location : undefined;

  const findTurnId = (view: View): string | undefined => {
    const found = props.outputs.find((item) => (
      item.view.type === view.type && (view.type === "artifact" ? item.view.type === "artifact" && item.view.id === view.id : item.view.type === "file" && item.view.path === view.path)
    ));
    return found?.turnId;
  };

  return (
    <aside className="wb-browser" aria-label="右侧浏览器工作台">
      <header className="wb-browser-bar">
        <div className="wb-browser-tabs" role="tablist" aria-label="工作区标签页">
          {visibleTabs.map((tab, index) => {
            const isActive = tab.id === activeTab?.id;
            const prevActive = index > 0 && visibleTabs[index - 1].id === activeTab?.id;
            return (
              <div key={tab.id} className={cx("wb-btab", isActive && "on", index > 0 && !isActive && !prevActive && "with-sep")}>
                <button type="button" role="tab" aria-selected={isActive} className="wb-btab-main" title={isActive && current?.host || tab.title}
                  onClick={() => props.onSelectTab(tab.id)}>
                  <TabGlyph tab={tab} />
                  <span className="ellipsis">{isActive && current?.host || tab.title}</span>
                </button>
                {isActive && (
                  <button type="button" className="wb-btab-x" aria-label={`关闭 ${tab.title}`}
                    onClick={() => props.onCloseTab(tab.id)}>
                    <IX width={11} height={11} />
                  </button>
                )}
              </div>
            );
          })}
          <button type="button" className="icon-btn wb-bplus" title="新标签页" aria-label="新标签页"
            onClick={props.onNewTab}>
            <IPlus width={14} height={14} />
          </button>
        </div>
        <div className="wb-browser-actions">
          {current?.canGoBack && (
            <button type="button" className="icon-btn wb-bact" title="网页后退" aria-label="网页后退"
              onClick={() => browser.current?.back()}>
              <IChevron width={14} height={14} style={{ transform: "rotate(180deg)" }} />
            </button>
          )}
          <button type="button" className="icon-btn wb-bact"
            title={state.maximized ? "还原宽度" : "加宽展开"}
            aria-label={state.maximized ? "还原宽度" : "加宽展开"}
            aria-pressed={state.maximized}
            onClick={props.onToggleMaximize}>
            {state.maximized ? <IRestore width={14} height={14} /> : <IMaximize width={14} height={14} />}
          </button>
          <button type="button" className="icon-btn wb-bact wb-bclose"
            title={`收起右侧 ${props.modKey}\\`}
            aria-label="收起右侧面板"
            onClick={props.onClose}>
            <IPanelRight width={15} height={15} />
          </button>
        </div>
      </header>

      <div className="wb-browser-body">
        {!activeTab || activeTab.kind === "newtab" ? (
          <NewTabPage
            fileSessionId={props.fileSessionId}
            context={context}
            outputs={props.outputs}
            threads={threadsEnabled ? subagents.threads : []}
            threadsEnabled={threadsEnabled}
            onOpenModule={props.onOpenModule}
            onOpenView={props.onOpenView}
            onOpenSubagent={props.onOpenSubagent}
            onOpenBrowser={props.onOpenBrowser}
            onSearchWeb={props.onSearchWeb}
          />
        ) : activeTab.kind === "changes" ? (
          <ChangesPage
            key={props.fileSessionId}
            sessionId={props.fileSessionId}
            messages={props.messages}
            artifacts={props.artifacts}
            files={context.changes.files}
            totalAdd={context.changes.totalAdd}
            totalDel={context.changes.totalDel}
            initialPath={activeTab.selectedPath}
            refreshKey={props.refreshKey}
            onOpenView={props.onOpenView}
          />
        ) : activeTab.kind === "files" ? (
          <OutputsPanel
            mode="files"
            sessionId={props.fileSessionId}
            messages={props.messages}
            artifacts={props.artifacts}
            outputs={props.outputs}
            activeView={null}
            refreshKey={props.refreshKey}
            onOpenView={props.onOpenView}
            onLocateTurn={props.onLocateTurn}
          />
        ) : activeTab.kind === "outputs" ? (
          <OutputsPanel
            mode="deliverables"
            sessionId={props.fileSessionId}
            messages={props.messages}
            artifacts={props.artifacts}
            outputs={props.outputs}
            activeView={null}
            refreshKey={props.refreshKey}
            onModeChange={(m) => props.onOpenModule(m === "files" ? "files" : "outputs")}
            onOpenView={props.onOpenView}
            onLocateTurn={props.onLocateTurn}
          />
        ) : activeTab.kind === "sources" ? (
          <SourcesPage
            sessionId={props.fileSessionId}
            sources={context.sources}
            onOpenView={props.onOpenView}
            onOpenBrowser={props.onOpenBrowser}
            onAttach={props.onAttach}
          />
        ) : activeTab.kind === "terminal" ? (
          <TerminalPage
            sessionId={props.sessionId}
            history={context.terminals}
            initialTerminalId={activeTab.terminalId}
          />
        ) : activeTab.kind === "browser" ? (
          <BrowserPage
            key={activeTab.id}
            url={activeTab.url}
            searchQuery={activeTab.searchQuery}
            ref={browser}
            onLocation={(host, canGoBack) => setLocation({ id: activeTab.id, host, canGoBack })}
          />
        ) : activeTab.kind === "agents" ? (
          <SubagentConsole
            key={props.sessionId}
            sessionId={props.sessionId}
            fileSessionId={props.fileSessionId}
            threads={subagents.threads}
            outputs={props.outputs}
            changes={context.changes}
            refreshKey={props.refreshKey}
            loading={subagents.loading}
            loadingOlder={subagents.loadingOlder}
            hasMore={subagents.hasMore}
            error={subagents.error}
            enabled={props.multiAgent}
            archived={props.archived}
            onCreateSubagent={props.onNewSubagent}
            onOpenView={props.onOpenView}
            onSelect={props.onOpenSubagent}
            onLoadOlder={subagents.loadOlder}
            onRefresh={subagents.refresh}
            onSyncTask={subagents.syncTask}
          />
        ) : activeTab.kind === "app" ? (
          <WorkspaceAppCanvas
            key={activeTab.app.id}
            id={activeTab.app.id}
            revision={activeTab.app.revision}
            title={activeTab.title}
            embeddedInTab
            onClose={() => props.onCloseTab(activeTab.id)}
          />
        ) : activeTab.kind === "subagent" ? (
          <SubagentConversation
            key={`${props.sessionId}:${activeTab.id}`}
            sessionId={props.sessionId}
            ensureSession={props.ensureSession}
            selected={activeTab.task}
            sendKey={props.sendKey}
            modKey={props.modKey}
            archived={props.archived}
            canResume={props.multiAgent && !props.archived}
            artifacts={props.artifacts}
            settings={props.settings}
            chatSettings={props.chatSettings}
            sessionCommandApproval={props.sessionCommandApproval}
            onUpdateSubagentModel={props.onUpdateSubagentModel}
            onManageModels={props.onManageModels}
            composerMenu={props.composerMenu}
            linkedView={activeTab.linkedView}
            onLinkedViewChange={(view) => props.onLinkedViewChange(activeTab.id, view)}
            onSyncTask={subagents.syncTask}
            onRefreshSubagents={subagents.refresh}
            onPromoteDraft={(next) => props.onUpdateTab(activeTab.id, {
              id: tabIdForSubagent(next.id),
              task: next,
              title: next.name,
            })}
            onBack={() => props.onOpenModule("agents")}
            embeddedInTab
            onClose={() => props.onCloseTab(activeTab.id)}
          />
        ) : (
          <Canvas
            key={`${props.fileSessionId}:${activeTab.id}`}
            sessionId={props.fileSessionId}
            view={activeTab.kind === "artifact"
              ? { type: "artifact", id: activeTab.artifactId, source: activeTab.source }
              : { type: "file", path: activeTab.path, source: activeTab.source }}
            artifacts={props.artifacts}
            messages={props.messages}
            refreshKey={props.refreshKey}
            initialMode={state.tabCache[activeTab.id]?.canvasMode}
            onModeChange={(canvasMode) => props.onUpdateTabCache(activeTab.id, { canvasMode })}
            initialTreeOpen={state.tabCache[activeTab.id]?.treeOpen}
            onTreeOpenChange={(treeOpen) => props.onUpdateTabCache(activeTab.id, { treeOpen })}
            onLocateTurn={(() => {
              const view: View = activeTab.kind === "artifact"
                ? { type: "artifact", id: activeTab.artifactId }
                : { type: "file", path: activeTab.path };
              const turnId = activeTab.turnId ?? findTurnId(view);
              return turnId ? () => props.onLocateTurn(turnId) : undefined;
            })()}
            embeddedInTab
            onOpenFile={(raw, treeOpen) => {
              const path = raw === "." ? "." : (normalizeOutputPath(raw) ?? raw);
              const title = path === "." ? "工作区" : path.split("/").pop() || path;
              const target: View = { type: "file", path };
              props.onOpenView(target, title);
              if (treeOpen !== undefined) props.onUpdateTabCache(tabIdForView(target), { treeOpen });
            }}
            onClose={() => props.onCloseTab(activeTab.id)}
          />
        )}
      </div>
    </aside>
  );
}

function TabGlyph({ tab }: { tab: WorkbenchTab }) {
  switch (tab.kind) {
    case "newtab": return <span className="wb-btab-ico"><IPlus width={12} height={12} /></span>;
    case "changes": return <span className="wb-btab-ico"><IFileEdit width={12} height={12} /></span>;
    case "files": return <span className="wb-btab-ico"><IFolder width={12} height={12} /></span>;
    case "sources": return <span className="wb-btab-ico"><IFile width={12} height={12} /></span>;
    case "outputs": return <span className="wb-btab-ico"><IDocOutline width={12} height={12} /></span>;
    case "terminal": return <span className="wb-btab-ico"><ITerminal width={12} height={12} /></span>;
    case "browser": return <span className="wb-btab-ico"><IGlobe width={12} height={12} /></span>;
    case "agents": return <span className="wb-btab-ico"><IThreads width={12} height={12} /></span>;
    case "subagent": return <span className="wb-btab-ico"><IconPicker value={subagentIcon(tab.task.id)} size={12} /></span>;
    case "app": return <span className="wb-btab-ico"><KindIcon kind="web" /></span>;
    case "file": return <span className="wb-btab-ico"><FileExtBadge path={tab.path} /></span>;
    case "artifact": return <span className="wb-btab-ico">{extOf(tab.title) ? <FileExtBadge path={tab.title} /> : <KindIcon kind={iconForExt(extOf(tab.title))} />}</span>;
  }
}
