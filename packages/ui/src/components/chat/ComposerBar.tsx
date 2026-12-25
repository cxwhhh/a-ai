"use client";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import type { StoredMessage } from "../../../../protocol/src/lib/shared";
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
import { IChevron, ISearch, IX } from "../shared/Icons";
import { VendorIcon } from "../shared/VendorIcon";
import { cx } from "../../utils/cx";
import { api, type SessionControls } from "../../lib/client";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../shadcn/dropdown-menu";
import "./ComposerBar.css";

const EFFORT_LABEL: Record<ReasoningEffort, string> = {
  default: "默认", low: "低", medium: "中", high: "高", xhigh: "极高", max: "最高",
};

const VENDOR_ORDER = MODEL_VENDORS.map((v) => v.id);
const VENDOR_LABEL = Object.fromEntries(MODEL_VENDORS.map((v) => [v.id, v.label])) as Record<ModelVendorId, string>;

/** 控制弹层挂载与双动画帧进出场状态，确保每次打开与关闭都完整播放过渡动画。 */
function usePopStage(open: boolean, closeMs = 150) {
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

/** 菜单只在打开时查询，重新打开时从服务端恢复状态。会话切换由父组件 key 隔离。 */
export function ToolControls({ session, onManage }: { session: string; onManage(): void }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<SessionControls>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [revision, refresh] = useState(0);
  useEffect(() => {
    if (!open || !session || busy) return;
    const controller = new AbortController();
    const { signal } = controller;
    api.sessionControls(session, undefined, signal).then(value => {
      if (!signal.aborted) setData(value);
    }, () => { if (!signal.aborted) setError("读取失败，请刷新"); });
    return () => controller.abort();
  }, [session, open, busy, revision]);

  async function act(operation: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try { await operation(); }
    catch (e) { setError(e instanceof Error ? e.message : "操作失败"); }
    finally { setBusy(false); }
  }
  return <DropdownMenu modal={false} open={open} onOpenChange={value => {
    setOpen(value);
    if (value) { setData(undefined); setError(""); }
  }}>
    <DropdownMenuTrigger render={<InputGroupButton className="prompt-choice prompt-tools-trigger" />}
      aria-label="工具与权限">工具</DropdownMenuTrigger>
    <DropdownMenuContent side="top" className="prompt-menu-tools">
      <DropdownMenuItem className="prompt-menu-item" onClick={onManage}>工具目录与审计记录</DropdownMenuItem>
      {session && <>
        <DropdownMenuSeparator className="prompt-menu-separator" />
        {error && <div className="prompt-menu-note" role="alert">{error}</div>}
        {!data && !error && <div className="prompt-menu-note" role="status">读取中…</div>}
        {data && <>
          <div className="prompt-menu-note">本会话临时授权 · {data.grants.length}</div>
          {data.grants.map(g => <DropdownMenuItem key={g.tool} className="prompt-menu-item" disabled={busy}
            closeOnClick={false} onClick={() => void act(() => api.sessionControls(session, g.tool))}>
            <span className="ellipsis">{g.tool} · {new Date(g.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} 到期</span>
            <span className="prompt-menu-check">撤销</span>
          </DropdownMenuItem>)}
          <div className="prompt-menu-note">后台终端 · {data.terminals.length}</div>
          {data.terminals.map(t => <DropdownMenuItem key={t.id} className="prompt-menu-item" disabled={busy || t.stopping}
            closeOnClick={false} onClick={() => void act(() => api.stopTerminal(session, t.id))}>
            <span className="ellipsis" title={t.cwd}>{t.id.slice(0, 8)} · {t.cwd}</span>
            <span className="prompt-menu-check">{t.stopping ? "停止中" : "停止"}</span>
          </DropdownMenuItem>)}
          {!!data.grants.length && <div className="prompt-menu-note">撤销仅影响后续审批，不会停止已启动的任务。</div>}
        </>}
        <DropdownMenuItem className="prompt-menu-item prompt-menu-secondary" disabled={busy} closeOnClick={false}
          onClick={() => { setError(""); refresh(n => n + 1); }}>刷新状态</DropdownMenuItem>
      </>}
    </DropdownMenuContent>
  </DropdownMenu>;
}


/** 双栏模型选择器：左侧厂商图标栏 + 右侧模型单选列表（含内置思考强度滑块与快速搜索）。 */
export function ModelSelector(props: {
  settings: Settings;
  onPickModel(value: string): void;
  onPickEffort(value: ReasoningEffort): void;
  onManage(): void;
  modelDisabled?: boolean;
  streaming?: boolean;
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
  const modelLabel = current.value === currentModel ? current.label : "模型不可用";
  const efforts = reasoningOptions(props.settings, currentModel);
  const effortLabel = efforts.includes(reasoningEffort) ? EFFORT_LABEL[reasoningEffort] : "默认";
  const options = visibleModelOptions(props.settings);

  // 按预设厂商顺序汇总每个厂商下的可见模型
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
                    const checked = model.value === currentModel;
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
                // 轨道高 30px / 外圆角 9px，滑块宽 22px / 高 26px / 内圆角 7px：首末中心距两端 13px（四周均留 2px 同心边距）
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

/** 最后一个满足条件的下标（tsconfig 的 lib 是 es2022，还没有 Array.prototype.findLastIndex） */
function lastIndexOf<T>(arr: T[], ok: (x: T) => boolean) {
  for (let i = arr.length - 1; i >= 0; i--) if (ok(arr[i])) return i;
  return -1;
}

/* ---------------- 上下文环形图 ----------------
 * 上下文占用 = 最近一次请求的输入 token + 输出 token（下一次请求会把它们全部带上）。
 * 最近一次请求之后又做过上下文压缩：用压缩后的估算值（旧的数字已经不代表下一次请求了）。
 * 还没调用过模型时，用“系统提示词 + 工具说明书”的估算值。
 */
export function ContextRing(props: {
  settings: Settings;
  messages: StoredMessage[];
  systemTokens: number;
  toolsTokens: number;
  onUsage(): void;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ bottom: number; left: number } | null>(null);
  const stage = usePopStage(open, 150);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const popId = useId();

  const opt = currentOption(props.settings);
  const windowSize = opt.contextWindow;

  const lastIdx = lastIndexOf(props.messages, (m) => m.role === "assistant" && !!m.usage);
  const last = lastIdx >= 0 ? props.messages[lastIdx] : undefined;
  const compactIdx = lastIndexOf(props.messages, (m) => m.feedback?.kind === "compact" && !!m.compact);
  const compacted = compactIdx > lastIdx ? props.messages[compactIdx].compact : undefined;
  const fixed = props.systemTokens + props.toolsTokens;
  const used = compacted ? compacted.tokensAfter : last?.usage ? last.usage.inputTokens + last.usage.outputTokens : fixed;
  const pct = Math.max(0, Math.min(100, (used / windowSize) * 100));
  const conv = Math.max(0, used - fixed);

  // 本会话的调用：对话的每一步 + 上下文压缩（压缩也是一次模型调用，用量记在摘要消息上）
  const compactCount = props.messages.filter((m) => m.feedback?.kind === "compact").length;
  const total = props.messages.filter((m) => m.usage && (m.role === "assistant" || m.feedback?.kind === "compact")).reduce(
    (t, m) => ({
      calls: t.calls + 1,
      input: t.input + (m.usage?.inputTokens ?? 0),
      output: t.output + (m.usage?.outputTokens ?? 0),
      cache: t.cache + (m.usage?.cacheHitTokens ?? 0),
      reasoning: t.reasoning + (m.usage?.reasoningTokens ?? 0),
    }),
    { calls: 0, input: 0, output: 0, cache: 0, reasoning: 0 },
  );

  const pctLabel = fmtPct(pct);
  const level = pct >= 90 ? "high" : pct >= 70 ? "mid" : "";

  const parts = [
    { k: "系统提示词", v: Math.min(props.systemTokens, used), cls: "p1" },
    { k: "工具定义", v: Math.min(props.toolsTokens, Math.max(0, used - props.systemTokens)), cls: "p2" },
    { k: "对话与工具结果", v: conv, cls: "p3" },
  ];

  const syncPosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const popW = Math.min(312, window.innerWidth - 20);
    const popH = popRef.current?.offsetHeight ?? 380;
    const left = Math.max(10, Math.min(window.innerWidth - popW - 10, rect.right - popW));
    const maxBottom = Math.max(10, window.innerHeight - popH - 10);
    const bottom = Math.max(10, Math.min(maxBottom, window.innerHeight - rect.top + 8));
    setPos({ bottom, left });
  }, []);

  useLayoutEffect(() => {
    if (!stage.mounted) {
      setPos(null);
      return;
    }
    syncPosition();
    const raf = requestAnimationFrame(syncPosition);
    return () => cancelAnimationFrame(raf);
  }, [stage.mounted, syncPosition]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && (popRef.current?.contains(target) || triggerRef.current?.contains(target))) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", syncPosition);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", syncPosition);
    };
  }, [open, syncPosition]);

  const strokeArc = pct > 0 ? Math.max(3, pct) : 0;

  return (
    <div className="ctx-anchor">
      <button
        ref={triggerRef}
        type="button"
        className={cx("ctx-trigger", open && "on", level)}
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popId : undefined}
        aria-label={`上下文占用 ${pctLabel}`}
        title={`上下文占用 ${fmtNum(used)} / ${fmtK(windowSize)} (${pctLabel})`}
      >
        <svg width="16" height="16" viewBox="0 0 18 18" aria-hidden>
          <circle cx="9" cy="9" r="6.5" className="ctx-track" />
          {/* pathLength 把圆周映射到 100，微小占比给最小可见弧长，让空档与进度边界清晰可读。 */}
          {strokeArc > 0 && (
            <circle
              cx="9"
              cy="9"
              r="6.5"
              pathLength="100"
              className="ctx-fill"
              strokeDasharray={strokeArc < 100 ? `${strokeArc} 100` : undefined}
              transform="rotate(-90 9 9)"
            />
          )}
        </svg>
        <span className="tnum">{pctLabel}</span>
      </button>

      {stage.mounted && typeof document !== "undefined" && createPortal(
        <div
          ref={popRef}
          id={popId}
          role="dialog"
          aria-label="上下文占用详情"
          className={cx("ctx-pop", level)}
          data-state={stage.entered && pos ? "open" : "closed"}
          style={{
            bottom: pos?.bottom ?? -9999,
            left: pos?.left ?? -9999,
            visibility: pos ? "visible" : "hidden",
          }}
        >
          <div className="ctx-head">
            <span>上下文占用</span>
            <div className="ctx-head-badges">
              <span className="ctx-model-tag ellipsis" title={opt.label}>{opt.label}</span>
              <span className={cx("ctx-pct-pill tnum", level)}>{pctLabel}</span>
            </div>
          </div>
          <div className="ctx-big">
            <b className="tnum">{fmtNum(used)}</b>
            <span className="pop-dim"> / {fmtK(windowSize)} tokens</span>
          </div>

          {/* 彩色分层胶囊条：靛蓝系统提示词 / 天蓝工具定义 / 翡翠绿对话正文（预警态转为琥珀或玫瑰红） */}
          <div className="ctx-bar" role="img" aria-label="上下文构成">
            {parts.map((p) => p.v > 0 && (
              <span key={p.k} className={p.cls} style={{ width: `${(p.v / Math.max(windowSize, used)) * 100}%` }} />
            ))}
          </div>
          <div className="ctx-legend">
            {parts.map((p) => {
              const ratio = used > 0 ? Math.round((p.v / used) * 100) : 0;
              return (
                <div key={p.k}>
                  <i className={p.cls} />
                  <span>{p.k}</span>
                  <span className="tnum ctx-legend-val">{fmtNum(p.v)}</span>
                  <span className="tnum ctx-legend-pct">{ratio}%</span>
                </div>
              );
            })}
            <div>
              <i className="p0" />
              <span>剩余可用</span>
              <span className="tnum ctx-legend-val">{fmtNum(Math.max(0, windowSize - used))}</span>
              <span className="tnum ctx-legend-pct">{Math.max(0, 100 - Math.round(pct))}%</span>
            </div>
          </div>

          <div className="pop-sep" />
          <div className="ctx-title">本会话 Token</div>
          <Kv k="模型调用" v={`${total.calls} 次`} />
          {compactCount > 0 && <Kv k="上下文压缩" v={`${compactCount} 次`} />}
          <Kv k="输入" v={fmtNum(total.input)} sub={total.cache ? `缓存命中 ${fmtNum(total.cache)}（${Math.round((total.cache / Math.max(1, total.input)) * 100)}%）` : undefined} />
          <Kv k="输出" v={fmtNum(total.output)} sub={total.reasoning ? `其中思考 ${fmtNum(total.reasoning)}` : undefined} />
          {last?.usage && <Kv k="最近一次请求" v={`${fmtNum(last.usage.inputTokens)} → ${fmtNum(last.usage.outputTokens)}`} />}

          <div className="ctx-note">
            {compacted
              ? `刚刚压缩了上下文（${fmtNum(compacted.tokensBefore)} → ${fmtNum(compacted.tokensAfter)}），当前为估算值。`
              : !last?.usage
              ? "还没有调用模型，当前为系统提示词和工具定义的估算值。"
              : last.usage.estimated
              ? "这个模型没有返回用量，总量按字数估算；系统提示词与工具定义的拆分也为估算。"
              : opt.value === "mock"
                ? "Mock 模型的用量为估算值；系统提示词与工具定义的拆分也为估算。"
                : "总量来自 API 返回的 usage；系统提示词与工具定义的拆分为估算。"}
          </div>
          <button
            type="button"
            className="pop-item ctx-usage-link"
            onClick={() => {
              setOpen(false);
              props.onUsage();
            }}
          >
            查看全部用量…
          </button>
        </div>,
        document.body,
      )}
    </div>
  );
}

function Kv({ k, v, sub }: { k: string; v: ReactNode; sub?: string }) {
  return (
    <div className="kv">
      <span>{k}</span>
      <span className="tnum">
        {v}
        {sub && <span className="kv-sub">{sub}</span>}
      </span>
    </div>
  );
}

const fmtNum = (n: number) => Math.round(n).toLocaleString();
const fmtK = (n: number) => (n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}K` : String(n));
const fmtPct = (p: number) => (p === 0 ? "0%" : p < 0.1 ? "<0.1%" : p < 10 ? `${p.toFixed(1)}%` : `${Math.round(p)}%`);
