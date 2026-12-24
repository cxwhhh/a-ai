"use client";
import { useEffect, useState } from "react";
import type { ArtifactMeta } from "../../../../protocol/src/lib/shared";
import { CreationIllustration } from "./CreationIllustrations";
import { CreationScene, OfficeMiniSlideBody, type OfficeSlideKind } from "./CreationScenes";
import "./CreationCards.css";

interface CreationCardSpec {
  k: ArtifactMeta["kind"];
  tone: string;
  label: string;
  tag: string;
  text: string;
}

interface OfficeSlideSpec {
  k: OfficeSlideKind;
  label: string;
  slideTitle: string;
  text: string;
}

const CREATE_CARDS: readonly CreationCardSpec[] = [
  { k: "html", tone: "art-tone-web", label: "网页", tag: "HTML", text: "帮我做一个网页：" },
  { k: "markdown", tone: "art-tone-doc", label: "文档", tag: "Markdown", text: "帮我写一份文档：" },
  { k: "code", tone: "art-tone-code", label: "代码", tag: "脚本 · 组件", text: "帮我写一段代码：" },
];

const OFFICE_SLIDES: readonly OfficeSlideSpec[] = [
  { k: "chart", label: "图表", slideTitle: "图表 · SVG", text: "帮我做一个图表：" },
  { k: "spreadsheet", label: "表格", slideTitle: "表格 · XLSX", text: "帮我制作一个 Excel 表格（.xlsx）：" },
  { k: "slides", label: "演示文稿", slideTitle: "幻灯片 · PPTX", text: "帮我制作一份 PowerPoint 演示文稿（.pptx）：" },
  { k: "flow", label: "流程图", slideTitle: "流程图 · SVG", text: "帮我画一个 SVG 流程图：" },
];

/** 单类新建卡片（网页 / 文档 / 代码）：淡彩丝缎插画封面，悬停或聚焦空间浮现对应微缩场景。 */
export function CreationCard({ spec, onCreate }: {
  spec: CreationCardSpec;
  onCreate(text: string): void;
}) {
  return (
    <button
      type="button"
      className={`art-create-card ${spec.tone}`}
      title={`新建${spec.label}`}
      onClick={() => onCreate(spec.text)}
    >
      <span className="art-create-frame" aria-hidden>
        <span className="art-create-cover">
          <CreationIllustration kind={spec.k} />
        </span>
        <span className="art-create-scene">
          <CreationScene kind={spec.k} />
        </span>
      </span>
      <span className="art-create-meta">
        <span className="art-create-label">{spec.label}</span>
        <span className="art-create-tag">{spec.tag}</span>
      </span>
    </button>
  );
}

/** 办公新建卡片：保留四合一轮播切换与触屏首次轻点展开，点击按当前轮播类型发起创建。 */
export function OfficeCreationCard({ onCreate }: { onCreate(text: string): void }) {
  const [activeIndex, setActiveIndex] = useState(0);
  const [focused, setFocused] = useState(false);
  const [touchOpen, setTouchOpen] = useState(false);
  const active = OFFICE_SLIDES[activeIndex];

  useEffect(() => {
    if (focused) return;
    const timer = window.setTimeout(() => {
      setActiveIndex((prev) => (prev + 1) % OFFICE_SLIDES.length);
    }, 1800);
    return () => window.clearTimeout(timer);
  }, [activeIndex, focused]);

  return (
    <div
      className="art-create-office art-tone-office"
      data-touch-open={touchOpen}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          setFocused(false);
          setTouchOpen(false);
        }
      }}
    >
      <button
        type="button"
        className="art-create-card"
        aria-label={`办公，创建${active.label}`}
        onClick={(event) => {
          // 触屏设备无悬停态：第一次轻点先展开空间浮现与轮播点，第二次再按当前预览类型创建。
          if (!touchOpen && event.nativeEvent instanceof PointerEvent && event.nativeEvent.pointerType === "touch") {
            setTouchOpen(true);
            return;
          }
          onCreate(active.text);
        }}
      >
        <span className="art-create-frame" aria-hidden>
          <span className="art-create-cover">
            <CreationIllustration kind="office" />
          </span>
          <span className="art-create-scene">
            <span className="art-mini-win">
              <span className="art-mini-office-head">
                <span>{active.slideTitle}</span>
                <span className="art-mini-office-ind" />
              </span>
              <span className="art-mini-office-body">
                {OFFICE_SLIDES.map((item, index) => (
                  <span key={item.k} className="art-mini-office-slide" data-active={index === activeIndex}>
                    <OfficeMiniSlideBody kind={item.k} />
                  </span>
                ))}
              </span>
            </span>
          </span>
        </span>
        <span className="art-create-meta">
          <span className="art-create-label">办公</span>
          <span className="art-create-tag">表格 · PPT</span>
        </span>
      </button>

      <div className="art-office-dots" role="group" aria-label="切换办公预览">
        {OFFICE_SLIDES.map((item, index) => (
          <button
            key={item.k}
            type="button"
            aria-label={`预览${item.label}`}
            title={item.label}
            aria-pressed={index === activeIndex}
            onClick={() => setActiveIndex(index)}
          />
        ))}
      </div>
    </div>
  );
}

/** 产出物页顶部「创建新内容」四张卡片区域。 */
export function CreationCardsSection({ onCreate }: { onCreate(text: string): void }) {
  return (
    <>
      <div className="art-create-title">创建新内容</div>
      <div className="art-create-grid">
        {CREATE_CARDS.map((spec) => (
          <CreationCard key={spec.k} spec={spec} onCreate={onCreate} />
        ))}
        <OfficeCreationCard onCreate={onCreate} />
      </div>
    </>
  );
}
