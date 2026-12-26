"use client";

import type { View } from "../../../../protocol/src/lib/outputs";
import { isImage } from "../../../../protocol/src/lib/attachments";
import { filesUrl } from "../../lib/client";
import { IFile, IFolder, IGlobe, IPlus } from "../shared/Icons";
import type { SessionContextSummary } from "./session-context";
import "./SourcesPage.css";

/**
 * 浏览器标准模块页：引用源与附件（Sources）。
 * 统一汇聚用户上传附件、已读取文件、浏览目录与抓取网页。
 */
export function SourcesPage(props: {
  sessionId: string;
  sources: SessionContextSummary["sources"];
  onOpenView(view: View, title?: string): void;
  onOpenBrowser(url: string): void;
  onAttach?(): void;
}) {
  const { attachments, used, total } = props.sources;

  return (
    <section className="mod-page sources-page" aria-label="引用源">
      <div className="sources-bar">
        <span className="sources-title">引用源 · {total}</span>
        {props.onAttach && (
          <button type="button" className="sources-add-btn" onClick={props.onAttach}>
            <IPlus width={12} height={12} />
            <span>添加附件</span>
          </button>
        )}
      </div>

      <div className="sources-scroll">
        {total === 0 ? (
          <div className="sources-empty">
            <IFile width={20} height={20} aria-hidden />
            <p>本会话上传的附件、读取的文件与抓取的网页会出现在这里</p>
          </div>
        ) : (
          <>
            {attachments.length > 0 && (
              <div className="sources-group">
                <div className="sources-sec-title">上传附件 · {attachments.length}</div>
                <div className="sources-list">
                  {attachments.map((path) => {
                    const name = path.split("/").pop() || path;
                    const img = isImage(path) && props.sessionId;
                    return (
                      <button key={path} type="button" className="sources-row" title={path}
                        onClick={() => props.onOpenView({ type: "file", path }, name)}>
                        {img ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img className="sources-thumb" src={filesUrl(props.sessionId, { path, raw: "1" })} alt="" />
                        ) : (
                          <IFile width={14} height={14} aria-hidden />
                        )}
                        <span className="ellipsis sources-name">{name}</span>
                        <span className="sources-tag">附件</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {used.length > 0 && (
              <div className="sources-group">
                <div className="sources-sec-title">已引用上下文 · {used.length}</div>
                <div className="sources-list">
                  {used.map((u) => (
                    <button key={u.key} type="button" className="sources-row" title={u.detail}
                      onClick={() => {
                        if (u.view) props.onOpenView(u.view, u.detail.split("/").pop() || u.detail);
                        else if (u.href) props.onOpenBrowser(u.href);
                      }}>
                      {u.icon === "web" ? <IGlobe width={14} height={14} aria-hidden />
                        : u.icon === "folder" ? <IFolder width={14} height={14} aria-hidden />
                        : <IFile width={14} height={14} aria-hidden />}
                      <span className="ellipsis sources-name mono">{u.detail}</span>
                      <span className="sources-tag">{u.label}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}
