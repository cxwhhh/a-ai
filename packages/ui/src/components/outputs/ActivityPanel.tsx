"use client";

import { useEffect, useMemo, useState } from "react";
import type { Artifact, StoredMessage } from "../../../../protocol/src/lib/shared";
import type { UsedItem, View } from "../../../../protocol/src/lib/outputs";
import { ICheck } from "../shared/Icons";
import { KindIcon } from "../shared/KindIcon";
import { fmtMs, lastTaskSteps, TurnFileChanges } from "./OutputsCard";
import "./OutputsCard.css";
import "./ActivityPanel.css";

const USED_ICON = {
  file: <KindIcon kind="file" />,
  folder: <KindIcon kind="folder" />,
  web: <KindIcon kind="web" />,
};

/**
 * 执行追踪面板：显式区分「本轮」与「本会话」时间作用域，避免步骤、子任务与已使用上下文混排。
 */
export function ActivityPanel(props: {
  messages: StoredMessage[];
  artifacts: Artifact[];
  running: Record<string, number>;
  streaming: boolean;
  used: UsedItem[];
  activeView?: View | null;
  onOpenView(view: View, title?: string): void;
}) {
  const { messages, artifacts, running, streaming, used, activeView } = props;
  const steps = useMemo(() => lastTaskSteps(messages, running, streaming), [messages, running, streaming]);
  const real = steps.filter((s) => s.id !== "thinking");
  const done = real.filter((s) => s.state === "done").length;

  // 截取最后一个真实用户轮次对应的消息，用于显示「本轮文件变更」。
  const lastTurnSteps = useMemo(() => {
    let from = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === "user" && !messages[i].feedback) { from = i + 1; break; }
    }
    return messages.slice(from);
  }, [messages]);

  const [, tick] = useState(0);
  useEffect(() => {
    if (!streaming) return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [streaming]);

  const isActive = (v?: View) => !!v && !!activeView && v.type === activeView.type
    && (v.type === "artifact" ? activeView.type === "artifact" && activeView.id === v.id : activeView.type === "file" && activeView.path === v.path);

  return (
    <section className="activity-panel" aria-label="执行追踪">
      <div className="activity-sec">
        <div className="activity-head">
          <span className="activity-title">当前轮次步骤</span>
          <span className="scope-badge turn">本轮</span>
          {real.length > 0 && <span className="activity-meta">{done}/{real.length}</span>}
        </div>
        {steps.length === 0 ? (
          <div className="panel-empty">最近一轮还没有工具调用。</div>
        ) : (
          <ol className="chain activity-chain">
            {steps.map((s) => (
              <li key={s.id} className={`chain-step s-${s.state}`}>
                <span className="chain-dot">{s.state === "done" && <ICheck width={9} height={9} strokeWidth={2.2} />}</span>
                <span className="chain-verb">{s.verb}</span>
                {s.target ? <span className="chain-target ellipsis">{s.target}</span> : <span className="chain-target" />}
                {s.ms !== undefined && <span className="chain-ms">{fmtMs(s.ms)}</span>}
              </li>
            ))}
          </ol>
        )}
      </div>

      <div className="activity-sec">
        <div className="activity-head">
          <span className="activity-title">本轮文件变更</span>
          <span className="scope-badge turn">本轮</span>
        </div>
        <div className="activity-changes">
          <TurnFileChanges
            steps={lastTurnSteps}
            artifacts={artifacts}
            allMessages={messages}
            defaultOpen
            onOpenView={(view) => props.onOpenView(view, view.type === "file" ? view.path.split("/").pop() || view.path : undefined)}
            emptyMessage="最近一轮没有修改工作区文件。"
          />
        </div>
      </div>

      <div className="activity-sec">
        <div className="activity-head">
          <span className="activity-title">已使用上下文</span>
          <span className="scope-badge session">本会话</span>
          {used.length > 0 && <span className="activity-meta">{used.length}</span>}
        </div>
        {used.length === 0 ? (
          <div className="panel-empty">读过的文件、浏览的目录和抓取的网页会出现在这里。</div>
        ) : (
          <div className="activity-used-list">
            {used.map((u) => (
              u.view ? (
                <button type="button" key={u.key} className={`out-row used ${isActive(u.view) ? "active" : ""}`}
                  onClick={() => props.onOpenView(u.view!, u.detail)}>
                  <span className="out-ico">{USED_ICON[u.icon]}</span>
                  <span className="out-label">{u.label}</span>
                  <span className="out-name ellipsis mono">{u.detail}</span>
                </button>
              ) : (
                <a key={u.key} className="out-row used" href={u.href} target="_blank" rel="noreferrer">
                  <span className="out-ico">{USED_ICON[u.icon]}</span>
                  <span className="out-label">{u.label}</span>
                  <span className="out-name ellipsis">{u.detail}</span>
                </a>
              )
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
