"use client";

import { useState, type FormEvent } from "react";
import { IGlobe, IRetry } from "../shared/Icons";
import "./BrowserPage.css";

/**
 * 浏览器标准模块页：内置网页预览（Web Browser Tab）。
 * 受浏览器同源与 X-Frame-Options/CSP 安全策略限制，禁止内嵌的站点可通过右上角新窗口打开。
 */
export function BrowserPage(props: {
  url: string;
  onNavigate(url: string, title: string): void;
}) {
  const [input, setInput] = useState(props.url);
  const [reloadKey, setReloadKey] = useState(0);
  const [error, setError] = useState("");

  function submit(e: FormEvent) {
    e.preventDefault();
    let value = input.trim();
    if (!value) return;
    if (!/^[a-z][a-z\d+.-]*:/i.test(value)) value = `https://${value}`;
    const parsed = URL.canParse(value) ? new URL(value) : null;
    if (!parsed || !["http:", "https:"].includes(parsed.protocol)) {
      setError("请输入有效的 http:// 或 https:// 网址");
      return;
    }
    setError("");
    setInput(parsed.href);
    props.onNavigate(parsed.href, parsed.host || parsed.href);
  }

  return (
    <section className="mod-page browser-page" aria-label="浏览器">
      <form className="browser-bar" onSubmit={submit}>
        <IGlobe width={14} height={14} aria-hidden />
        <input
          type="text"
          aria-label="网址"
          placeholder="输入 http:// 或 https:// 网址并回车…"
          value={input}
          onChange={(e) => { setInput(e.target.value); setError(""); }}
        />
        {props.url && (
          <>
            <button type="button" className="icon-btn" title="刷新" aria-label="刷新"
              onClick={() => setReloadKey((k) => k + 1)}>
              <IRetry width={13} height={13} />
            </button>
            <a className="browser-ext-link" href={props.url} target="_blank" rel="noopener noreferrer" title="在系统浏览器打开">
              新窗口
            </a>
          </>
        )}
      </form>
      {error && <div className="browser-error" role="status">{error}</div>}
      <div className="browser-body">
        {props.url ? (
          <>
            <iframe
              key={`${props.url}:${reloadKey}`}
              className="browser-frame"
              src={props.url}
              sandbox="allow-scripts allow-forms allow-same-origin allow-popups"
              referrerPolicy="no-referrer"
              title={props.url}
            />
            <div className="browser-hint">若页面空白，可能是目标站点禁止 iframe 内嵌，可点右上角「新窗口」打开。</div>
          </>
        ) : (
          <div className="browser-empty">
            <IGlobe width={22} height={22} aria-hidden />
            <p>输入网址即可在当前页签内预览网页</p>
          </div>
        )}
      </div>
    </section>
  );
}
