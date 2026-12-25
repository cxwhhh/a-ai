"use client";

import type { Artifact, StoredMessage } from "../../../../protocol/src/lib/shared";
import type { OutputItem, UsedItem, View } from "../../../../protocol/src/lib/outputs";
import { extOf, iconForExt } from "../../../../protocol/src/lib/outputs";
import { subagentIcon } from "../../../../protocol/src/lib/agentIcons";
import type { SubagentThread, TaskRecord } from "../../../../subagent/subagent-recovery/src/ownership-claim";
import { cx } from "../../utils/cx";
import { KindIcon } from "../shared/KindIcon";
import { IconPicker } from "../sidebar/IconPicker";
import { IClock, IFiles, ISearch, IThreads, IX } from "../shared/Icons";
import { Canvas } from "../outputs/Canvas";
import { WorkspaceAppCanvas } from "../outputs/WorkspaceAppCanvas";
import { OutputsPanel } from "../outputs/OutputsPanel";
import { ActivityPanel } from "../outputs/ActivityPanel";
import { SubagentConsole } from "../subagent/SubagentConsole";
import { SubagentConversation } from "../subagent/SubagentConversation";
import type { ThreadLayout } from "../subagent/SubagentThreads";
import type { RightWorkbenchState, TabViewCache, WorkbenchSection, WorkbenchTab } from "./workbench-fsm";
import "./RightWorkbench.css";

/**
 * 统一右侧工作台（Unified Right Workbench）：
 * - 固定 48px 顶栏（与 .chat-head 严格等高），承载 3 个正交模块切换器、Quick Open 和收起按钮，消灭 .over-panel fixed hack。
 * - 可选多文档 Tab Strip（Keep-Alive 状态缓存），允许在产出物、工作区文件、应用与子 Agent 详情间无损切换。
 */
export function RightWorkbench(props: {
  state: RightWorkbenchState;
  sessionId: string;
  fileSessionId: string;
  messages: StoredMessage[];
  artifacts: Artifact[];
  outputs: OutputItem[];
  used: UsedItem[];
  running: Record<string, number>;
  streaming: boolean;
  archived: boolean;
  canImport: boolean;
  multiAgent: boolean;
  refreshKey: string;
  sendKey: "enter" | "mod-enter";
  modKey: string;
  threadLayout: ThreadLayout;
  onThreadLayout(layout: ThreadLayout): void;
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
  onToggleSection(section: WorkbenchSection): void;
  onOpenSection(section: WorkbenchSection): void;
  onSelectTab(tabId: string): void;
  onCloseTab(tabId: string): void;
  onOpenView(view: View, title?: string, turnId?: string): void;
  onOpenSubagent(task: { id: string; name: string }): void;
  onLinkedViewChange(tabId: string, view: View | null): void;
  onUpdateTabCache(tabId: string, patch: Partial<TabViewCache>): void;
  onGoBack(): void;
  onOpenQuickOpen(): void;
  onLocateTurn(turnId: string): void;
  onClose(): void;
}) {
  const { state, subagents } = props;
  const activeTab = state.activeTabId ? state.tabs.find((t) => t.id === state.activeTabId) ?? null : null;
  const activeView: View | null = activeTab?.kind === "artifact"
    ? { type: "artifact", id: activeTab.artifactId, source: activeTab.source }
    : activeTab?.kind === "file"
      ? { type: "file", path: activeTab.path, source: activeTab.source }
      : null;

  const findTurnId = (view: View): string | undefined => {
    const found = props.outputs.find((item) => (
      item.view.type === view.type && (view.type === "artifact" ? item.view.type === "artifact" && item.view.id === view.id : item.view.type === "file" && item.view.path === view.path)
    ));
    return found?.turnId;
  };

  return (
    <aside className="wb" aria-label="工作台">
      <header className="wb-head">
        <div className="wb-seg" role="tablist" aria-label="工作台模块">
          <button type="button" role="tab"
            aria-selected={state.activeSection === "outputs" && !activeTab}
            className={cx("wb-seg-btn", state.activeSection === "outputs" && "on")}
            title={`产出与文件 ${props.modKey}\\`}
            onClick={() => props.onToggleSection("outputs")}>
            <IFiles width={13} height={13} aria-hidden />
            <span>产出</span>
            {props.outputs.length > 0 && <b className="wb-count">{props.outputs.length}</b>}
          </button>
          <button type="button" role="tab"
            aria-selected={state.activeSection === "agents" && !activeTab}
            className={cx("wb-seg-btn", state.activeSection === "agents" && "on", subagents.approvalCount > 0 && "has-alert")}
            title="子 Agent 控制台"
            onClick={() => props.onToggleSection("agents")}>
            <IThreads width={13} height={13} aria-hidden />
            <span>子 Agent</span>
            {subagents.approvalCount > 0 ? (
              <b className="wb-alert-dot" aria-label={`${subagents.approvalCount} 项待审批`}>{subagents.approvalCount}</b>
            ) : subagents.activeCount > 0 ? (
              <b className="wb-count active">{subagents.activeCount}</b>
            ) : null}
          </button>
          <button type="button" role="tab"
            aria-selected={state.activeSection === "activity" && !activeTab}
            className={cx("wb-seg-btn", state.activeSection === "activity" && "on")}
            title="执行追踪"
            onClick={() => props.onToggleSection("activity")}>
            <IClock width={13} height={13} aria-hidden />
            <span>追踪</span>
          </button>
        </div>
        <div className="spacer" />
        <button type="button" className="icon-btn" title={`快速打开 ${props.modKey}P`} aria-label="快速打开"
          onClick={props.onOpenQuickOpen}>
          <ISearch width={14} height={14} />
        </button>
        <button type="button" className="icon-btn" title="收起工作台 Esc" aria-label="收起工作台"
          onClick={props.onClose}>
          <IX width={15} height={15} />
        </button>
      </header>

      {state.tabs.length > 0 && (
        <div className="wb-tab-strip" role="tablist" aria-label="已打开的页签">
          {state.tabs.map((tab) => {
            const isActive = tab.id === activeTab?.id;
            return (
              <div key={tab.id} className={cx("wb-tab", isActive && "on")}>
                <button type="button" role="tab" aria-selected={isActive} className="wb-tab-main" title={tab.title}
                  onClick={() => props.onSelectTab(tab.id)}>
                  <TabGlyph tab={tab} />
                  <span className="ellipsis">{tab.title}</span>
                </button>
                <button type="button" className="wb-tab-x" aria-label={`关闭 ${tab.title}`}
                  onClick={() => props.onCloseTab(tab.id)}>
                  <IX width={11} height={11} />
                </button>
              </div>
            );
          })}
        </div>
      )}

      <div className="wb-body">
        {!activeTab ? (
          state.activeSection === "outputs" ? (
            <OutputsPanel
              sessionId={props.fileSessionId}
              messages={props.messages}
              artifacts={props.artifacts}
              outputs={props.outputs}
              activeView={null}
              canImport={props.canImport}
              refreshKey={props.refreshKey}
              onOpenView={props.onOpenView}
              onLocateTurn={props.onLocateTurn}
            />
          ) : state.activeSection === "agents" ? (
            <SubagentConsole
              sessionId={props.sessionId}
              threads={subagents.threads}
              loading={subagents.loading}
              loadingOlder={subagents.loadingOlder}
              hasMore={subagents.hasMore}
              error={subagents.error}
              enabled={props.multiAgent && Boolean(props.sessionId)}
              archived={props.archived}
              layout={props.threadLayout}
              onLayout={props.onThreadLayout}
              onSelect={props.onOpenSubagent}
              onLoadOlder={subagents.loadOlder}
              onRefresh={subagents.refresh}
              onSyncTask={subagents.syncTask}
            />
          ) : (
            <ActivityPanel
              messages={props.messages}
              artifacts={props.artifacts}
              running={props.running}
              streaming={props.streaming}
              used={props.used}
              activeView={null}
              onOpenView={(view, title) => props.onOpenView(view, title, findTurnId(view))}
            />
          )
        ) : activeTab.kind === "app" ? (
          <WorkspaceAppCanvas
            key={activeTab.app.id}
            id={activeTab.app.id}
            revision={activeTab.app.revision}
            title={activeTab.title}
            onClose={() => props.onCloseTab(activeTab.id)}
          />
        ) : activeTab.kind === "subagent" ? (
          <SubagentConversation
            key={`${props.sessionId}:${activeTab.task.id}`}
            sessionId={props.sessionId}
            selected={activeTab.task}
            sendKey={props.sendKey}
            modKey={props.modKey}
            archived={props.archived}
            canResume={props.multiAgent && !props.archived}
            artifacts={props.artifacts}
            linkedView={activeTab.linkedView}
            onLinkedViewChange={(view) => props.onLinkedViewChange(activeTab.id, view)}
            initialDetailTab={state.tabCache[activeTab.id]?.detailTab}
            onDetailTabChange={(detailTab) => props.onUpdateTabCache(activeTab.id, { detailTab })}
            onSyncTask={subagents.syncTask}
            onBack={() => props.onOpenSection("agents")}
            onClose={() => props.onCloseTab(activeTab.id)}
          />
        ) : (
          <Canvas
            key={activeTab.id}
            sessionId={props.fileSessionId}
            view={activeView!}
            artifacts={props.artifacts}
            messages={props.messages}
            refreshKey={props.refreshKey}
            canImport={props.canImport}
            initialMode={state.tabCache[activeTab.id]?.canvasMode}
            onModeChange={(canvasMode) => props.onUpdateTabCache(activeTab.id, { canvasMode })}
            initialTreeOpen={state.tabCache[activeTab.id]?.treeOpen}
            onTreeOpenChange={(treeOpen) => props.onUpdateTabCache(activeTab.id, { treeOpen })}
            onLocateTurn={(() => {
              const turnId = activeTab.turnId ?? findTurnId(activeView!);
              return turnId ? () => props.onLocateTurn(turnId) : undefined;
            })()}
            onOpenFile={(path) => props.onOpenView({ type: "file", path }, path.split("/").pop() || path)}
            onClose={() => props.onCloseTab(activeTab.id)}
          />
        )}
      </div>
    </aside>
  );
}

function TabGlyph({ tab }: { tab: WorkbenchTab }) {
  if (tab.kind === "subagent") {
    return <span className="wb-tab-ico"><IconPicker value={subagentIcon(tab.task.id)} size={13} /></span>;
  }
  if (tab.kind === "app") {
    return <span className="wb-tab-ico"><KindIcon kind="web" /></span>;
  }
  const ext = tab.kind === "file" ? extOf(tab.path) : extOf(tab.title);
  return <span className="wb-tab-ico"><KindIcon kind={iconForExt(ext)} /></span>;
}
