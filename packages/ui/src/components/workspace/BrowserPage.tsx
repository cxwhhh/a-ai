"use client";

import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { browserKeys, type BrowserInput } from "../../../../protocol/src/browser";
import { api } from "../../lib/client";
import "./BrowserPage.css";

/** 展示隔离浏览器实际绘制的视口。网页脚本、Cookie 和导航历史都留在临时浏览器内。 */
export function BrowserPage({ url, searchQuery, ref, onLocation }: {
  url: string;
  searchQuery?: string;
  ref: Ref<{ back(): void }>;
  onLocation(host: string, canGoBack: boolean): void;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const send = useRef<(input: BrowserInput) => void>(() => {});
  const [retry, setRetry] = useState(0);
  const [image, setImage] = useState("");
  const [error, setError] = useState("");
  const location = useRef(onLocation);
  location.current = onLocation;
  useImperativeHandle(ref, () => ({ back: () => send.current({ kind: "back" }) }), []);

  useEffect(() => {
    const element = viewport.current!;
    const controller = new AbortController();
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, "0")).join("");
    const inputs: BrowserInput[] = [];
    let timer: ReturnType<typeof setTimeout>;
    let opened = false;
    let stopped = false;
    let busy = false;
    let lastAction = Date.now();
    let lastHost = "";
    let back = false;
    setError("");
    setImage("");
    location.current("", false);

    // 同时只请求一帧，滚轮合并、按键保序。静止时逐渐放慢，输入或改变宽度立即唤醒。
    function schedule(delay: number) {
      if (busy || stopped || document.hidden) return;
      clearTimeout(timer);
      timer = setTimeout(pump, delay);
    }
    async function pump() {
      if (busy || stopped || !element.clientWidth || !element.clientHeight) return;
      busy = true;
      const size = { width: element.clientWidth, height: element.clientHeight };
      try {
        const frame = await api.browser(opened
          ? { action: "frame", id, ...size, inputs: inputs.splice(0, 24) }
          : { action: "open", id, ...size, url, query: url ? undefined : searchQuery }, controller.signal);
        if (stopped || !frame) return;
        if (!opened) lastAction = Date.now();
        opened = true;
        setImage("data:image/jpeg;base64," + frame.image);
        if (lastHost !== frame.host || back !== frame.canGoBack) {
          lastHost = frame.host;
          back = frame.canGoBack;
          location.current(lastHost, back);
        }
      } catch (err) {
        if (stopped) return;
        stopped = true;
        setError(err instanceof Error ? err.message : "网页加载失败");
      } finally {
        busy = false;
      }
      const idle = Date.now() - lastAction;
      schedule(inputs.length ? 0 : idle < 2000 ? 100 : idle < 10000 ? 500 : 3000);
    }

    send.current = (input) => {
      if (!opened || stopped) return;
      const prev = inputs.at(-1);
      if (prev?.kind === "scroll" && input.kind === "scroll") {
        prev.delta = Math.max(-3000, Math.min(3000, prev.delta + input.delta));
      } else if (prev?.kind === "text" && input.kind === "text" && prev.text.length + input.text.length <= 1000) {
        prev.text += input.text;
      } else {
        inputs.push(input);
      }
      lastAction = Date.now();
      schedule(0);
    };
    const resize = new ResizeObserver(() => schedule(0));
    resize.observe(element);
    const visibility = () => {
      if (document.hidden) clearTimeout(timer);
      else schedule(0);
    };
    document.addEventListener("visibilitychange", visibility);
    schedule(0);
    return () => {
      stopped = true;
      clearTimeout(timer);
      resize.disconnect();
      document.removeEventListener("visibilitychange", visibility);
      controller.abort();
      if (opened) void api.browser({ action: "close", id }).catch(() => {});
    };
  }, [url, searchQuery, retry]);

  function point(event: { clientX: number; clientY: number }) {
    const bounds = viewport.current!.getBoundingClientRect();
    return { x: (event.clientX - bounds.left) / bounds.width, y: (event.clientY - bounds.top) / bounds.height };
  }

  return (
    <div ref={viewport} className="browser-page" aria-label="浏览器" role="region">
      {error ? (
        <div className="browser-search-feedback" role="alert">
          <p>{error}</p>
          <button type="button" className="btn" onClick={() => setRetry(n => n + 1)}>重试</button>
        </div>
      ) : !image ? (
        <div className="panel-empty" role="status">正在打开网页…</div>
      ) : (
        <>
          <img className="browser-viewport" src={image} alt="网页内容" draggable={false}
            onClick={e => {
              editor.current?.focus({ preventScroll: true });
              send.current({ kind: "click", ...point(e) });
            }}
            onWheel={e => send.current({ kind: "scroll", ...point(e), delta: Math.max(-3000, Math.min(3000, e.deltaY)) })}
          />
          {/* 让系统输入法先完成组词，只转发最终文本，避免拼音和汉字重复进入搜索框。 */}
          <textarea ref={editor} className="browser-keyboard" aria-label="网页键盘输入" autoComplete="off"
            onCompositionEnd={e => {
              if (e.currentTarget.value) send.current({ kind: "text", text: e.currentTarget.value.slice(0, 1000) });
              e.currentTarget.value = "";
            }}
            onKeyDown={e => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              const key = (e.metaKey || e.ctrlKey) && e.key === "a" ? "ControlOrMeta+a" : e.key;
              if (browserKeys.includes(key)) {
                e.preventDefault();
                e.stopPropagation();
                send.current({ kind: "key", key });
              }
            }}
            onInput={e => {
              if ((e.nativeEvent as InputEvent).isComposing) return;
              const text = e.currentTarget.value;
              if (text) send.current({ kind: "text", text: text.slice(0, 1000) });
              e.currentTarget.value = "";
            }}
          />
        </>
      )}
    </div>
  );
}
