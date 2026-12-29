"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { OutputItem, UsedItem, View } from "../../../../protocol/src/lib/outputs";
import type { SubagentThread } from "../../../../subagent/subagent-recovery/src/ownership-claim";
import { cx } from "../../utils/cx";
import { KindIcon } from "../shared/KindIcon";
import { IClock, IFiles, IGlobe, ISearch, IThreads, IX } from "../shared/Icons";
import { subagentStatusLabels } from "../subagent/SubagentTasks";
import type { WorkbenchSection } from "./workbench-fsm";
import "./QuickOpenModal.css";

interface QuickItem {
  id: string;
  label: string;
  sub: string;
  icon: "output" | "used" | "subagent" | "section" | "url" | "file";
  run(): void;
}

/**
 * 轻量 Quick Open（Cmd/Ctrl+P）：取代原伪“新标签页” WorkspaceTab。
 * 支持模糊检索当前会话的产出物、已使用上下文、子 Agent 线程，以及直接输入工作区路径或 HTTP(S) 网址。
 */
export function QuickOpenModal(props: {
  open: boolean;
  fileSessionId: string;
  outputs: OutputItem[];
  used: UsedItem[];
  threads: SubagentThread[];
  /** 仅项目内对话提供独立线程搜索与切换入口。 */
  threadsEnabled?: boolean;
  onOpenView(view: View, title?: string, turnId?: string): void;
  onOpenSubagent(task: { id: string; name: string }): void;
  onOpenSection(section: WorkbenchSection): void;
  onClose(): void;
}) {
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const [error, setError] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!props.open) return;
    setQuery("");
    setCursor(0);
    setError("");
    const timer = setTimeout(() => inputRef.current?.focus(), 0);
    return () => clearTimeout(timer);
  }, [props.open]);

  const trimmed = query.trim();
  const isUrl = /^[a-z][a-z\d+.-]*:/i.test(trimmed) || trimmed.startsWith("//");

  const items = useMemo<QuickItem[]>(() => {
    const kw = trimmed.toLowerCase();
    const list: QuickItem[] = [];

    if (trimmed) {
      if (isUrl) {
        list.push({
          id: "direct:url",
          label: `在浏览器打开 ${trimmed}`,
          sub: "外部网址",
          icon: "url",
          run() {
            const url = URL.canParse(trimmed) ? new URL(trimmed) : null;
            if (!url || !["http:", "https:"].includes(url.protocol) || !/^https?:\/\//i.test(trimmed)) {
              setError("请输入以 http:// 或 https:// 开头的网址");
              return;
            }
            window.open(url.href, "_blank", "noopener,noreferrer");
            props.onClose();
          },
        });
      } else {
        list.push({
          id: "direct:path",
          label: `打开工作区路径：${trimmed}`,
          sub: props.fileSessionId ? "直接打开文件或目录" : "当前对话尚无工作区",
          icon: "file",
          run() {
            if (!props.fileSessionId) {
              setError("当前对话尚没有工作区文件");
              return;
            }
            props.onOpenView({ type: "file", path: trimmed }, trimmed.split("/").pop() || trimmed);
            props.onClose();
          },
        });
      }
    }

    for (const o of props.outputs) {
      if (kw && !o.name.toLowerCase().includes(kw) && !o.ext.toLowerCase().includes(kw)) continue;
      const base = o.view.type === "file" ? o.name.split("/").pop() || o.name : o.name;
      list.push({
        id: `out:${o.key}`,
        label: base,
        sub: `产出 · ${o.ext.toUpperCase() || "FILE"}`,
        icon: "output",
        run() {
          props.onOpenView(o.view, base, o.turnId);
          props.onClose();
        },
      });
    }

    if (props.threadsEnabled !== false) for (const t of props.threads) {
      if (kw && !t.name.toLowerCase().includes(kw)) continue;
      list.push({
        id: `sub:${t.id}`,
        label: t.name,
        sub: t.awaitingApproval ? "线程 · 等待审批" : `线程 · ${subagentStatusLabels[t.status]}`,
        icon: "subagent",
        run() {
          props.onOpenSubagent({ id: t.id, name: t.name });
          props.onClose();
        },
      });
    }

    for (const u of props.used) {
      if (!u.view) continue;
      if (kw && !u.detail.toLowerCase().includes(kw)) continue;
      list.push({
        id: `used:${u.key}`,
        label: u.detail,
        sub: `已使用 · ${u.label}`,
        icon: "used",
        run() {
          props.onOpenView(u.view!, u.detail.split("/").pop() || u.detail);
          props.onClose();
        },
      });
    }

    if (!kw) {
      list.push(
        { id: "sec:outputs", label: "切换到「产出与文件」", sub: "工作台", icon: "section", run() { props.onOpenSection("outputs"); props.onClose(); } },
        ...(props.threadsEnabled !== false ? [{ id: "sec:agents", label: "切换到「线程」", sub: "工作台", icon: "section" as const, run() { props.onOpenSection("agents"); props.onClose(); } }] : []),
        { id: "sec:activity", label: "切换到「执行追踪」", sub: "工作台", icon: "section", run() { props.onOpenSection("activity"); props.onClose(); } },
      );
    }

    return list.slice(0, 40);
  }, [trimmed, isUrl, props]);

  useEffect(() => {
    setCursor(0);
    setError("");
  }, [trimmed]);

  if (!props.open) return null;

  return (
    <div className="qo-mask" onClick={props.onClose}>
      <div className="qo-dialog" role="dialog" aria-modal="true" aria-label="快速打开" onClick={(e) => e.stopPropagation()}>
        <div className="qo-input-row">
          <ISearch width={15} height={15} aria-hidden />
          <input
            ref={inputRef}
            type="text"
            placeholder={props.threadsEnabled !== false ? "搜索产出物、线程，或输入工作区路径 / https:// 网址…" : "搜索产出物，或输入工作区路径 / https:// 网址…"}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); props.onClose(); }
              else if (e.key === "ArrowDown") { e.preventDefault(); setCursor((c) => items.length ? (c + 1) % items.length : 0); }
              else if (e.key === "ArrowUp") { e.preventDefault(); setCursor((c) => items.length ? (c - 1 + items.length) % items.length : 0); }
              else if (e.key === "Enter" && items[cursor]) { e.preventDefault(); items[cursor].run(); }
            }}
          />
          <button type="button" className="icon-btn" aria-label="关闭快速打开" onClick={props.onClose}>
            <IX width={14} height={14} />
          </button>
        </div>
        {error && <div className="qo-error" role="status">{error}</div>}
        <ul className="qo-list" role="listbox">
          {items.length === 0 ? (
            <li className="qo-empty">没有匹配项</li>
          ) : items.map((item, idx) => (
            <li key={item.id} role="option" aria-selected={idx === cursor}>
              <button type="button" className={cx("qo-item", idx === cursor && "on")}
                onMouseEnter={() => setCursor(idx)} onClick={item.run}>
                <span className="qo-ico">
                  {item.icon === "subagent" ? <IThreads width={14} height={14} />
                    : item.icon === "url" ? <IGlobe width={14} height={14} />
                    : item.icon === "section" ? <IClock width={14} height={14} />
                    : item.icon === "output" ? <IFiles width={14} height={14} />
                    : <KindIcon kind="file" />}
                </span>
                <span className="qo-label ellipsis">{item.label}</span>
                <span className="qo-sub">{item.sub}</span>
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
