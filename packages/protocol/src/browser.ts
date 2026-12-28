/** 右栏只传递视口操作和图像，不接受任意脚本、选择器或浏览器调试命令。 */
export type BrowserInput =
  | { kind: "click"; x: number; y: number }
  | { kind: "scroll"; x: number; y: number; delta: number }
  | { kind: "text"; text: string }
  | { kind: "key"; key: string }
  | { kind: "back" };

export type BrowserRequest =
  | { action: "open"; id: string; width: number; height: number; url: string; query?: string }
  | { action: "frame"; id: string; width: number; height: number; inputs: BrowserInput[] }
  | { action: "close"; id: string };

/** 仅传递当前可见的公开站点主机名，链接中的查询参数不会写入标签标题。 */
export type BrowserFrame = { image: string; host: string; canGoBack: boolean };

export const browserKeys = ["Enter", "Backspace", "Delete", "Escape", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown",
  "Home", "End", "PageUp", "PageDown", "ControlOrMeta+a"];

/** 直接进入搜索引擎网页，中文和 &、# 等字符都按一个查询参数处理。 */
export function searchPageUrl(query: string, engine: "google" | "baidu" = "google") {
  const google = engine === "google";
  const url = new URL(google ? "https://www.google.com/search" : "https://www.baidu.com/s");
  url.searchParams.set(google ? "q" : "wd", query.trim());
  return url.href;
}
