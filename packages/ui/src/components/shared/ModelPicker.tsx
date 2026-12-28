"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  currentOption,
  MODEL_VENDORS,
  reasoningOptions,
  visibleModelOptions,
  type ModelOption,
  type ModelVendorId,
  type Settings,
} from "../../../../protocol/src/lib/settings";
import type { ReasoningEffort } from "../../../../protocol/src/agent-events";
import { InputGroupButton } from "../shadcn/input-group";
import { IChevron, ISearch, IX } from "./Icons";
import { VendorIcon } from "./VendorIcon";
import { cx } from "../../utils/cx";
import "../chat/ComposerBar.css";

export const EFFORT_LABEL: Record<ReasoningEffort, string> = {
  default: "默认", low: "低", medium: "中", high: "高", xhigh: "极高", max: "最高",
};

const VENDOR_ORDER = MODEL_VENDORS.map((v) => v.id);
const VENDOR_LABEL = Object.fromEntries(MODEL_VENDORS.map((v) => [v.id, v.label])) as Record<ModelVendorId, string>;
const fmtK = (n: number) => (n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}K` : String(n));

/** 控制弹层挂载与双动画帧进出场状态，确保每次打开与关闭都完整播放过渡动画。 */
export function usePopStage(open: boolean, closeMs = 150) {
  const [mounted, setMounted] = useState(open);
  const [entered, setEntered] = useState(false);
  useEffect(() => {
    if (open) {
      setMounted(true);
      const raf = requestAnimationFrame(() => requestAnimationFrame(() => setEntered(true)));
      return () => cancelAnimationFrame(raf);
    }
    setEntered(false);
    const t = window.setTimeout(() => setMounted(false), closeMs);
    return () => window.clearTimeout(t);
  }, [open, closeMs]);
  return { mounted, entered };
}

/**
 * 1:1 共享双栏模型与思考强度选择器：
 * 主对话 ComposerBar 与子 Agent 控制台复用同一组件，保证交互逻辑、厂商栏、快速搜索与「更快↔更聪明」滑块完全一致。
 * 可选 followMain 用于子 Agent 控制台一键切换为「跟随主对话模型」。
 */
export function ModelSelector(props: {
  settings: Settings;
  onPickModel(value: string): void;
  onPickEffort(value: ReasoningEffort): void;
  onManage(): void;
  modelDisabled?: boolean;
  streaming?: boolean;
  followMain?: { active: boolean; label?: string; onSelect(): void };
}) {
  const [open, setOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [activeVendor, setActiveVendor] = useState<ModelVendorId>("openai");
  const [effortExpanded, setEffortExpanded] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number; maxHeight: number } | null>(null);
  const [effortPos, setEffortPos] = useState<{ top: number; left: number } | null>(null);
  const [dragEffort, setDragEffort] = useState<ReasoningEffort | null>(null);
  const mainStage = usePopStage(open, 150);
  const effortStage = usePopStage(open && effortExpanded, 140);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const effortBtnRef = useRef<HTMLButtonElement>(null);
  const effortPopRef = useRef<HTMLDivElement>(null);
  const sliderRef = useRef<HTMLDivElement>(null);
  const draggingSlider = useRef(false);
  const dragStartXRef = useRef(0);
  const hasDraggedRef = useRef(false);
  const liveTRef = useRef<number | null>(null);
  const lastDragEffortRef = useRef<ReasoningEffort | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listId = useId();
  const effortPopId = useId();

  const { currentModel, reasoningEffort } = props.settings;
  const current = currentOption(props.settings);
  const following = Boolean(props.followMain?.active);
  const modelLabel = following
    ? (props.followMain?.label ?? `跟随主模型 · ${current.value === currentModel ? current.label : "不可用"}`)
    : (current.value === currentModel ? current.label : "模型不可用");
  const efforts = reasoningOptions(props.settings, currentModel);
  const effortLabel = efforts.includes(reasoningEffort) ? EFFORT_LABEL[reasoningEffort] : "默认";
  const options = visibleModelOptions(props.settings);

  const byVendor = new Map<ModelVendorId, ModelOption[]>();
  for (const vendor of VENDOR_ORDER) {
    const items = options.filter((o) => o.vendor === vendor);
    if (items.length) byVendor.set(vendor, items);
  }
  const availableVendors = [...byVendor.keys()];
  const selectedVendor = byVendor.has(activeVendor) ? activeVendor : (availableVendors[0] ?? "builtin");

  const needle = query.trim().toLowerCase();
  const displayedModels = searching && needle
    ? options.filter((m) =>
        `${m.label} ${m.modelId ?? ""} ${m.group} ${VENDOR_LABEL[m.vendor]}`.toLowerCase().includes(needle))
    : (byVendor.get(selectedVendor) ?? []);

  const syncPosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const popup = popupRef.current;
    const popupW = Math.min(284, window.innerWidth - 20);
    const popupH = popup?.offsetHeight ?? 280;
    const left = Math.max(10, Math.min(window.innerWidth - popupW - 10, rect.right - popupW));
    const spaceAbove = Math.max(160, rect.top - 16);
    const spaceBelow = Math.max(160, window.innerHeight - rect.bottom - 16);
    const openUp = spaceAbove >= Math.min(popupH, 220) || spaceAbove >= spaceBelow;
    const maxHeight = Math.min(360, openUp ? spaceAbove : spaceBelow);
    const top = openUp
      ? Math.max(10, rect.top - 8 - Math.min(popupH, maxHeight))
      : Math.min(window.innerHeight - Math.min(popupH, maxHeight) - 10, rect.bottom + 8);
    setPos({ top, left, maxHeight });
  }, []);

  const syncEffortPosition = useCallback(() => {
    const pill = effortBtnRef.current;
    if (!pill) return;
    const rect = pill.getBoundingClientRect();
    const popW = Math.min(224, window.innerWidth - 20);
    const popH = effortPopRef.current?.offsetHeight ?? 98;
    const left = Math.max(10, Math.min(window.innerWidth - popW - 10, rect.left - 8));
    const spaceBelow = window.innerHeight - rect.bottom - 10;
    const top = spaceBelow >= popH || spaceBelow >= rect.top - 10
      ? rect.bottom + 8
      : Math.max(10, rect.top - 8 - popH);
    setEffortPos({ top, left });
  }, []);

  useLayoutEffect(() => {
    if (!mainStage.mounted) {
      setPos(null);
      return;
    }
    syncPosition();
    const raf = requestAnimationFrame(syncPosition);
    return () => cancelAnimationFrame(raf);
  }, [mainStage.mounted, searching, query, selectedVendor, syncPosition]);

  useLayoutEffect(() => {
    if (!open) {
      setEffortExpanded(false);
      setDragEffort(null);
      draggingSlider.current = false;
      hasDraggedRef.current = false;
      liveTRef.current = null;
      lastDragEffortRef.current = null;
    }
  }, [open]);

  useLayoutEffect(() => {
    if (!effortStage.mounted) {
      setEffortPos(null);
      setDragEffort(null);
      draggingSlider.current = false;
      hasDraggedRef.current = false;
      liveTRef.current = null;
      lastDragEffortRef.current = null;
      return;
    }
    syncEffortPosition();
    const raf = requestAnimationFrame(syncEffortPosition);
    return () => cancelAnimationFrame(raf);
  }, [effortStage.mounted, currentModel, syncEffortPosition]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && effortPopRef.current?.contains(target)) return;
      if (target && effortBtnRef.current?.contains(target)) return;
      if (target && (popupRef.current?.contains(target) || triggerRef.current?.contains(target))) {
        if (effortExpanded) setEffortExpanded(false);
        return;
      }
      setEffortExpanded(false);
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        if (effortExpanded) {
          setEffortExpanded(false);
          effortBtnRef.current?.focus();
        } else {
          setOpen(false);
          triggerRef.current?.focus();
        }
      }
    };
    const onResize = () => {
      syncPosition();
      if (effortExpanded) syncEffortPosition();
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onResize);
    };
  }, [open, effortExpanded, syncPosition, syncEffortPosition]);

  useEffect(() => {
    if (searching) searchRef.current?.focus();
  }, [searching]);

  const toggleOpen = () => {
    if (!open) {
      setActiveVendor(byVendor.has(current.vendor) ? current.vendor : (availableVendors[0] ?? "builtin"));
      setSearching(false);
      setQuery("");
      setEffortExpanded(false);
    }
    setOpen((v) => !v);
  };

  return (
    <div className="prompt-model-controls">
      <InputGroupButton
        ref={triggerRef}
        className="prompt-choice prompt-model-trigger"
        data-popup-open={open ? "" : undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-label={`模型 · ${modelLabel}`}
        title={modelLabel}
        onClick={toggleOpen}
      >
        <span className="prompt-model-label">{modelLabel}</span>
        <IChevron width={11} height={11} className="mp-trigger-chev" aria-hidden />
      </InputGroupButton>

      {mainStage.mounted && typeof document !== "undefined" && createPortal(
        <div
          ref={popupRef}
          id={listId}
          role="dialog"
          aria-label="选择模型与思考强度"
          className="mp-pop"
          data-state={mainStage.entered && pos ? "open" : "closed"}
          style={{
            top: pos?.top ?? -9999,
            left: pos?.left ?? -9999,
            maxHeight: pos?.maxHeight ?? 360,
            visibility: pos ? "visible" : "hidden",
          }}
        >
          {props.streaming && <div className="mp-note">模型与思考等级将从下一轮对话生效</div>}
          {props.followMain && (
            <div className="mp-note">
              <button
                type="button"
                className="mp-empty-link"
                aria-pressed={props.followMain.active}
                onClick={() => {
                  props.followMain?.onSelect();
                  setEffortExpanded(false);
                  setOpen(false);
                }}
              >
                {props.followMain.active ? "当前：跟随主对话模型" : "切换回跟随主对话模型"}
              </button>
            </div>
          )}
          <div className="mp-shell">
            {availableVendors.length > 0 && (
              <nav className="mp-rail" aria-label="模型厂商">
                {availableVendors.map((vendor) => {
                  const isActive = !searching && selectedVendor === vendor;
                  return (
                    <button
                      key={vendor}
                      type="button"
                      className={cx("mp-vendor-btn", isActive && "active")}
                      title={VENDOR_LABEL[vendor]}
                      aria-label={VENDOR_LABEL[vendor]}
                      aria-pressed={isActive}
                      onClick={() => {
                        setActiveVendor(vendor);
                        setSearching(false);
                        setQuery("");
                      }}
                    >
                      <VendorIcon vendor={vendor} size={15} />
                    </button>
                  );
                })}
              </nav>
            )}

            <div className="mp-main">
              <div className="mp-head">
                {searching ? (
                  <div className="mp-search-box">
                    <ISearch width={13} height={13} className="mp-search-ico" />
                    <input
                      ref={searchRef}
                      type="text"
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      placeholder="搜索全部可见模型…"
                      aria-label="搜索模型"
                    />
                    <button
                      type="button"
                      className="mp-search-close"
                      aria-label="取消搜索"
                      onClick={() => {
                        setSearching(false);
                        setQuery("");
                      }}
                    >
                      <IX width={12} height={12} />
                    </button>
                  </div>
                ) : (
                  <>
                    <span className="mp-title">型号</span>
                    <button
                      type="button"
                      className="mp-search-btn"
                      onClick={() => setSearching(true)}
                    >
                      <span>快速搜索</span>
                      <ISearch width={13} height={13} />
                    </button>
                  </>
                )}
              </div>

              <div key={searching ? "search" : selectedVendor} className="mp-list" role="radiogroup" aria-label="可用模型列表">
                {displayedModels.length === 0 ? (
                  <div className="mp-empty">
                    {options.length === 0 ? (
                      <>
                        <span>已在设置中隐藏全部模型厂商</span>
                        <button
                          type="button"
                          className="mp-empty-link"
                          onClick={() => {
                            setOpen(false);
                            props.onManage();
                          }}
                        >
                          去设置开启
                        </button>
                      </>
                    ) : "没有找到匹配的模型"}
                  </div>
                ) : (
                  displayedModels.map((model) => {
                    const checked = !following && model.value === currentModel;
                    return (
                      <div key={model.value} className={cx("mp-row-wrap", checked && "selected")}>
                        <div className="mp-row">
                          <button
                            type="button"
                            role="radio"
                            aria-checked={checked}
                            disabled={props.modelDisabled}
                            className="mp-row-pick"
                            title={`${model.modelId ?? model.label} · ${fmtK(model.contextWindow)} tokens`}
                            onClick={() => {
                              if (!checked) {
                                props.onPickModel(model.value);
                                setEffortExpanded(false);
                              }
                            }}
                          >
                            <VendorIcon vendor={model.vendor} size={15} className="mp-row-icon" />
                            <span className="mp-row-name ellipsis">{model.label}</span>
                          </button>

                          <div className="mp-row-right">
                            {checked && (
                              <button
                                ref={effortBtnRef}
                                type="button"
                                className={cx("mp-effort-pill", effortExpanded && "open")}
                                disabled={props.modelDisabled}
                                aria-expanded={effortExpanded}
                                aria-controls={effortExpanded ? effortPopId : undefined}
                                title={`调整思考强度（当前：${effortLabel}）`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setEffortExpanded((v) => !v);
                                }}
                              >
                                <span>{effortLabel}</span>
                                <IChevron width={11} height={11} className="mp-effort-chev" aria-hidden />
                              </button>
                            )}
                            <button
                              type="button"
                              aria-label={`选择 ${model.label}`}
                              disabled={props.modelDisabled}
                              className={cx("mp-radio", checked && "checked")}
                              onClick={() => {
                                if (!checked) props.onPickModel(model.value);
                                setEffortExpanded(false);
                              }}
                            >
                              <i />
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </div>

          {effortStage.mounted && createPortal(
            <div
              ref={effortPopRef}
              id={effortPopId}
              role="dialog"
              aria-label="调整思考强度"
              className="mp-effort-pop"
              data-state={effortStage.entered && effortPos ? "open" : "closed"}
              style={{
                top: effortPos?.top ?? -9999,
                left: effortPos?.left ?? -9999,
                visibility: effortPos ? "visible" : "hidden",
              }}
            >
              {(() => {
                const locked = efforts.length <= 1;
                const shownEffort = dragEffort ?? (efforts.includes(reasoningEffort) ? reasoningEffort : efforts[0]);
                const activeIdx = Math.max(0, efforts.indexOf(shownEffort));
                const tAt = (i: number) => (locked ? 0.5 : i / (efforts.length - 1));
                const activeT = tAt(activeIdx);
                const ratioByX = (clientX: number) => {
                  const box = sliderRef.current?.getBoundingClientRect();
                  if (!box || box.width <= 0 || locked) return activeT;
                  const usable = Math.max(1, box.width - 26);
                  return Math.max(0, Math.min(1, (clientX - (box.left + 13)) / usable));
                };
                const effortByRatio = (ratio: number) => {
                  if (locked) return shownEffort;
                  const idx = Math.max(0, Math.min(efforts.length - 1, Math.round(ratio * (efforts.length - 1))));
                  return efforts[idx];
                };
                return (
                  <>
                    <div className="mp-effort-head">
                      <span className="mp-effort-k">思考强度</span>
                      <strong className="mp-effort-v">{EFFORT_LABEL[shownEffort]}</strong>
                    </div>
                    <div className="mp-effort-ends" aria-hidden>
                      <span>更快</span>
                      <span>更聪明</span>
                    </div>
                    <div
                      ref={sliderRef}
                      role="slider"
                      tabIndex={locked ? -1 : 0}
                      aria-label="思考强度"
                      aria-disabled={locked || props.modelDisabled}
                      aria-valuemin={0}
                      aria-valuemax={Math.max(0, efforts.length - 1)}
                      aria-valuenow={activeIdx}
                      aria-valuetext={EFFORT_LABEL[shownEffort]}
                      className={cx("mp-slider", locked && "locked")}
                      style={{ ["--slider-t" as string]: liveTRef.current ?? activeT }}
                      onPointerDown={(e) => {
                        if (locked || props.modelDisabled || e.button !== 0) return;
                        e.preventDefault();
                        e.currentTarget.setPointerCapture(e.pointerId);
                        draggingSlider.current = true;
                        hasDraggedRef.current = false;
                        dragStartXRef.current = e.clientX;
                        lastDragEffortRef.current = shownEffort;
                      }}
                      onPointerMove={(e) => {
                        if (!draggingSlider.current) return;
                        const el = sliderRef.current;
                        if (!el) return;
                        if (!hasDraggedRef.current) {
                          if (Math.abs(e.clientX - dragStartXRef.current) < 3) return;
                          hasDraggedRef.current = true;
                          el.classList.add("dragging");
                        }
                        const rawT = ratioByX(e.clientX);
                        liveTRef.current = rawT;
                        el.style.setProperty("--slider-t", rawT.toFixed(4));
                        const nextEffort = effortByRatio(rawT);
                        if (nextEffort !== lastDragEffortRef.current) {
                          lastDragEffortRef.current = nextEffort;
                          setDragEffort(nextEffort);
                        }
                      }}
                      onPointerUp={(e) => {
                        if (!draggingSlider.current) return;
                        draggingSlider.current = false;
                        const el = sliderRef.current;
                        const rawT = ratioByX(e.clientX);
                        const picked = effortByRatio(rawT);
                        const pickedIdx = Math.max(0, efforts.indexOf(picked));
                        hasDraggedRef.current = false;
                        liveTRef.current = null;
                        lastDragEffortRef.current = null;
                        if (el) {
                          el.classList.remove("dragging");
                          void el.offsetWidth;
                          el.style.setProperty("--slider-t", String(tAt(pickedIdx)));
                        }
                        setDragEffort(null);
                        if (picked !== reasoningEffort) props.onPickEffort(picked);
                      }}
                      onPointerCancel={() => {
                        draggingSlider.current = false;
                        hasDraggedRef.current = false;
                        liveTRef.current = null;
                        lastDragEffortRef.current = null;
                        const el = sliderRef.current;
                        if (el) {
                          el.classList.remove("dragging");
                          el.style.setProperty("--slider-t", String(tAt(Math.max(0, efforts.indexOf(reasoningEffort)))));
                        }
                        setDragEffort(null);
                      }}
                      onKeyDown={(e) => {
                        if (locked || props.modelDisabled) return;
                        let nextIdx = activeIdx;
                        if (e.key === "ArrowLeft" || e.key === "ArrowDown") nextIdx = Math.max(0, activeIdx - 1);
                        else if (e.key === "ArrowRight" || e.key === "ArrowUp") nextIdx = Math.min(efforts.length - 1, activeIdx + 1);
                        else if (e.key === "Home") nextIdx = 0;
                        else if (e.key === "End") nextIdx = efforts.length - 1;
                        else return;
                        e.preventDefault();
                        const next = efforts[nextIdx];
                        if (next !== reasoningEffort) props.onPickEffort(next);
                      }}
                    >
                      <div className="mp-slider-fill" aria-hidden />
                      <div className="mp-slider-ticks" aria-hidden>
                        {efforts.map((eff, i) => (
                          <i
                            key={eff}
                            className={cx("mp-slider-tick", i <= activeIdx && "passed", i === activeIdx && "active")}
                            style={{ left: `calc(13px + (100% - 26px) * ${tAt(i)})` }}
                          />
                        ))}
                      </div>
                      <div className="mp-slider-thumb-track" aria-hidden>
                        <div className="mp-slider-thumb" />
                      </div>
                    </div>
                    {locked && <div className="mp-effort-note">该模型仅支持默认强度</div>}
                  </>
                );
              })()}
            </div>,
            document.body,
          )}
        </div>,
        document.body,
      )}
    </div>
  );
}
