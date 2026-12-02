"use client";
import type { ArtifactMeta } from "../../../../protocol/src/lib/shared";

/** 办公卡片轮播支持展示的四种微缩办公类型。 */
export type OfficeSlideKind = "chart" | "spreadsheet" | "slides" | "flow";

/** 网页卡片悬停浮现场景：极简浏览器顶栏 + 首屏渐变块 + 双列卡片骨架。 */
export function WebMiniScene() {
  return (
    <span className="art-mini-win">
      <span className="art-mini-bar">
        <i />
        <i />
        <i />
        <span className="art-mini-addr" />
      </span>
      <span className="art-mini-web-body">
        <span className="art-mini-web-hero">
          <span className="art-mini-web-hero-copy">
            <span className="art-mini-line w-80 accent" />
            <span className="art-mini-line w-60" />
          </span>
          <span className="art-mini-web-hero-thumb" />
        </span>
        <span className="art-mini-web-tiles">
          <span className="art-mini-web-tile">
            <span className="art-mini-line w-75" />
            <span className="art-mini-line w-full" />
          </span>
          <span className="art-mini-web-tile">
            <span className="art-mini-line w-66" />
            <span className="art-mini-line w-80" />
          </span>
        </span>
      </span>
    </span>
  );
}

/** 文档卡片悬停浮现场景：微斜三层叠纸 + 产品方案刊头与分隔线。 */
export function DocMiniScene() {
  return (
    <span className="art-mini-stack">
      <span className="art-mini-sheet b2" />
      <span className="art-mini-sheet b1" />
      <span className="art-mini-sheet f">
        <span className="art-mini-doc-rule" />
        <span className="art-mini-doc-title">产品方案</span>
        <span className="art-mini-doc-copy">
          <span className="art-mini-line w-full" />
          <span className="art-mini-line w-80" />
          <span className="art-mini-line w-92" />
          <span className="art-mini-line w-66" />
        </span>
      </span>
    </span>
  );
}

/** 代码卡片悬停浮现场景：深色终端窗口 + 启动命令回显 + 光标块。 */
export function CodeMiniScene() {
  return (
    <span className="art-mini-win is-dark">
      <span className="art-mini-bar">
        <i />
        <i />
        <i />
      </span>
      <span className="art-mini-term-body">
        <span>
          <em>$</em> npm run dev
        </span>
        <span className="ok">✓ ready 1.2s</span>
        <span>
          <em>$</em> <span className="art-mini-cursor" />
        </span>
      </span>
    </span>
  );
}

/** 办公卡片轮播内部主体：按当前幻灯片切换图表 / 表格 / 演示文稿 / 流程图。 */
export function OfficeMiniSlideBody({ kind }: { kind: OfficeSlideKind }) {
  if (kind === "chart") {
    return (
      <span className="art-mini-chart-bars">
        <i style={{ height: "42%", background: "#818cf8" }} />
        <i style={{ height: "68%", background: "#6366f1" }} />
        <i style={{ height: "54%", background: "#818cf8" }} />
        <i style={{ height: "90%", background: "linear-gradient(180deg, #6366f1, #a855f7)" }} />
      </span>
    );
  }
  if (kind === "spreadsheet") {
    return (
      <span className="art-mini-xlsx-grid">
        {Array.from({ length: 12 }, (_, index) => (
          <i key={index} className={index < 4 || index % 4 === 0 ? "head" : undefined} />
        ))}
      </span>
    );
  }
  if (kind === "slides") {
    return (
      <span className="art-mini-ppt">
        <span className="art-mini-ppt-rail">
          <i className="active" />
          <i />
        </span>
        <span className="art-mini-ppt-canvas">
          <span className="art-mini-line w-75 ppt-head" />
          <span className="art-mini-ppt-figure" />
        </span>
      </span>
    );
  }
  return (
    <span className="art-mini-flow">
      <i className="node start" />
      <i className="edge" />
      <i className="node branch" />
      <i className="edge" />
      <i className="node end" />
    </span>
  );
}

/** 为单一类型新建卡（网页 / 文档 / 代码）渲染对应悬停内页场景。 */
export function CreationScene({ kind }: { kind: ArtifactMeta["kind"] }) {
  if (kind === "html") return <WebMiniScene />;
  if (kind === "markdown") return <DocMiniScene />;
  return <CodeMiniScene />;
}
