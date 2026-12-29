"use client";
import { useState } from "react";
import { api } from "../../lib/client";
import { PRESETS, inferModelVendor, isMasked, openAIReasoningProtocol, type Connection, type ModelEntry, type ModelVendorId } from "../../../../protocol/src/lib/settings";
import { MODEL_REASONING_EFFORTS } from "../../../../protocol/src/lib/reasoning-effort";
import { REASONING_MODES } from "../../../../protocol/src/lib/reasoning";
import { ICheck, IChevron, IPencil, IPlus, IX } from "../shared/Icons";
import { VendorIcon } from "../shared/VendorIcon";
import { InlineConfirm, SETTINGS_EFFORT_LABEL, SettingsSwitch } from "./SettingsPrimitives";
import "./Connections.css";

/**
 * 设置 → 模型 → 模型服务。
 * 列表：每个服务一张卡片（头像字母 + 名称 + 地址/Key），下面是它的模型，点模型直接设为当前模型。
 * 添加：一个“添加模型服务”按钮 → 选服务商（自动填好地址）→ 分三步填表：连接信息 / 模型 / 高级选项。
 * 已保存的 Key 只以打码形式返回前端。新输入的 Key 仍可用于测试后保存。
 */

/**
 * 常见服务商。Claude 走 Anthropic 自己的协议（preset "anthropic"）；DeepSeek 单独一个 preset（有思考模式开关）；
 * 其余都是 OpenAI 兼容接口，只是地址不同。通义千问用国际站地址（中国大陆的 Key 要改成 dashscope.aliyuncs.com）
 */
const PROVIDERS: { key: string; name: string; vendor?: ModelVendorId; preset: Connection["preset"]; baseUrl: string; keyHint?: string; desc: string }[] = [
  { key: "claude", name: "Claude", vendor: "anthropic", preset: "anthropic", baseUrl: PRESETS.anthropic.baseUrl, keyHint: "sk-ant-...", desc: "Opus / Sonnet / Haiku" },
  { key: "openai", name: "OpenAI", vendor: "openai", preset: "custom", baseUrl: "https://api.openai.com/v1", desc: "GPT 系列" },
  { key: "deepseek", name: "DeepSeek", vendor: "deepseek", preset: "deepseek", baseUrl: PRESETS.deepseek.baseUrl, desc: "已预置两个模型" },
  { key: "qwen", name: "通义千问", vendor: "qwen", preset: "custom", baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", desc: "阿里云 Model Studio" },
  { key: "ollama", name: "Ollama", vendor: "ollama", preset: "custom", baseUrl: "http://localhost:11434/v1", keyHint: "随便填，比如 ollama", desc: "本机运行的模型" },
  { key: "custom", name: "其他", preset: "custom", baseUrl: "", desc: "任意 OpenAI 兼容接口" },
];

export function Connections(props: {
  connections: Connection[];
  currentModel: string;
  onSave(next: Connection[], currentModel?: string): Promise<void>;
  onPick(model: string): void;
}) {
  const [editing, setEditing] = useState<Connection | null>(null);
  const [isNew, setIsNew] = useState(false);
  const [picking, setPicking] = useState(false);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());

  const add = (p: (typeof PROVIDERS)[number]) => {
    const base = PRESETS[p.preset];
    setEditing({
      ...base,
      name: p.key === "custom" ? "" : p.name,
      baseUrl: p.baseUrl,
      models: base.models.map((m) => ({ ...m })),
      id: "c" + Date.now().toString(36),
      apiKey: "",
    });
    setIsNew(true);
    setPicking(false);
  };

  const save = async (c: Connection) => {
    const next = isNew ? [...props.connections, c] : props.connections.map((x) => (x.id === c.id ? c : x));
    // 第一次添加连接时，自动切换到它的第一个模型
    const auto = props.currentModel === "mock" && isNew && c.models[0] ? `${c.id}/${c.models[0].id}` : undefined;
    await props.onSave(next, auto);
    setEditing(null);
  };

  const remove = async (id: string) => {
    const next = props.connections.filter((c) => c.id !== id);
    await props.onSave(next, props.currentModel.startsWith(id + "/") ? "mock" : undefined);
  };

  const shownModels = (connection: Connection) => {
    if (connection.models.length <= 12 || expanded.has(connection.id)) return connection.models;
    return connection.models.filter((model, index) => index < 10 || props.currentModel === `${connection.id}/${model.id}`);
  };

  return (
    <div className="cx">
      {props.connections.map((c) =>
        editing && !isNew && editing.id === c.id ? (
          <ConnForm key={c.id} value={editing} onCancel={() => setEditing(null)} onSave={save} />
        ) : (
          <div key={c.id} className={`cx-card ${props.currentModel.startsWith(c.id + "/") ? "in-use" : ""}`}>
            <div className="cx-head">
              <span className="cx-ava">{(() => {
                const vendor = inferModelVendor({ modelId: c.models[0]?.id ?? "", label: c.name }, c);
                return vendor !== "custom" ? <VendorIcon vendor={vendor} size={18} /> : avatar(c.name);
              })()}</span>
              <div className="cx-title">
                <div className="cx-name">
                  {c.name}
                  {props.currentModel.startsWith(c.id + "/") && <span className="cx-use">使用中</span>}
                </div>
                <div className="cx-meta">
                  <span className="mono">{c.baseUrl || "未填写地址"}</span>
                  <span className="cx-dot" />
                  <span className="mono">{c.apiKey || "未填写 Key"}</span>
                </div>
              </div>
              <div className="cx-acts">
                <button type="button" className="icon-btn" title="编辑" aria-label={`编辑 ${c.name}`}
                  onClick={() => (setEditing({ ...c, models: c.models.map((m) => ({ ...m })) }), setIsNew(false), setPicking(false))}>
                  <IPencil width={14} height={14} />
                </button>
                <InlineConfirm label="删除" question={`删除「${c.name}」？`} onConfirm={() => remove(c.id)} />
              </div>
            </div>
            <div className="cx-models" id={`settings-models-${c.id}`}>
              {shownModels(c).map((m) => {
                const v = `${c.id}/${m.id}`;
                const on = props.currentModel === v;
                return (
                  <button key={m.id} className={`cx-model ${on ? "on" : ""}`} title={m.id} onClick={() => !on && props.onPick(v)}>
                    {on && <ICheck width={12} height={12} />}
                    <span className="ellipsis">{m.displayName || m.id}</span>
                    <span className="cx-ctx">{fmtK(m.contextWindow)}</span>
                  </button>
                );
              })}
              {!c.models.length && <span className="set-hint">还没有模型，点编辑添加</span>}
              {c.models.length > 12 && <button type="button" className="btn ghost" aria-expanded={expanded.has(c.id)} aria-controls={`settings-models-${c.id}`}
                onClick={() => setExpanded((current) => {
                  const next = new Set(current);
                  if (next.has(c.id)) next.delete(c.id);
                  else next.add(c.id);
                  return next;
                })}>{expanded.has(c.id) ? "收起模型" : `展开全部 ${c.models.length} 个`}</button>}
            </div>
          </div>
        ),
      )}

      {editing && isNew && <ConnForm value={editing} isNew onCancel={() => setEditing(null)} onSave={save} />}

      {!editing &&
        (picking ? (
          <div className="cx-pick">
            <div className="cx-pick-head">
              <span>选择服务商</span>
              <button className="icon-btn" title="取消" onClick={() => setPicking(false)}>
                <IX width={14} height={14} />
              </button>
            </div>
            <div className="cx-pick-grid">
              {PROVIDERS.map((p) => (
                <button key={p.key} className="cx-prov" onClick={() => add(p)}>
                  <span className="cx-ava sm">{p.key === "custom" ? <IPlus width={13} height={13} /> : p.vendor ? <VendorIcon vendor={p.vendor} size={17} /> : avatar(p.name)}</span>
                  <span className="cx-prov-txt">
                    <b>{p.name}</b>
                    <span>{p.desc}</span>
                  </span>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <button className="cx-add" onClick={() => setPicking(true)}>
            <IPlus width={14} height={14} /> 添加模型服务
          </button>
        ))}
    </div>
  );
}

/* ---------------- 编辑表单：① 连接信息 ② 模型 ③ 高级选项 ---------------- */

function ConnForm(props: { value: Connection; isNew?: boolean; onCancel(): void; onSave(c: Connection): Promise<void> }) {
  const [c, setC] = useState<Connection>(props.value);
  const [test, setTest] = useState<{ state: "idle" | "testing" | "ok" | "err"; msg?: string; models?: string[] }>({ state: "idle" });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [adv, setAdv] = useState(false);
  const set = (patch: Partial<Connection>) => setC((x) => ({ ...x, ...patch }));
  const setModel = (i: number, patch: Partial<ModelEntry>) => setC((current) => ({
    ...current, models: current.models.map((m, j) => (j === i ? { ...m, ...patch } : m)),
  }));
  const defCtx = PRESETS[c.preset].models[0]?.contextWindow ?? 128_000;
  const keyHint = PROVIDERS.find((p) => p.baseUrl && p.baseUrl === c.baseUrl)?.keyHint;

  const runTest = async () => {
    setTest({ state: "testing" });
    try {
      const r = await api.testConnection({ id: c.id, baseUrl: c.baseUrl, apiKey: c.apiKey, preset: c.preset });
      setTest(r.ok
        ? { state: "ok", msg: `连接成功 · ${r.ms}ms${r.models?.length ? ` · 找到 ${r.models.length} 个模型` : ""}${r.note ? `。${r.note}` : ""}`, models: r.models }
        : { state: "err", msg: r.error });
    } catch (error) {
      setTest({ state: "err", msg: error instanceof Error ? error.message : String(error) });
    }
  };

  const has = (id: string) => c.models.some((m) => m.id === id);
  const toggleFetched = (id: string) =>
    set({ models: has(id) ? c.models.filter((m) => m.id !== id) : [...c.models.filter((m) => m.id.trim()), { id, contextWindow: defCtx }] });

  const validationError = need(c) || (c.maxConcurrency !== undefined &&
    (!Number.isInteger(c.maxConcurrency) || c.maxConcurrency < 1 || c.maxConcurrency > 64) ? "并发上限（Subagent / 线程）须为 1 至 64 的整数" : "");

  return (
    <div className="cx-form">
      <div className="cx-form-title">
        <span className="cx-ava">{avatar(c.name || "?")}</span>
        {props.isNew ? `添加 ${c.name || "模型服务"}` : `编辑 ${c.name}`}
      </div>

      {/* ① 连接信息 */}
      <div className="cx-step">
        <div className="cx-step-head">
          <i>1</i>连接信息
        </div>
        <div className="cx-fields">
          <label className="cx-field">
            <span>名称</span>
            <input className="set-input" value={c.name} placeholder="随便起，比如 我的 OpenAI" onChange={(e) => set({ name: e.target.value })} />
          </label>
          <label className="cx-field">
            <span>接口地址</span>
            <input className="set-input mono" value={c.baseUrl} placeholder="https://api.example.com/v1" onChange={(e) => set({ baseUrl: e.target.value })} />
          </label>
          <label className="cx-field">
            <span>API Key</span>
            <div className="cx-key">
              <input
                className="set-input mono"
                type="password"
                autoComplete="off"
                value={c.apiKey}
                placeholder={keyHint ?? "sk-..."}
                onFocus={(e) => isMasked(c.apiKey) && e.currentTarget.select()}
                onChange={(e) => set({ apiKey: e.target.value })}
              />
              <button className="btn" onClick={runTest} disabled={!c.baseUrl || !c.apiKey || test.state === "testing"}>
                {test.state === "testing" ? "测试中…" : "测试连接"}
              </button>
            </div>
          </label>
          {isMasked(c.apiKey) && <div className="form-note">已保存的 Key 已打码；不改就保持原样，重新输入则替换。</div>}
          {(test.state === "ok" || test.state === "err") && <div className={`cx-test cx-test-step ${test.state}`}>{test.msg}</div>}
        </div>
      </div>

      {/* ② 模型 */}
      <div className="cx-step">
        <div className="cx-step-head">
          <i>2</i>模型
          <span className="cx-step-hint">至少一个；上下文长度用于输入框下方的占用百分比</span>
        </div>
        {test.state === "ok" && !!test.models?.length && (
          <div className="cx-fetched">
            <div className="form-note">接口返回的模型，点一下加入或移除：</div>
            <div className="cx-models">
              {test.models.map((id) => (
                <button key={id} className={`cx-model ${has(id) ? "on" : ""}`} onClick={() => toggleFetched(id)}>
                  {has(id) ? <ICheck width={12} height={12} /> : <IPlus width={12} height={12} />}
                  <span className="mono">{id}</span>
                </button>
              ))}
            </div>
          </div>
        )}
        <div className="cx-mtable">
          <div className="cx-mtable-head" aria-hidden><span>模型 ID</span><span>显示名称</span><span>上下文（tokens）</span></div>
          {c.models.map((m, i) => (
            <div key={i} className="cx-mrow">
              <label className="cx-mfield cx-mfield-id">
                <span>模型 ID</span>
                <input className="set-input mono" value={m.id} placeholder="如 gpt-4o-mini"
                  onChange={(e) => setModel(i, { id: e.target.value, reasoningEfforts: undefined })} />
              </label>
              <label className="cx-mfield">
                <span>显示名称</span>
                <input className="set-input" value={m.displayName ?? ""} placeholder="可选，留空显示模型 ID"
                  onChange={(e) => setModel(i, { displayName: e.target.value })} />
              </label>
              <label className="cx-mfield">
                <span>上下文（tokens）</span>
                <input className="set-input num" type="number" min={1} value={m.contextWindow}
                  onChange={(e) => setModel(i, { contextWindow: Number(e.target.value) })} />
              </label>
              <button className="icon-btn cx-mremove" onClick={() => set({ models: c.models.filter((_, j) => j !== i) })} title="移除">
                <IX width={13} height={13} />
              </button>
            </div>
          ))}
          <button className="link-btn cx-addm" onClick={() => set({ models: [...c.models, { id: "", contextWindow: defCtx }] })}>
            <IPlus width={12} height={12} /> 手动添加模型
          </button>
        </div>
      </div>

      {/* ③ 高级选项（默认收起） */}
      <div className="cx-step">
        <button className={`cx-step-head cx-adv ${adv ? "open" : ""}`} aria-expanded={adv} onClick={() => setAdv((v) => !v)}>
          <i>3</i>高级选项
          <span className="cx-step-hint">一般不用改</span>
          <IChevron width={14} height={14} />
        </button>
        {adv && (
          <div className="cx-fields">
            {c.preset === "custom" && c.models.some((m) => m.id.trim() && !openAIReasoningProtocol(c, m.id.trim())) && (
              <div className="cx-fetched">
                <div className="cx-opt-label">模型思考等级</div>
                <div className="form-note">勾选服务商明确支持的 reasoning_effort 档位。</div>
                {c.models.map((m, i) => m.id.trim() && !openAIReasoningProtocol(c, m.id.trim()) && (
                  <div key={i} className="cx-models cx-reasoning-row" role="group" aria-label={`${m.id} 的思考等级`}>
                    <span className="cx-ctx mono">{m.id}</span>
                    {MODEL_REASONING_EFFORTS.map((effort) => {
                      const chosen = m.reasoningEfforts ?? [];
                      const active = chosen.includes(effort);
                      return <button key={effort} type="button" className={`cx-model${active ? " on" : ""}`} aria-pressed={active}
                        onClick={() => setModel(i, { reasoningEfforts: active ? chosen.filter((level) => level !== effort) : [...chosen, effort] })}>
                        {SETTINGS_EFFORT_LABEL[effort]}
                      </button>;
                    })}
                  </div>
                ))}
              </div>
            )}
            <div className="cx-opt">
              <div>
                <div className="cx-opt-label">并发上限（Subagent / 线程）</div>
                <div className="form-note">此连接的所有模型共享，留空默认 6。实际并发受服务端额度限制。</div>
              </div>
              <input className="set-input num" aria-label="并发上限（Subagent / 线程）" type="number" min={1} max={64}
                placeholder="默认" value={c.maxConcurrency ?? ""}
                onChange={(e) => set({ maxConcurrency: e.target.value === "" ? undefined : Number(e.target.value) })} />
            </div>
            {c.preset === "deepseek" && (
              <div className="cx-opt">
                <div>
                  <div className="cx-opt-label">思考模式</div>
                  <div className="form-note">关闭后响应更快、更省 token，但中栏不再显示思考过程。</div>
                </div>
                <div className="seg text">
                  {(
                    [
                      ["default", "默认"],
                      ["enabled", "开启"],
                      ["disabled", "关闭"],
                    ] as const
                  ).map(([v, l]) => (
                    <button key={v} className={c.thinking === v ? "on" : ""} onClick={() => set({ thinking: v })}>
                      {l}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {c.preset === "anthropic" ? (
              <div className="form-note">Claude 的思考固定开启（adaptive），会自动把思考内容连同签名发回，不需要设置。</div>
            ) : (
            <div className="cx-opt">
              <div>
                <div className="cx-opt-label">回传思考</div>
                <div className="form-note">把历史思考作为 reasoning_content 发回。DeepSeek 思考模式下调用工具必须开启，其他服务一般关闭。</div>
              </div>
              <SettingsSwitch ariaLabel="回传思考" checked={c.sendReasoning} onChange={(sendReasoning) => set({ sendReasoning })} />
            </div>
            )}
            {c.preset !== "anthropic" && c.models.some((m) => m.id.trim()) && (
              <div className="cx-fetched">
                <div className="cx-opt-label">思考输出形态</div>
                <div className="form-note">默认自动识别（聚合网关按模型 ID 与响应特征判断）。遇到别名模型可手动锁定，防止二次压缩。</div>
                {c.models.map((m, i) => m.id.trim() && (
                  <div key={i} className="cx-models cx-reasoning-row" role="group" aria-label={`${m.id} 的思考输出形态`}>
                    <span className="cx-ctx mono">{m.id}</span>
                    {REASONING_MODES.map((mode) => {
                      const active = (m.reasoningMode ?? "auto") === mode;
                      const label = mode === "auto" ? "自动" : mode === "raw" ? "原始思维链" : "已是摘要";
                      return <button key={mode} type="button" className={`cx-model${active ? " on" : ""}`} aria-pressed={active}
                        onClick={() => setModel(i, { reasoningMode: mode === "auto" ? undefined : mode })}>
                        {label}
                      </button>;
                    })}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      <div className="cx-foot">
        {validationError && <span className="cx-need">{validationError}</span>}
        {saveError && <span className="cx-test err" role="alert">{saveError}</span>}
        <div className="spacer" />
        <button className="btn ghost" onClick={props.onCancel}>
          取消
        </button>
        <button
          className="btn primary"
          disabled={!!validationError || saving}
          onClick={async () => {
            setSaving(true);
            setSaveError("");
            try {
              await props.onSave({ ...c, name: c.name.trim(), baseUrl: c.baseUrl.trim(), apiKey: c.apiKey.trim(), models: c.models.map((m) => ({ ...m, id: m.id.trim() })) });
            } catch (error) {
              setSaveError(error instanceof Error ? error.message : String(error));
            } finally {
              setSaving(false);
            }
          }}
        >
          {props.isNew ? "添加" : "保存"}
        </button>
      </div>
    </div>
  );
}

/** 保存按钮灰着时，告诉用户还差什么 */
function need(c: Connection) {
  if (!c.name.trim()) return "还差：名称";
  if (!/^https?:\/\//.test(c.baseUrl.trim())) return "还差：接口地址（http:// 或 https:// 开头）";
  if (!c.apiKey.trim()) return "还差：API Key";
  if (!c.models.length || !c.models.every((m) => m.id.trim())) return "还差：至少一个模型名";
  if (c.models.some(({ contextWindow }) => !Number.isSafeInteger(contextWindow) || contextWindow < 1)) return "上下文长度须为正整数";
  return "";
}

/** 头像：取名称第一个字（英文取首字母大写） */
const avatar = (name: string) => (name.trim()[0] ?? "?").toUpperCase();

const fmtK = (n: number) => (n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}K` : String(n));
