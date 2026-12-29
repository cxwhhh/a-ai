"use client";
import { useEffect, useId, useMemo, useState } from "react";
import type { ReactNode } from "react";
import type { Artifact, StoredMessage } from "../../../../protocol/src/lib/shared";
import { fileChanges, originalOf } from "../../lib/diff";
import { artifactExt, extOf, iconForExt, type View } from "../../../../protocol/src/lib/outputs";
import { FileExtBadge, KindIcon } from "../shared/KindIcon";
import { Markdown } from "../chat/Markdown";
import { WorkspaceAppCanvas } from "./WorkspaceAppCanvas";
import { CodeLines, FileBody, fmtSize, useFile } from "./FileDrawer";
import { SvgFrame } from "../shared/SvgFrame";
import { FileDiff, diffStat } from "../chat/Code";
import { ICheck, IChevron, IClock, ICopy, IDownload, IFolder, IRetry, IX } from "../shared/Icons";
import { api, filesUrl } from "../../lib/client";
import { FileTree } from "./FileTree";
import { resolveCanvasModes, type CanvasMode } from "../workspace/workbench-fsm";
import "./Canvas.css";

/**
 * 右侧大视图：代码、Markdown、网页、工作区文件都在这里显示。
 * 预览 / 完整源码 / 改动 三态完全正交解耦，支持 Tab 切换后保留当前查看模式与文件树展开态。
 */
export function Canvas(props: {
  sessionId: string;
  view: View;
  artifacts: Artifact[];
  /** 当前对话的消息：用来找出这个文件在本次对话里被改了哪些地方 */
  messages: StoredMessage[];
  refreshKey: unknown; // 会话消息变化时刷新文件内容（文件可能被再次写入）
  splitSource?: boolean;
  canImport?: boolean;
  initialMode?: CanvasMode;
  onModeChange?(mode: CanvasMode): void;
  initialTreeOpen?: boolean;
  onTreeOpenChange?(open: boolean): void;
  onLocateTurn?(): void;
  onBack?(): void;
  embeddedInTab?: boolean;
  onRevisionAvailability?(available: boolean | null): void;
  outputSwitch?: ReactNode;
  onOpenFile(path: string): void;
  onClose(): void;
}) {
  const { view } = props;
  const [copied, setCopied] = useState(false);
  const [treeOpen, setTreeOpen] = useState(Boolean(props.initialTreeOpen));
  const [refresh, setRefresh] = useState(0);
  // 文件树和正文必须一起失效，否则目录已经出现新文件，预览仍会保留先前的 404。
  const refreshKey = `${props.refreshKey}:${refresh}`;
  const refreshFiles = () => setRefresh((count) => count + 1);
  const treeId = useId();

  // 文件在本次对话里的改动（edit_file / write_file）
  const changes = useMemo(() => (view.type === "file" ? fileChanges(props.messages, view.path) : []), [view, props.messages]);
  const viewKey = JSON.stringify(view);

  const selectedArtifact = view.type === "artifact" ? props.artifacts.find((a) => a.id === view.id) : undefined;
  // Markdown 产出的聊天快照还能用于回看，右侧可编辑视图以工作区文件为准。
  const sourcePath = view.type === "file" ? view.path : selectedArtifact?.file ?? "";
  const { res: fileRes, setRes: setFileRes, reload } = useFile(props.sessionId, sourcePath, refreshKey, props.splitSource);
  const file = fileRes && "type" in fileRes ? fileRes : null;
  const missingFile = !!fileRes && "error" in fileRes && fileRes.error === "文件不存在";
  // 历史变更卡和旧的预览状态可能依旧保存文件路径。仅用本对话中完全匹配的快照恢复预览。
  const artifact = selectedArtifact ?? (view.type === "file" && missingFile
    ? props.artifacts.find((item) => item.file === view.path && !item.workspaceApp) : undefined);
  const filePath = view.type === "file" ? view.path : artifact?.kind === "markdown" ? sourcePath : "";
  const [saving, setSaving] = useState(false);
  const [taskError, setTaskError] = useState<{ id: string; text: string } | null>(null);
  const taskFile = file?.type === "file" && file.id && file.revision ? file : undefined;

  // 统一出标题、类型、内容
  const title = artifact ? artifact.title : view.type === "file" ? (view.path === "." ? "工作区" : view.path) : "";
  const ext = artifact ? artifactExt(artifact) : view.type === "file" ? (file?.type === "dir" ? "dir" : extOf(view.path)) : "";
  const loadingMarkdown = artifact?.kind === "markdown" && Boolean(filePath) && !fileRes;
  const content = loadingMarkdown ? ""
    : file?.type === "file" && (!artifact || (!file.binary && !file.truncated)) ? file.content : artifact?.content ?? "";
  const isDir = file?.type === "dir";
  const isBinaryFile = Boolean(file?.type === "file" && file.binary && !artifact);
  const isImageFile = Boolean(file?.type === "file" && /^(png|jpe?g|gif|webp|bmp|avif|pdf)$/.test(file.ext) && !artifact);

  // 整体改动：对话开始前 → 现在（现在的内容来自刚读到的文件）；对于 create_artifact 新建文件支持空基线回退
  const createdArtifact = view.type === "file" && changes.length === 0
    ? props.artifacts.find((item) => item.file === view.path && item.fileCreated && !item.workspaceApp)
    : undefined;
  const comparableFile = changes.length > 0 && file?.type === "file" && !file.binary && !file.truncated ? file : null;
  // 被移动、删除的文件仍能回看最后一次成功编辑。edit_file 只记录片段，不能冒充当前全文。
  const historicalChange = missingFile && !artifact ? changes.at(-1) : undefined;
  const original = useMemo(() => comparableFile ? originalOf(comparableFile.content, changes) : "", [changes, comparableFile]);
  const createdAfter = createdArtifact
    ? (file?.type === "file" && !file.binary && !file.truncated ? file.content : createdArtifact.content)
    : null;
  const total = useMemo(
    () => comparableFile
      ? diffStat(original, comparableFile.content)
      : createdAfter !== null
        ? diffStat("", createdAfter)
        : null,
    [comparableFile, original, createdAfter],
  );
  const artifactHasVersion = Boolean(artifact && !artifact.workspaceApp && (content !== artifact.content || artifact.sourceToolCallId));
  const hasDiff = Boolean(total || artifactHasVersion || historicalChange);
  const canPreview = !historicalChange && !isDir && (isPreviewable(ext) || isImageFile || isBinaryFile);
  const hasSource = !isDir && !isBinaryFile && !isImageFile;
  const split = Boolean(props.splitSource && isPreviewable(ext) && (file?.type === "file" && !file.binary || !!artifact && !loadingMarkdown));

  // view.source 不再在首帧依赖异步 hasDiff，先请求 diff，待文件加载完成后无 diff 再自动回退到 source
  const [requestedMode, setRequestedMode] = useState<CanvasMode | undefined>(() => (
    view.source ? "diff" : props.initialMode
  ));

  useEffect(() => {
    if (view.source) setRequestedMode("diff");
    else setRequestedMode(props.initialMode);
  }, [viewKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const defaultPreferred: CanvasMode | undefined = historicalChange ? "diff" : view.source
    ? "source"
    : (!canPreview && changes.some((c) => !c.isNew) ? "diff" : undefined);
  const { modes, active: mode } = resolveCanvasModes({
    canPreview,
    hasSource,
    hasDiff,
    requested: requestedMode,
    preferred: defaultPreferred,
  });

  const selectMode = (next: CanvasMode) => {
    setRequestedMode(next);
    props.onModeChange?.(next);
  };

  const toggleTree = () => {
    setTreeOpen((open) => {
      const next = !open;
      props.onTreeOpenChange?.(next);
      return next;
    });
  };

  const canRevise = view.type === "file" && !fileRes ? null
    : view.type === "file" && file?.type === "file" && !file.binary && file.size <= 1024 * 1024;
  const { onRevisionAvailability } = props;
  useEffect(() => onRevisionAvailability?.(canRevise), [canRevise, onRevisionAvailability, viewKey]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      /* 剪贴板不可用时忽略 */
    }
  };
  const download = () => {
    const name = view.type === "file" ? view.path.split("/").pop()! : `${safeName(title)}.${ext}`;
    const url = URL.createObjectURL(new Blob([content], { type: "text/plain;charset=utf-8" }));
    Object.assign(document.createElement("a"), { href: url, download: name }).click();
    URL.revokeObjectURL(url);
  };

  const toggleTask = async (itemStart: number, checked: boolean) => {
    const id = taskFile?.id;
    if (!id || saving) return;
    setSaving(true);
    setTaskError(null);
    try {
      const response = await fetch(filesUrl(props.sessionId), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, revision: taskFile.revision, itemStart, checked }),
      });
      const result = await response.json();
      if (response.status === 409) reload();
      if (!response.ok) throw new Error(result.error || "保存失败");
      setFileRes((current) => current && "type" in current && current.type === "file" &&
        current.id === id && current.revision === taskFile.revision
        ? { ...current, content: result.content, revision: result.revision, mtime: result.mtime, size: result.size }
        : current);
    } catch (error) {
      setTaskError({ id, text: error instanceof Error ? error.message : String(error) });
    } finally {
      setSaving(false);
    }
  };
  const tasks = taskFile ? { toggle: toggleTask, disabled: saving } : undefined;
  const markdownDownload = file?.type === "file" && file.id && /^(md|markdown)$/.test(ext)
    ? filesUrl(props.sessionId, { id: file.id, download: "1" })
    : undefined;

  if (artifact?.workspaceApp) {
    return <WorkspaceAppCanvas {...artifact.workspaceApp} title={artifact.title} outputSwitch={props.outputSwitch} embeddedInTab={props.embeddedInTab} onBack={props.onBack} onClose={props.onClose} />;
  }

  const sourceContent = file?.type === "file" && !file.binary && !file.truncated ? file.content : artifact?.content ?? "";
  const diffView = historicalChange
    ? <>
        <div role="status" className="canvas-source-note">
          当前路径已不存在，以下是最后一次{historicalChange.tool === "edit_file" ? "编辑片段" : "写入记录"}。
        </div>
        <FileDiff before={historicalChange.before} after={historicalChange.after} lang={filePath} />
      </>
    : artifact
    ? sourcePath && !fileRes
      ? <div className="view-empty" role="status">读取改动…</div>
      : <ArtifactDiffView sessionId={props.sessionId} artifact={artifact} content={sourceContent} lang={artifact.language || ext} />
    : comparableFile
      ? <FileDiff before={original} after={comparableFile.content} lang={filePath} />
      : createdAfter !== null
        ? <FileDiff before="" after={createdAfter} lang={filePath} />
        : <div className="view-empty">当前文件暂无可对比的改动记录。</div>;

  const breadcrumbPath = view.type === "file" ? view.path : artifact?.file ?? "";
  const crumbParts = breadcrumbPath && breadcrumbPath !== "." ? breadcrumbPath.split("/").filter(Boolean) : [];
  const crumbName = crumbParts.length ? crumbParts[crumbParts.length - 1] : title;
  const crumbDirs = crumbParts.length > 1 ? crumbParts.slice(0, -1) : [];
  const openTreeFile = (path: string) => {
    if (view.type === "file" && path === view.path) refreshFiles();
    else props.onOpenFile(path);
  };

  return (
    <section className="viewer">
      <div className={props.embeddedInTab ? "viewer-subbar" : "viewer-head"}>
        {props.embeddedInTab && (
          <div className="viewer-breadcrumb" title={breadcrumbPath || title}>
            {crumbDirs.map((seg, idx) => {
              const dir = crumbDirs.slice(0, idx + 1).join("/");
              return (
                <span key={dir} className="viewer-crumb-seg">
                  <button type="button" className="viewer-crumb-link ellipsis" title={dir} aria-label={`打开目录 ${dir}`}
                    onClick={() => props.onOpenFile(dir)}>{seg}</button>
                  <span className="viewer-crumb-sep" aria-hidden>›</span>
                </span>
              );
            })}
            <span className="viewer-crumb-file">
              {isDir ? <IFolder width={14} height={14} aria-hidden /> : breadcrumbPath && breadcrumbPath !== "." && <FileExtBadge path={breadcrumbPath} />}
              <span className="viewer-crumb-name ellipsis">{crumbName}</span>
            </span>
          </div>
        )}
        {!props.embeddedInTab && <>
          {props.onBack && (
            <button type="button" className="icon-btn viewer-back" onClick={props.onBack} title="返回列表" aria-label="返回列表">
              <IChevron width={14} height={14} aria-hidden />
            </button>
          )}
          <KindIcon kind={isDir ? "folder" : iconForExt(ext)} tile className="viewer-icon" />
          <div className="viewer-title">
            <div className={`ellipsis ${view.type === "file" ? "mono" : ""}`}>{title}</div>
            {artifact?.file && file?.type === "file" && <div className="viewer-sub ellipsis" title={artifact.file}>已保存到 {artifact.file}</div>}
            {artifact && (!artifact.file || (fileRes && !file)) && <div className="viewer-sub">会话快照 · 可下载</div>}
            {file?.type === "file" && (
              <div className="viewer-sub">
                {fmtSize(file.size)} · {new Date(file.mtime).toLocaleString()}
                {file.truncated && " · 已截断"}
              </div>
            )}
          </div>
          {ext && !isDir && <span className="tag">{ext.toUpperCase()}</span>}
          <div className="spacer" />
        </>}
        {!split && modes.length > 1 && (
          <div className="seg text canvas-mode-seg" role="tablist" aria-label="查看模式">
            {modes.includes("preview") && (
              <button type="button" role="tab" aria-selected={mode === "preview"} className={mode === "preview" ? "on" : ""} onClick={() => selectMode("preview")}>
                预览
              </button>
            )}
            {modes.includes("source") && (
              <button type="button" role="tab" aria-selected={mode === "source"} className={mode === "source" ? "on" : ""} onClick={() => selectMode("source")}>
                源码
              </button>
            )}
            {modes.includes("diff") && (
              <button type="button" role="tab" aria-selected={mode === "diff"} className={mode === "diff" ? "on" : ""} onClick={() => selectMode("diff")} title="查看本次改动差异">
                改动
                {total && (
                  <span className="tab-stat">
                    <b className="add">+{total.add}</b>
                    <b className="del">-{total.del}</b>
                  </span>
                )}
              </button>
            )}
          </div>
        )}
        {props.embeddedInTab && sourcePath && (
          <button type="button" className="icon-btn" onClick={refreshFiles} title="刷新文件" aria-label="刷新文件">
            <IRetry width={14} height={14} />
          </button>
        )}
        {props.onLocateTurn && (
          <button type="button" className="icon-btn" onClick={props.onLocateTurn} title="定位到生成轮次" aria-label="定位到生成轮次">
            <IClock width={15} height={15} />
          </button>
        )}
        {file?.type === "file" && file.binary && (
          <a className="icon-btn" href={filesUrl(props.sessionId, { path: file.path, download: "1" })} download title="下载">
            <IDownload />
          </a>
        )}
        {(content || markdownDownload) && (
          <>
            <button type="button" className="icon-btn" onClick={copy} title="复制">
              {copied ? <ICheck /> : <ICopy />}
            </button>
            {markdownDownload ? (
              <a className="icon-btn" href={markdownDownload} download title="下载"><IDownload /></a>
            ) : (
              <button type="button" className="icon-btn" onClick={download} title="下载"><IDownload /></button>
            )}
          </>
        )}
        {props.sessionId && (
          <button type="button" className="icon-btn canvas-tree-toggle" onClick={toggleTree}
            aria-expanded={treeOpen} aria-controls={treeId} aria-label={treeOpen ? "收起文件树" : "显示文件树"}
            title={treeOpen ? "收起文件树" : "显示文件树"}>
            <IFolder />
          </button>
        )}
        {!props.embeddedInTab && props.outputSwitch}
        {!props.embeddedInTab && (
          <button type="button" className="icon-btn" onClick={props.onClose} title="关闭 Esc">
            <IX />
          </button>
        )}
      </div>

      <div className="canvas-content">
        <aside className="canvas-file-tree" id={treeId} aria-label="当前对话文件树" hidden={!treeOpen}>
          {treeOpen && <>
            <div className="canvas-file-tree-head">
              <span>当前对话文件</span>
              <button type="button" className="icon-btn" title="刷新文件树" aria-label="刷新文件树" onClick={refreshFiles}>
                <IRetry width={14} height={14} aria-hidden />
              </button>
            </div>
            <FileTree key={props.sessionId} sessionId={props.sessionId} activePath={sourcePath}
              canImport={Boolean(props.canImport)} refreshKey={refreshKey} onOpen={openTreeFile} />
          </>}
        </aside>
        <div className={split ? "viewer-body subagent-output-split" : "viewer-body"} key={viewKey}>
          {taskError?.id === taskFile?.id && taskError && <div className="set-hint" role="status">{taskError.text}</div>}
          {split ? <>
            <section aria-label="产出物预览">
              <div className="subagent-output-label">预览</div>
              {filePath && !artifact ? <FileBody sessionId={props.sessionId} path={filePath} res={fileRes} raw={false} onOpen={props.onOpenFile} />
                : ext === "svg" ? <SvgFrame svg={content} title={title} />
                : ext === "html" || ext === "htm" ? <iframe className="frame" sandbox="allow-scripts allow-forms allow-modals" srcDoc={content} title={title} />
                : <div className="doc"><Markdown text={content} /></div>}
            </section>
            <section aria-label="源码与改动">
              <div className="subagent-output-label subagent-output-label-bar">
                <span>{hasDiff && mode === "diff" ? "改动" : "源码"}</span>
                {hasDiff && (
                  <div className="seg text subagent-split-seg">
                    <button type="button" className={mode !== "diff" ? "on" : ""} onClick={() => selectMode("source")}>源码</button>
                    <button type="button" className={mode === "diff" ? "on" : ""} onClick={() => selectMode("diff")}>改动</button>
                  </div>
                )}
              </div>
              {hasDiff && mode === "diff" ? diffView : <CodeLines text={content} lang={artifact?.language || filePath || ext} />}
            </section>
          </> : loadingMarkdown ? (
            <div className="view-empty">读取中…</div>
          ) : mode === "diff" ? (
            diffView
          ) : mode === "source" ? (
            artifact ? (
              <CodeLines text={content} lang={artifact.language || ext} />
            ) : view.type === "file" ? (
              <FileBody sessionId={props.sessionId} path={view.path} res={fileRes} raw onOpen={props.onOpenFile} tasks={tasks} />
            ) : (
              <div className="view-empty">内容已不存在</div>
            )
          ) : artifact ? (
            artifact.kind === "html" ? (
              <iframe className="frame" sandbox="allow-scripts allow-forms allow-modals" srcDoc={content} title={artifact.title} />
            ) : ext === "svg" ? (
              <SvgFrame svg={content} title={artifact.title} />
            ) : artifact.kind === "markdown" ? (
              <div className="doc">
                <Markdown text={content} tasks={tasks} />
              </div>
            ) : (
              <CodeLines text={content} lang={artifact.language || ext} />
            )
          ) : view.type === "file" ? (
            <FileBody sessionId={props.sessionId} path={view.path} res={fileRes} raw={false} onOpen={props.onOpenFile} tasks={tasks} />
          ) : (
            <div className="view-empty">内容已不存在</div>
          )}
        </div>
      </div>
    </section>
  );
}

const isPreviewable = (ext: string) => ["md", "markdown", "html", "htm", "svg"].includes(ext);

/** 仅在「改动」模式中请求历史版本，与「完整源码」模式彻底解耦。 */
function ArtifactDiffView({ sessionId, artifact, content, lang }: { sessionId: string; artifact: Artifact; content: string; lang: string }) {
  if (content !== artifact.content) return <FileDiff before={artifact.content} after={content} lang={lang} />;
  return <ArtifactVersionDiff sessionId={sessionId} artifact={artifact} lang={lang} />;
}

function ArtifactVersionDiff({ sessionId, artifact, lang }: { sessionId: string; artifact: Artifact; lang: string }) {
  const [comparison, setComparison] = useState<{ before: string | null; after: string } | null>(null);
  const [error, setError] = useState("");
  const { id, content: snapshot, sourceToolCallId } = artifact;
  useEffect(() => {
    const controller = new AbortController();
    setComparison(null);
    setError("");
    api.artifactSource(sessionId, id, controller.signal).then((result) => {
      if (!controller.signal.aborted) setComparison(result);
    }).catch(() => {
      if (!controller.signal.aborted) setError("无法读取版本差异，请切到「源码」查看完整内容。");
    });
    return () => controller.abort();
  }, [sessionId, id, snapshot, sourceToolCallId]);

  if (comparison?.after === snapshot && comparison.before !== null) {
    return <FileDiff before={comparison.before} after={snapshot} lang={lang} />;
  }
  if (!comparison && !error) return <div className="view-empty" role="status">读取版本差异…</div>;
  return <div className="canvas-source-note" role="status">{error || "此产出缺少可对比的旧版本，请切到「源码」查看完整内容。"}</div>;
}

function safeName(s: string) {
  return s.replace(/[\\/:*?"<>|]+/g, "_").slice(0, 60) || "artifact";
}
