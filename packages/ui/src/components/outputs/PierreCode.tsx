import { useEffect, useMemo, useState } from "react";
import { EditProvider, File, MultiFileDiff } from "@pierre/diffs/react";
import { Editor, type EditorFactory } from "@pierre/diffs/edit";
import { i18n, type SelectedLineRange } from "@pierre/diffs";
import type { CodeProps } from "./FileWorkspace";
import { IX } from "../shared/Icons";

const createEditor: EditorFactory<undefined, undefined> = (type, options, key) => new Editor(type, options, key);
const theme = { light: "github-light", dark: "github-dark" };

i18n.set({ locale: "zh-CN", messages: {
  unmodifiedLines: "{count} 行未改动", unknownUnmodifiedLines: "展开上下文", expandAll: "全部展开",
  loadingUnchangedLines: "加载中…", failedToLoadUnchangedLines: "加载失败", expandLine: "显示整行",
  noNewlineAtEndOfFile: "文件末尾没有换行符",
  searchPlaceholder: "查找", replacePlaceholder: "替换", searching: "查找中…", searchResultCount: "{count} 处匹配",
  matchCase: "区分大小写", wholeWord: "全字匹配", regularExpression: "正则表达式",
  replaceMatch: "替换", replaceAllMatches: "全部替换", previousMatch: "上一个", nextMatch: "下一个",
  closeSearch: "关闭", toggleReplace: "切换替换栏",
} });

function readTheme() {
  const theme = document.documentElement.dataset.theme;
  return theme === "light" || theme === "dark" ? theme : "system";
}

/** 编辑期间让 Pierre 持有文档和撤销栈，避免每次输入都用 React 回传的全文重置光标。 */
function EditableCode({ name, text, onChange, themeType }: CodeProps & { themeType: ReturnType<typeof readTheme> }) {
  const [file] = useState(() => ({ name, contents: text }));
  const options = useMemo(() => ({ disableFileHeader: true, theme, themeType } as const), [themeType]);
  return <EditProvider createEditor={createEditor}>
    <File file={file} options={options} edit onEditChange={(event) => onChange?.(event.file.contents)} />
  </EditProvider>;
}

/** 源码和变更页共用行选择。批注只加入输入框，交给用户决定何时发送。 */
export default function PierreCode({ name, text, before, onChange, onQuote }: CodeProps & { onQuote?(text: string): void }) {
  const [themeType, setTheme] = useState<ReturnType<typeof readTheme>>(readTheme);
  const [range, setRange] = useState<SelectedLineRange | null>(null);
  const [note, setNote] = useState("");
  const [split, setSplit] = useState(false);
  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(readTheme()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);
  useEffect(() => { setRange(null); setNote(""); }, [name, text, before]);
  const options = useMemo(() => ({
    disableFileHeader: true, theme, themeType, enableLineSelection: !!onQuote, onLineSelected: setRange,
    diffStyle: split ? "split" : "unified", diffIndicators: "bars",
  } as const), [themeType, split, onQuote]);
  const file = useMemo(() => ({ name, contents: text }), [name, text]);
  const previous = useMemo(() => ({ name, contents: before ?? "" }), [name, before]);
  if (onChange) return <EditableCode name={name} text={text} onChange={onChange} themeType={themeType} />;
  if (before === text) return <div className="canvas-source-note">文件内容相同</div>;

  const start = range ? Math.min(range.start, range.end) : 0;
  const end = range ? Math.max(range.start, range.end) : 0;
  const location = start === end ? "L" + start : "L" + start + "–" + end;
  const deleted = range?.side === "deletions";
  const mixed = range?.endSide && range.endSide !== range.side;
  return <div className="workspace-code">
    {before !== undefined && <button type="button" className="diff-layout" aria-pressed={split}
      onClick={() => setSplit(!split)}>{split ? "合并显示" : "左右对比"}</button>}
    {range && onQuote && <form className="line-comment" onSubmit={(event) => {
      event.preventDefault();
      if (mixed) return;
      const code = (deleted ? before ?? "" : text).split("\n").slice(start - 1, end).join("\n");
      const fence = "`".repeat(Math.max(3, ...Array.from(code.matchAll(/`+/g), (match) => match[0].length + 1)));
      onQuote([name + ":" + location + (deleted ? "（改动前）" : ""), fence, code, fence, note.trim()].join("\n"));
      setRange(null);
      setNote("");
    }}>
      <span>{mixed ? "请选择同一侧" : location}</span>
      <input aria-label="行批注" placeholder="添加批注（可选）" value={note} onChange={(event) => setNote(event.target.value)} />
      <button disabled={!!mixed}>加入对话</button>
      <button type="button" aria-label="取消选行" onClick={() => { setRange(null); setNote(""); }}><IX width={14} height={14} /></button>
    </form>}
    {before === undefined
      ? <File file={file} options={options} selectedLines={range} />
      : <MultiFileDiff oldFile={previous} newFile={file} options={options} selectedLines={range} />}
  </div>;
}
