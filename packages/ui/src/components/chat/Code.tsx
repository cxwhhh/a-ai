"use client";
import { useEffect, useMemo, useState } from "react";
import { ICheck, ICopy } from "../shared/Icons";
import { WorkspaceCode } from "../outputs/FileWorkspace";
import { highlight, highlightLines } from "../../lib/highlight";
import { buildDiffSegments, countDiff, diffLines, resolveFoldWindow, type FoldExpansion } from "../../lib/diff";
import "./code.css";

/**
 * 所有“显示代码”的地方都用这里的组件，颜色统一是 GitHub 配色（见 code.css）：
 *   - CodeBlock：一段高亮的代码（回答里的代码块、思维链里的参数和输出）
 *   - HlLines / DiffBlock：过程详情内的短代码和差异
 *   - FileDiff：右侧文件与变更页按需加载 Pierre
 */

export function CodeBlock({ code, lang, className = "" }: { code: string; lang?: string; className?: string }) {
  const html = useMemo(() => highlight(code, lang), [code, lang]);
  return (
    <pre className={className}>
      <code className="hljs" dangerouslySetInnerHTML={{ __html: html }} />
    </pre>
  );
}

/** 代码块的语言名：用户能认出来的写法（py → Python），没写语言时显示“代码” */
const LANG_NAME: Record<string, string> = {
  py: "Python", python: "Python", js: "JavaScript", javascript: "JavaScript", ts: "TypeScript", typescript: "TypeScript",
  tsx: "TSX", jsx: "JSX", sh: "Shell", bash: "Shell", shell: "Shell", zsh: "Shell", json: "JSON", html: "HTML", xml: "XML",
  css: "CSS", sql: "SQL", yaml: "YAML", yml: "YAML", go: "Go", rust: "Rust", rs: "Rust", java: "Java", md: "Markdown",
  markdown: "Markdown", c: "C", cpp: "C++", text: "文本", txt: "文本", plaintext: "文本",
};

/**
 * 回答里的代码块：上面一条细标题栏（左边语言、右边复制按钮），下面是高亮的代码。
 * 复制成功后按钮变成对勾 + “已复制”，1.5 秒后恢复。
 */
export function MdCodeBlock({ code, lang }: { code: string; lang?: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
    } catch {
      // 非 https 的地址（比如局域网 IP 访问）浏览器不给用剪贴板 API，退回到老办法
      const ta = Object.assign(document.createElement("textarea"), { value: code });
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  const name = lang ? LANG_NAME[lang.toLowerCase()] ?? lang : "代码";
  return (
    <div className="cb">
      <div className="cb-head">
        <span className="cb-lang">{name}</span>
        <button className="cb-copy" onClick={copy} aria-label="复制代码">
          {copied ? <ICheck width={13} height={13} /> : <ICopy width={13} height={13} />}
          <span>{copied ? "已复制" : "复制"}</span>
        </button>
      </div>
      <CodeBlock code={code} lang={lang} />
    </div>
  );
}

export function HlLines({ text, lang }: { text: string; lang?: string }) {
  const lines = useMemo(() => highlightLines(text.replace(/\n$/, ""), lang), [text, lang]);
  return (
    <pre className="lines hljs">
      {lines.map((l, i) => (
        <div key={i} className="line">
          <span className="ln">{i + 1}</span>
          <span className="lc" dangerouslySetInnerHTML={{ __html: l || " " }} />
        </div>
      ))}
    </pre>
  );
}

/**
 * 一处改动：before → after。startLine 是这段在文件里的起始行号。
 * context：只在改动附近保留几行没变的代码，中间一大段没变的折叠成“⋯ N 行未改动”（和 GitHub 一样）；不传就全部显示
 */
export function DiffBlock({ before, after, lang, startLine = 1, context }: { before: string; after: string; lang?: string; startLine?: number; context?: number }) {
  const [expanded, setExpanded] = useState<Record<string, FoldExpansion>>({});

  useEffect(() => {
    setExpanded({});
  }, [before, after]);

  const { all, segments } = useMemo(() => {
    const d = diffLines(before, after);
    // 删除行按“旧内容”高亮，新增行和不变行按“新内容”高亮，这样颜色和上下文一致
    const oldHl = highlightLines(before.replace(/\n$/, ""), lang);
    const newHl = highlightLines(after.replace(/\n$/, ""), lang);
    const mapped = d.map((x) => ({ ...x, html: x.kind === "del" ? oldHl[x.oldNo! - 1] : newHl[x.newNo! - 1] }));
    return { all: mapped, segments: buildDiffSegments(mapped, context) };
  }, [before, after, lang, context]);

  const renderLine = (r: (typeof all)[number], key: string | number) => (
    <div key={key} className={`dl ${r.kind}`}>
      {/* 只留一列行号：删除的行显示它在旧文件里的行号，其余显示新文件里的行号 */}
      <span className="ln">{(r.kind === "del" ? r.oldNo! : r.newNo!) + startLine - 1}</span>
      <span className="sign">{r.kind === "add" ? "+" : r.kind === "del" ? "-" : " "}</span>
      <span className="lc" dangerouslySetInnerHTML={{ __html: r.html || " " }} />
    </div>
  );

  const expandFold = (id: string, patch: { topDelta?: number; bottomDelta?: number; all?: boolean }) => {
    setExpanded((prev) => {
      const cur = prev[id] ?? { top: 0, bottom: 0 };
      return {
        ...prev,
        [id]: patch.all
          ? { top: cur.top, bottom: cur.bottom, all: true }
          : { top: cur.top + (patch.topDelta ?? 0), bottom: cur.bottom + (patch.bottomDelta ?? 0) },
      };
    });
  };

  return (
    <pre className="diff hljs">
      {segments.map((seg) => {
        if (seg.type === "lines") {
          return all.slice(seg.start, seg.end).map((r, offset) => renderLine(r, seg.start + offset));
        }
        const { top, bottom, remaining } = resolveFoldWindow(seg.start, seg.end, expanded[seg.id]);
        const head = all.slice(seg.start, seg.start + top);
        const tail = bottom > 0 ? all.slice(seg.end - bottom, seg.end) : [];
        return (
          <div key={seg.id} className="diff-fold-group">
            {head.map((r, offset) => renderLine(r, `${seg.id}:t:${offset}`))}
            {remaining > 0 && (
              <div className="dl fold-bar">
                <div className="fold-controls">
                  <button
                    type="button"
                    className="fold-pill"
                    onClick={() => expandFold(seg.id, { all: true })}
                    aria-label={`展开其余 ${remaining} 行`}
                  >
                    +{remaining} more lines
                  </button>
                  {remaining > 10 && (
                    <div className="fold-step-col">
                      <button
                        type="button"
                        className="fold-step-btn"
                        title="向下展开 10 行"
                        aria-label="向下展开 10 行"
                        onClick={() => expandFold(seg.id, { topDelta: 10 })}
                      >
                        +10
                      </button>
                      <button
                        type="button"
                        className="fold-step-btn"
                        title="向上展开 10 行"
                        aria-label="向上展开 10 行"
                        onClick={() => expandFold(seg.id, { bottomDelta: 10 })}
                      >
                        +10
                      </button>
                    </div>
                  )}
                </div>
              </div>
            )}
            {tail.map((r, offset) => renderLine(r, `${seg.id}:b:${offset}`))}
          </div>
        );
      })}
    </pre>
  );
}

/**
 * 右侧看板“改动”视图：只显示一份整体对比——对话开始前的文件 → 现在的文件（originalOf 算出“开始前”）。
 * 没改动的大段代码折叠起来，只在改动上下各留 3 行
 */
export function FileDiff({ before, after, lang }: { before: string; after: string; lang?: string }) {
  return (
    <div className="file-diff">
      <WorkspaceCode before={before} text={after} name={lang || "file.txt"} />
    </div>
  );
}

/** 合计 +X -Y（标签上显示） */
export function diffStat(before: string, after: string) {
  return countDiff(diffLines(before, after));
}
