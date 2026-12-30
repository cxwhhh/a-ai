"use client";

import { createContext, lazy, Suspense, useContext, useEffect, useState, type ReactNode } from "react";
import { filesUrl } from "../../lib/client";
import type { FileRes } from "./FileDrawer";

const PierreCode = lazy(() => import("./PierreCode"));

interface Draft {
  id: string;
  revision: string;
  original: string;
  text: string;
  saving?: boolean;
  error?: string;
}

interface WorkspaceFiles {
  drafts: Map<string, Draft>;
  update(key: string, draft?: Draft): void;
  archived: boolean;
  onQuote?(text: string): void;
  onSaved(): void;
}

const FilesContext = createContext<WorkspaceFiles | null>(null);

/** 挂在工作台开关外，切换页签和收起右栏时保留未提交的编辑。草稿仅驻留当前页面内存。 */
export function FileWorkspace({ children, archived, onQuote, onSaved }: {
  children: ReactNode; archived: boolean; onQuote(text: string): void; onSaved(): void;
}) {
  const [drafts, setDrafts] = useState(new Map<string, Draft>());
  function update(key: string, draft?: Draft) {
    setDrafts((previous) => {
      const next = new Map(previous);
      if (draft) next.set(key, draft);
      else next.delete(key);
      return next;
    });
  }
  const dirty = [...drafts.values()].some((draft) => draft.original !== draft.text);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  return <FilesContext.Provider value={{ drafts, update, archived, onQuote: archived ? undefined : onQuote, onSaved }}>
    {children}
  </FilesContext.Provider>;
}

/** 固定进入编辑时的版本。即使 Agent 刷新了磁盘视图，也不能把旧草稿搭配新 revision 提交。 */
export function useFileEdit(sessionId: string, path: string, file: FileRes | null, enabled: boolean, visible: boolean) {
  const context = useContext(FilesContext);
  const key = JSON.stringify([sessionId, path]);
  const draft = enabled && !context?.archived ? context?.drafts.get(key) : undefined;
  const dirty = draft && draft.original !== draft.text;
  const current = file && "type" in file && file.type === "file" ? file : undefined;
  const id = current?.id;
  const revision = current?.revision;
  const start = enabled && context && !context.archived && id && revision ? () => {
    context.update(key, { id, revision, original: current.content, text: current.content });
  } : undefined;

  async function save() {
    if (!context || !draft || !dirty || draft.saving) return;
    context.update(key, { ...draft, saving: true, error: undefined });
    try {
      const response = await fetch(filesUrl(sessionId), {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: draft.id, revision: draft.revision, content: draft.text }),
      });
      if (!response.ok) throw new Error((await response.json()).error || "文件保存失败");
      context.update(key);
      context.onSaved();
    } catch (error) {
      context.update(key, { ...draft, error: error instanceof Error ? error.message : "文件保存失败" });
    }
  }
  function cancel() {
    if (draft?.saving || (dirty && !window.confirm("放弃未保存的修改并重新载入文件？"))) return;
    context?.update(key);
    context?.onSaved();
  }

  useEffect(() => {
    if (!draft || !visible) return;
    function onKey(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void save();
      }
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });
  return { draft, dirty, start, save, cancel, change: (text: string) => {
    if (draft && !draft.saving) context?.update(key, { ...draft, text, error: undefined });
  } };
}

export interface CodeProps {
  name: string;
  text: string;
  before?: string;
  onChange?(text: string): void;
}

/** 文件组件按需加载，聊天消息的短代码块继续用原高亮器。 */
export function WorkspaceCode(props: CodeProps) {
  const context = useContext(FilesContext);
  return <Suspense fallback={<div className="view-empty">加载代码…</div>}>
    <PierreCode {...props} onQuote={context?.onQuote} />
  </Suspense>;
}
