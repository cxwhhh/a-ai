import type { AgentEvent, AgentQueueSnapshot, Session } from "../../../../protocol/src/lib/shared";
import type { AgentEventScope, AgentModelSelection } from "../../../../protocol/src/agent-events";
import type { Settings } from "../../../../protocol/src/lib/settings";
import type { View } from "../../../../protocol/src/lib/outputs";
import { createLiveStore } from "../../lib/live";

export const SIDEBAR_DEFAULT = 288;
export const SIDEBAR_MIN = 200;
export const SIDEBAR_MAX = 480;
export const SIDEBAR_WIDTH_KEY = "a.sidebarW";
export const CHAT_WIDTH_RATIO: Record<Settings["chatWidth"], number> = { narrow: 0.4, normal: 0.7, wide: 0.9 };
export const CHAT_COMPOSER_RATIO = 0.4;
export const CHAT_THREAD_MIN_WIDTH = 400;

/** 计算对话正文的统一目标宽度：按档位比例缩放，同时保留最小可用阅读宽度。 */
export function calcChatThreadTarget(chatReferenceWidth: number, chatWidth: Settings["chatWidth"]): number {
  return Math.max(CHAT_THREAD_MIN_WIDTH, Math.round(chatReferenceWidth * CHAT_WIDTH_RATIO[chatWidth]));
}

/** 计算底部与首页输入框的固定目标宽度（始终按 40% 缩放，不随对话宽度设置变化，保底 400px）。 */
export function calcChatComposerTarget(chatReferenceWidth: number): number {
  return Math.max(CHAT_THREAD_MIN_WIDTH, Math.round(chatReferenceWidth * CHAT_COMPOSER_RATIO));
}
export const PANELS_KEY = "a.panels";
export const noTools: Record<string, number> = {};

export const emptySession = (): Session => ({
  id: "", title: "", createdAt: 0, updatedAt: 0, messages: [], artifacts: [], multiAgent: true,
});

/** 一条流自持快照，切换会话时继续消费自己的事件。新对话在拿到 sessionId 前使用草稿键。 */
export type ChatRun = {
  key: string;
  controller: AbortController;
  session: Session;
  scope?: AgentEventScope;
  /** 编辑请求只有在首个会话事件确认提交后才截断页面视图。 */
  truncateFrom?: string;
  /** 当前页面在运行中保存的选择，避免被较早发出的会话事件覆盖。 */
  modelSelection?: AgentModelSelection;
  stopRequested?: boolean;
  /** 一条流可以依次处理多条排队消息，此值只表示目前最后一轮是否完整结束。 */
  turnCompleted?: boolean;
  queue: AgentQueueSnapshot | null;
  running: Record<string, number>;
  live: ReturnType<typeof createLiveStore>;
  error: string | null;
};

import type { PersistedWorkbench } from "./workbench-fsm";

export type Panels = { view: View | null; list: boolean; fromOutputs?: boolean; workbench?: PersistedWorkbench };

export const store = {
  get(k: string) {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set(k: string, v: string) {
    try {
      localStorage.setItem(k, v);
    } catch {
      /* 隐私模式等情况忽略 */
    }
  },
};

/** 从 localStorage 读取每个会话的右侧面板与视图记忆。 */
export function loadPanels(): Record<string, Panels> {
  try {
    return JSON.parse(store.get(PANELS_KEY) || "{}");
  } catch {
    return {};
  }
}

/** 持久化当前会话右侧状态，最多保留最近使用的 200 个会话。 */
export function savePanels(id: string, p: Panels) {
  const all = loadPanels();
  delete all[id]; // 删掉再加：让最近用过的排在最后，超出 200 个时从最旧的开始丢
  if (p.view || p.list || p.workbench?.open || p.workbench?.tabs.length) all[id] = p;
  const keys = Object.keys(all);
  for (const k of keys.slice(0, Math.max(0, keys.length - 200))) delete all[k];
  store.set(PANELS_KEY, JSON.stringify(all));
}

/** 将侧栏宽度夹紧到 [SIDEBAR_MIN, limit] 区间内并取整。 */
export function clampSidebarWidth(width: number, limit = SIDEBAR_MAX): number {
  return Math.max(SIDEBAR_MIN, Math.min(limit, Math.round(width)));
}

/** 判断事件目标是否正在编辑表单或富文本区域，避免拦截快捷键。 */
export function isTyping(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || !!el.isContentEditable);
}

/** 把相邻、同一条消息的增量事件合并：100 个 text 增量 → 1 个，状态只更新一次 */
export function coalesce(evs: AgentEvent[]): AgentEvent[] {
  const out: AgentEvent[] = [];
  for (const e of evs) {
    const last = out[out.length - 1];
    if (
      last &&
      (e.type === "text" || e.type === "reasoning" || e.type === "tool_input" || e.type === "reasoning_summary") &&
      last.type === e.type &&
      last.messageId === e.messageId &&
      (e.type !== "tool_input" || (last.type === "tool_input" && last.index === e.index)) &&
      (e.type !== "reasoning_summary" || (!e.replace && last.type === "reasoning_summary" && !last.replace))
    ) {
      out[out.length - 1] = { ...last, delta: last.delta + e.delta } as AgentEvent;
    } else if (e.type === "tool_output" && last?.type === "tool_output" && last.callId === e.callId && last.stream === e.stream) {
      out[out.length - 1] = { ...last, delta: last.delta + e.delta };
    } else out.push(e);
  }
  return out;
}
