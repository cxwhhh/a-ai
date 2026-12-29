"use client";
import { memo, useMemo } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { SvgFrame } from "../shared/SvgFrame";
import { MdCodeBlock } from "./Code";
import { isSvg } from "../../lib/svg";
import { isFileName, rehypeFileChips } from "../../lib/file-chips";
import { createRehypeThreadChips } from "../../lib/thread-chips";
import { sameThreadRefs, type InlineThreadRef } from "./dispatch-match";
import { markdownTaskMarker } from "../../../../protocol/src/markdown-task";
import "./Markdown.css";

export interface MarkdownTaskActions {
  disabled: boolean;
  toggle(itemStart: number, checked: boolean): void;
}

type TaskNode = {
  tagName?: string;
  properties?: Record<string, unknown>;
  position?: { start: { offset?: number; line: number } };
  children?: TaskNode[];
};

/** 复用 GFM 已解析的复选框，给它附上所属列表项在 Markdown 里的位置。 */
function rehypeTaskPositions() {
  return function annotate(node: TaskNode) {
    const start = node.position?.start;
    if (node.tagName === "li" && start?.offset !== undefined) {
      const first = node.children?.find((child) => child.tagName);
      const input = first?.tagName === "p" ? first.children?.find((child) => child.tagName) : first;
      if (input?.tagName === "input" && input.properties?.type === "checkbox") {
        input.properties.dataTaskStart = start.offset;
        input.properties.dataTaskLine = start.line;
      }
    }
    node.children?.forEach(annotate);
  };
}

export interface MarkdownProps {
  text: string;
  onOpenFile?: (name: string) => void;
  tasks?: MarkdownTaskActions;
  threadRefs?: readonly InlineThreadRef[];
  onOpenThread?: (thread: InlineThreadRef) => void;
}

/**
 * threadRefs 由父组件每轮渲染按最新线程列表派生，引用常会变化；
 * 这里按语义内容比较，避免无变化时击穿 memo 重建 .thread-chip DOM 导致点击事件被吞。
 */
export function areMarkdownPropsEqual(prev: MarkdownProps, next: MarkdownProps): boolean {
  return prev.text === next.text &&
    prev.onOpenFile === next.onOpenFile &&
    prev.tasks === next.tasks &&
    prev.onOpenThread === next.onOpenThread &&
    sameThreadRefs(prev.threadRefs, next.threadRefs);
}

/**
 * onOpenFile：传了就让文件名可以点（鼠标移上去出现下划线，点击后在右侧打开）。
 * 要传一个“稳定”的函数（每次渲染都是同一个），否则 memo 失效，长回答会反复重新解析
 */
export const Markdown = memo(function Markdown({
  text,
  onOpenFile,
  tasks,
  threadRefs,
  onOpenThread,
}: MarkdownProps) {
  // 文件名：可点时渲染成带 role=button 的 span（保持行内排版），回车 / 空格也能打开
  const chip = (name: string, Tag: "span" | "code") =>
    onOpenFile ? (
      <Tag
        className="file-chip link"
        role="button"
        tabIndex={0}
        title="在右侧打开"
        onClick={() => onOpenFile(name)}
        onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), onOpenFile(name))}
      >
        {name}
      </Tag>
    ) : (
      <Tag className="file-chip">{name}</Tag>
    );

  const threadMap = useMemo(() => {
    const map = new Map<string, InlineThreadRef>();
    for (const ref of threadRefs ?? []) map.set(ref.name, ref);
    return map;
  }, [threadRefs]);
  const threadKey = useMemo(
    () => (onOpenThread && threadRefs?.length ? threadRefs.map((r) => r.name).join("\0") : ""),
    [onOpenThread, threadRefs],
  );
  const hasTasks = Boolean(tasks);
  const rehypePlugins = useMemo(() => {
    const plugins: NonNullable<React.ComponentProps<typeof ReactMarkdown>["rehypePlugins"]> = hasTasks
      ? [rehypeTaskPositions, rehypeFileChips]
      : [rehypeFileChips];
    if (threadKey) plugins.push(createRehypeThreadChips(threadKey.split("\0")));
    return plugins;
  }, [hasTasks, threadKey]);

  const threadChip = (ref: InlineThreadRef) => (
    <span
      className="thread-chip link"
      data-status={ref.status || "queued"}
      role="button"
      tabIndex={0}
      title={ref.taskId ? `点击在右侧打开线程「${ref.name}」` : "点击打开工作线程面板"}
      onClick={(e) => {
        e.stopPropagation();
        onOpenThread?.(ref);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          e.stopPropagation();
          onOpenThread?.(ref);
        }
      }}
    >
      <span className="thread-chip-dot" aria-hidden="true" />
      {ref.name}
    </span>
  );

  return (
    <div className="md">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={rehypePlugins}
        components={{
          input: ({ node, ...p }) => {
            const offset = node?.properties.dataTaskStart;
            const start = typeof offset === "number" && text.startsWith("\uFEFF") ? offset + 1 : offset;
            if (!tasks || typeof start !== "number" || markdownTaskMarker(text, start) === undefined) return <input {...p} />;
            return <input {...p} aria-label={`切换第 ${node?.properties.dataTaskLine} 行的任务`}
              checked={Boolean(p.checked)} disabled={tasks.disabled}
              onChange={(e) => tasks.toggle(start, e.target.checked)} />;
          },
          a: ({ node: _n, ...p }) => <a {...p} target="_blank" rel="noreferrer" />,
          // ```svg 代码块：直接显示成图（动画会动），而不是一段代码
          pre: ({ node, ...p }) => {
            const code = node?.children[0];
            const text = code?.type === "element" && code.children[0]?.type === "text" ? code.children[0].value : "";
            const cls = code?.type === "element" ? String(code.properties?.className ?? "") : "";
            // 流式输出时代码还没写完，等出现 </svg> 再显示成图，避免半张图不停刷新
            if (/language-(svg|xml)/.test(cls) && isSvg(text) && /<\/svg>\s*$/i.test(text)) return <SvgFrame svg={text} title="SVG" inline />;
            // 其他代码块：按 ```语言 高亮（GitHub 配色）；没写语言时自动识别
            const lang = /language-([\w+-]+)/.exec(cls)?.[1];
            return <MdCodeBlock code={text.replace(/\n$/, "")} lang={lang} />;
          },
          // 行内代码如果正好是一个文件名（`report.md`）显示浅蓝文件芯片；若是线程名则显示可点击线程芯片
          code: ({ node: _n, className, children, ...p }) => {
            if (!className && typeof children === "string") {
              if (isFileName(children)) return chip(children, "code");
              const threadRef = onOpenThread ? threadMap.get(children.trim()) : undefined;
              if (threadRef) return threadChip(threadRef);
            }
            return (
              <code className={className} {...p}>
                {children}
              </code>
            );
          },
          // rehypeFileChips 插进来的文件名，或 createRehypeThreadChips 插进来的线程名
          span: ({ node, className, children, ...p }) => {
            if (className === "file-chip" && typeof children === "string") return chip(children, "span");
            if (className === "thread-chip" && onOpenThread) {
              const rawName = (typeof p["data-thread-name" as keyof typeof p] === "string"
                ? p["data-thread-name" as keyof typeof p]
                : node?.properties?.dataThreadName ?? children) as unknown;
              const matched = typeof rawName === "string" ? threadMap.get(rawName) : undefined;
              if (matched) return threadChip(matched);
            }
            return (
              <span className={className} {...p}>
                {children}
              </span>
            );
          },
          table: ({ node: _n, ...p }) => (
            <div className="md-table">
              <table {...p} />
            </div>
          ),
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}, areMarkdownPropsEqual);
