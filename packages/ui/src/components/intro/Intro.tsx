"use client";
import { useEffect, useRef, useState } from "react";
import { CoreLogo, type CoreLogoHandle } from "./CoreLogo";
import "./Intro.css";

/**
 * 介绍页 /A.ai（客户端组件）：
 * 参考 Apple 官网产品页叙事与动效节奏 × Claude 克制排版，采用雪白 / 冰川蓝 / 翡翠青绿冷色调；
 * 展示 A.ai v0.2.1 作为桌面端与 Web 一体化 AI 工作台的真实产品体验。
 */

type StageScene = "code" | "data" | "agents";

const STAGE_SCENES: Array<{ id: StageScene; label: string; title: string }> = [
  { id: "code", label: "工程与代码", title: "workspace / refactor.diff" },
  { id: "data", label: "数据与图表", title: "artifacts / 复利增长测算.md" },
  { id: "agents", label: "多 Agent 并行", title: "subagents / 3 条线程协同" },
];

const STAGE_BARS = [
  { label: "Y1", h: 28, val: "10,500" },
  { label: "Y2", h: 36, val: "11,025" },
  { label: "Y3", h: 45, val: "11,576" },
  { label: "Y4", h: 54, val: "12,155" },
  { label: "Y5", h: 64, val: "12,762" },
  { label: "Y6", h: 74, val: "13,400" },
  { label: "Y8", h: 86, val: "14,774" },
  { label: "Y10", h: 100, val: "16,288" },
];

const HEAT_LEVELS = [
  0, 1, 2, 1, 3, 4, 2, 1, 2, 3, 4, 5, 3, 2, 1, 2, 4, 5,
  1, 2, 3, 4, 2, 3, 5, 4, 3, 1, 2, 4, 5, 4, 3, 2, 4, 5,
  0, 2, 4, 3, 2, 1, 3, 4, 5, 4, 2, 3, 4, 5, 3, 2, 3, 4,
  1, 3, 2, 4, 5, 3, 2, 3, 4, 2, 1, 3, 5, 4, 4, 3, 5, 5,
];

export function Intro({ user }: { user: string | null }) {
  const root = useRef<HTMLDivElement>(null);
  const orb = useRef<CoreLogoHandle>(null);
  const [scrolled, setScrolled] = useState(false);
  const [themeMode, setThemeMode] = useState<"auto" | "light" | "dark">("auto");
  const [pulseKey, setPulseKey] = useState(0);

  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const onScroll = () => setScrolled(el.scrollTop > 12);
    el.addEventListener("scroll", onScroll, { passive: true });
    const io = new IntersectionObserver(
      (entries) =>
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return;
          entry.target.classList.add("in");
          io.unobserve(entry.target);
        }),
      { root: el, threshold: 0.14, rootMargin: "0px 0px -36px 0px" },
    );
    el.querySelectorAll(".reveal").forEach((node) => io.observe(node));
    return () => {
      el.removeEventListener("scroll", onScroll);
      io.disconnect();
    };
  }, []);

  const cycleTheme = () => {
    setThemeMode((prev) => (prev === "auto" ? "dark" : prev === "dark" ? "light" : "auto"));
  };
  const themeLabel = themeMode === "auto" ? "自动" : themeMode === "dark" ? "深色" : "浅色";

  const triggerOrb = () => {
    orb.current?.mutate();
    setPulseKey((k) => k + 1);
  };

  return (
    <div
      className="intro"
      ref={root}
      data-intro-theme={themeMode === "auto" ? undefined : themeMode}
    >
      {/* 1. 极简毛玻璃顶栏 */}
      <header className={`ix-nav${scrolled ? " scrolled" : ""}`}>
        <a className="ix-brand" href="/A.ai">
          <CoreLogo size={18} morph={false} />
          <span>A.ai</span>
        </a>
        <nav className="ix-links" aria-label="页面导航">
          <a href="#workspace">工作台</a>
          <a href="#features">核心能力</a>
          <a href="#architecture">原生架构</a>
        </nav>
        <div className="ix-nav-end">
          <button
            type="button"
            className="ix-theme-btn"
            onClick={cycleTheme}
            title="切换浅色 / 深色预览"
            aria-label={`外观模式：${themeLabel}`}
          >
            <ThemeGlyph mode={themeMode} />
            <span>{themeLabel}</span>
          </button>
          <a className="ix-ghost" href={user ? "/A.ai/chat" : "/login"}>
            {user ?? "登录"}
          </a>
          <a className="ix-btn small" href="/A.ai/chat">
            打开应用
          </a>
        </div>
      </header>

      <main>
        {/* 2. 首屏 Hero：开放空间内的无框粒子球 + Apple 级排版 */}
        <section className="ix-hero">
          <div className="ix-aurora" aria-hidden />
          <div className="ix-orb-stage">
            <button
              type="button"
              className="ix-orb"
              onClick={triggerOrb}
              aria-label="轻触粒子球"
            >
              <span className="ix-orb-glow" aria-hidden />
              {pulseKey > 0 && <span key={pulseKey} className="ix-orb-ripple" aria-hidden />}
              <CoreLogo variant="particles" ref={orb} size={236} follow wild />
            </button>
          </div>

          <p className="ix-eyebrow-top">A.ai · Desktop &amp; Web Workspace</p>

          <h1 className="ix-title">
            <SplitText text="说出你的任务，" delay={0.08} />
            <br />
            <SplitText text="直接拿到结果。" delay={0.32} accent />
          </h1>

          <p className="ix-lead">
            专为深度工作打造的本地优先 AI 工作台。把多步规划、沙箱运行、代码修复与成果预览收进同一个安静界面。
          </p>

          <div className="ix-actions">
            <a className="ix-btn" href="/A.ai/chat">
              立即开始 <Arrow />
            </a>
            <a className="ix-btn-ghost" href="#workspace">
              预览工作台
            </a>
          </div>
        </section>

        {/* 3. 核心交互产品舞台：随滚动从轻仰角平滑展开的 A.ai 软件窗体 */}
        <section className="ix-stage-section" id="workspace">
          <div className="ix-section-head reveal">
            <span className="ix-kicker">WORKSPACE</span>
            <h2>对话、执行与画布，同屏发生。</h2>
            <p>左侧管理对话与项目归档，中间呈现可控 Agent 链路，右侧实时交付代码、文档与图表。</p>
          </div>
          <AppStage root={root} />
        </section>

        {/* 4. 随滚动逐字点亮的产品宣言 */}
        <Manifesto
          text="优秀的工具不该制造噪音。把复杂的工具编排、错误回溯与上下文管理留在幕后，只把清晰可靠的结果交到你手边。"
          root={root}
        />

        {/* 5. 非对称 12 列 Bento 能力矩阵 */}
        <section className="ix-section" id="features">
          <div className="ix-section-head reveal">
            <span className="ix-kicker">CAPABILITIES</span>
            <h2>为真实交付而设计。</h2>
            <p>不止回答问题，而是直接在你的工作区里读取、编写、运行验证并长期沉淀技能。</p>
          </div>

          <div className="bento">
            <BentoCard
              span="wide"
              eyebrow="并行编排"
              title="多 Agent 协同推进"
              desc="复杂任务自动拆分为子线程并发检索、核对与计算，主对话实时追踪进展并安全合并写回。"
            >
              <ParallelDiagram />
            </BentoCard>

            <BentoCard
              span="narrow"
              tone="dark"
              eyebrow="受控执行"
              title="Docker 沙箱与自动修复"
              desc="写完即跑，捕获报错并自主修正重验；支持目录分级权限、SSRF 拦截与最近 200 条命令审计。"
            >
              <SandboxDemo />
            </BentoCard>

            <BentoCard
              span="narrow"
              eyebrow="本地持久"
              title="记忆、技能与账号隔离"
              desc="偏好与反思沉淀在当前账号的独立 SQLite 数据库中，工作区严格隔离。"
            >
              <MemoryStack />
            </BentoCard>

            <BentoCard
              span="wide"
              eyebrow="即时交付"
              title="右侧画布预览与光谱统计"
              desc="代码 Diff、Markdown、网页与图表直接呈现于侧边画布，并内置 36 周 Token 与工具活跃度分析。"
            >
              <CanvasAndHeatmap />
            </BentoCard>
          </div>
        </section>

        {/* 6. 规格数字与架构特性 */}
        <section className="ix-section" id="architecture">
          <div className="ix-section-head reveal">
            <span className="ix-kicker">ARCHITECTURE</span>
            <h2>轻装上阵，跑在你掌控的环境里。</h2>
          </div>

          <div className="spec-strip reveal">
            <Stat value={14} suffix="+" label="内置核心工具与沙箱接口" />
            <Stat value={252} suffix=" 天" label="连续活跃光谱追踪" />
            <Stat value={200} suffix=" 条" label="最近命令执行审计可追溯" />
            <Stat value={3} suffix=" 端" label="Web / Desktop / CLI 同源架构" />
          </div>

          <div className="arch-grid reveal">
            <div className="arch-item">
              <span className="arch-index">01</span>
              <h3>统一 Node.js Host</h3>
              <p>自研轻量 Agent Harness 与流式 SSE 投影，无需重型外挂队列即可驱动桌面端与 Web 端。</p>
            </div>
            <div className="arch-item">
              <span className="arch-index">02</span>
              <h3>开放多模型接入</h3>
              <p>原生支持 Anthropic、OpenAI 兼容接口与企业内网私有部署，灵活切换推理强度与模型连接。</p>
            </div>
            <div className="arch-item">
              <span className="arch-index">03</span>
              <h3>可审计的安全边界</h3>
              <p>默认拦截未授权内网地址探测，高危终端操作触发前端显式确认弹窗，过程每一步均可追溯。</p>
            </div>
          </div>
        </section>

        {/* 7. 冷色极光收尾 */}
        <section className="ix-closing reveal">
          <div className="ix-closing-glow" aria-hidden />
          <h2>准备好开始下一个任务了吗。</h2>
          <p>打开 A.ai，在洁净的工作区里直接把想法做成成果。</p>
          <div className="ix-actions">
            <a className="ix-btn" href="/A.ai/chat">
              进入工作区 <Arrow />
            </a>
            {!user && (
              <a className="ix-btn-ghost" href="/login">
                账号登录
              </a>
            )}
          </div>
        </section>
      </main>

      <footer className="ix-foot">
        <span className="ix-foot-brand">
          <CoreLogo size={14} morph={false} />
          <span>A.ai</span>
        </span>
        <span className="ix-foot-meta">Built for quiet focus · v0.2.1</span>
        <span className="ix-foot-copy">© 2026 A.ai</span>
      </footer>
    </div>
  );
}

/* =====================================================================
   子组件：产品交互舞台 / Bento 动效卡片 / 排版组件
   ===================================================================== */

function AppStage({ root }: { root: React.RefObject<HTMLDivElement | null> }) {
  const wrap = useRef<HTMLDivElement>(null);
  const [scene, setScene] = useState<StageScene>("code");
  const [step, setStep] = useState(0);
  const [inView, setInView] = useState(false);

  // 滚动进入视口时，窗体从 9deg 轻仰角丝滑贴合至正面视角
  useEffect(() => {
    const sc = root.current;
    const el = wrap.current;
    if (!sc || !el) return;
    let raf = 0;
    const updateTilt = () => {
      raf = 0;
      const r = el.getBoundingClientRect();
      const vh = window.innerHeight || 900;
      const p = Math.min(1, Math.max(0, (vh * 0.92 - r.top) / (vh * 0.56)));
      const eased = 1 - (1 - p) ** 3;
      el.style.setProperty("--tilt-x", `${((1 - eased) * 8.5).toFixed(2)}deg`);
      el.style.setProperty("--tilt-scale", `${(0.955 + eased * 0.045).toFixed(4)}`);
      el.style.setProperty("--tilt-y", `${((1 - eased) * 18).toFixed(1)}px`);
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(updateTilt);
    };
    updateTilt();
    sc.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      sc.removeEventListener("scroll", onScroll);
      cancelAnimationFrame(raf);
    };
  }, [root]);

  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const io = new IntersectionObserver(([e]) => setInView(e.isIntersecting), {
      root: root.current,
      threshold: 0.25,
    });
    io.observe(el);
    return () => io.disconnect();
  }, [root]);

  useEffect(() => {
    if (!inView || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const timer = window.setInterval(() => setStep((s) => (s + 1) % 4), 1450);
    return () => window.clearInterval(timer);
  }, [inView, scene]);

  const currentMeta = STAGE_SCENES.find((s) => s.id === scene)!;

  return (
    <div className="stage-perspective" ref={wrap}>
      <div className="stage-controls" role="tablist" aria-label="切换工作台演示场景">
        {STAGE_SCENES.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={scene === item.id}
            className={`stage-tab ${scene === item.id ? "active" : ""}`}
            onClick={() => {
              setScene(item.id);
              setStep(0);
            }}
          >
            {item.label}
          </button>
        ))}
      </div>

      <div className="app-window">
        <div className="app-titlebar">
          <div className="app-traffic" aria-hidden>
            <i />
            <i />
            <i />
          </div>
          <span className="app-url">{currentMeta.title}</span>
          <span className="app-pill">v0.2.1</span>
        </div>

        <div className="app-body">
          {/* 左栏 */}
          <aside className="app-side">
            <div className="app-side-brand">
              <CoreLogo size={14} morph={false} />
              <span>工作区</span>
            </div>
            <div className="app-nav-group">
              <div className={`app-nav-item ${scene === "code" ? "active" : ""}`}>重构与样式分层</div>
              <div className={`app-nav-item ${scene === "data" ? "active" : ""}`}>十年复利增长测算</div>
              <div className={`app-nav-item ${scene === "agents" ? "active" : ""}`}>系统源码并发审查</div>
            </div>
            <div className="app-side-foot">
              <span className="app-avatar">A</span>
              <span>本地 SQLite · 已隔离</span>
            </div>
          </aside>

          {/* 中央对话与 Trace 链路 */}
          <div className="app-chat">
            {scene === "code" && (
              <>
                <div className="mock-user">把 globals 里的重置放进 @layer base，避免覆盖组件样式</div>
                <div className="mock-trace">
                  <TraceStep state={step >= 1 ? "done" : "run"} name="read_file" detail="packages/ui/src/globals.css" />
                  <TraceStep state={step >= 2 ? "done" : step === 1 ? "run" : "idle"} name="edit_file" detail="加入 @layer base 作用域" />
                  <TraceStep state={step >= 3 ? "done" : step === 2 ? "run" : "idle"} name="run_command" detail="pnpm typecheck · 通过" />
                </div>
                <div className="mock-reply">
                  已将通配重置收敛至 <code>@layer base</code>，类型检查与 242 项测试全部通过。
                </div>
              </>
            )}

            {scene === "data" && (
              <>
                <div className="mock-user">按 5% 年利率测算 10 年复利，并生成交互表格</div>
                <div className="mock-trace">
                  <TraceStep state={step >= 1 ? "done" : "run"} name="run_python" detail="测算 1–10 年复利序列" />
                  <TraceStep state={step >= 2 ? "done" : step === 1 ? "run" : "idle"} name="create_artifact" detail="复利增长测算.md" />
                </div>
                <div className="mock-reply">
                  10 年期末本息合计 <strong>16,288.95</strong>，累计收益 +62.89%，右侧已打开图表预览。
                </div>
              </>
            )}

            {scene === "agents" && (
              <>
                <div className="mock-user">并发检查依赖边界、类型定义与现有测试回归情况</div>
                <div className="mock-trace">
                  <TraceStep state={step >= 1 ? "done" : "run"} name="subagent #1" detail="客户端模块依赖扫描" />
                  <TraceStep state={step >= 2 ? "done" : "run"} name="subagent #2" detail="全仓库 TypeScript 校验" />
                  <TraceStep state={step >= 3 ? "done" : step >= 1 ? "run" : "idle"} name="subagent #3" detail="242 项回归测试汇总" />
                </div>
                <div className="mock-reply">
                  3 条子任务已完成汇总核验，所有修改保持零冲突且可直接交付。
                </div>
              </>
            )}
          </div>

          {/* 右侧画布实时投影 */}
          <div className="app-canvas">
            {scene === "code" && (
              <div className="mock-diff">
                <div className="mock-canvas-head">
                  <span>globals.css</span>
                  <span className="diff-badge">+6 -4</span>
                </div>
                <div className="diff-line muted">  :root &#123; --focus-ring: #0071e3; &#125;</div>
                <div className="diff-line del">- * &#123; box-sizing: border-box; &#125;</div>
                <div className="diff-line add">+ @layer base &#123;</div>
                <div className="diff-line add">+   * &#123; box-sizing: border-box; &#125;</div>
                <div className="diff-line add">+ &#125;</div>
                <div className="diff-ok">✓ 242 passed · 0 failed</div>
              </div>
            )}

            {scene === "data" && (
              <div className="mock-chart">
                <div className="mock-canvas-head">
                  <span>10 年复利走势</span>
                  <span className="chart-total">¥ 16,288.95</span>
                </div>
                <div className="mock-bars">
                  {STAGE_BARS.map((bar, idx) => (
                    <div key={bar.label} className="mock-bar-col">
                      <span
                        className="mock-bar-fill"
                        style={{
                          height: `${bar.h}%`,
                          animationDelay: `${idx * 65}ms`,
                        }}
                      />
                      <small>{bar.label}</small>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {scene === "agents" && (
              <div className="mock-threads">
                <div className="mock-canvas-head">
                  <span>并行线程监控</span>
                  <span className="thread-status">3 / 3 Done</span>
                </div>
                {[
                  { name: "依赖白名单检查", pct: step >= 1 ? 100 : 62 },
                  { name: "类型与构建验证", pct: step >= 2 ? 100 : 78 },
                  { name: "自动化单元测试", pct: step >= 3 ? 100 : 48 },
                ].map((item) => (
                  <div key={item.name} className="mock-thread-row">
                    <div className="mock-thread-meta">
                      <span>{item.name}</span>
                      <span>{item.pct}%</span>
                    </div>
                    <div className="mock-thread-track">
                      <i style={{ width: `${item.pct}%` }} />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function TraceStep({ state, name, detail }: { state: "idle" | "run" | "done"; name: string; detail: string }) {
  return (
    <div className={`mock-step ${state}`}>
      <i className="mock-step-dot" aria-hidden />
      <code>{name}</code>
      <span>{detail}</span>
    </div>
  );
}

function BentoCard({
  span,
  tone = "light",
  eyebrow,
  title,
  desc,
  children,
}: {
  span: "wide" | "narrow";
  tone?: "light" | "dark";
  eyebrow: string;
  title: string;
  desc: string;
  children: React.ReactNode;
}) {
  return (
    <article
      className={`bento-card span-${span} tone-${tone} reveal`}
      onPointerMove={(e) => {
        const r = e.currentTarget.getBoundingClientRect();
        e.currentTarget.style.setProperty("--mx", `${e.clientX - r.left}px`);
        e.currentTarget.style.setProperty("--my", `${e.clientY - r.top}px`);
      }}
    >
      <div className="bento-viz">{children}</div>
      <div className="bento-copy">
        <span className="bento-eyebrow">{eyebrow}</span>
        <h3>{title}</h3>
        <p>{desc}</p>
      </div>
    </article>
  );
}

function ParallelDiagram() {
  return (
    <div className="viz-parallel" aria-hidden>
      <svg className="viz-parallel-svg" viewBox="0 0 440 160" fill="none">
        <path id="p1" d="M88 80 C 155 80, 175 28, 250 28" stroke="url(#grad-blue)" strokeWidth="1.6" strokeOpacity=".45" />
        <path id="p2" d="M88 80 L 250 80" stroke="url(#grad-teal)" strokeWidth="1.6" strokeOpacity=".45" />
        <path id="p3" d="M88 80 C 155 80, 175 132, 250 132" stroke="url(#grad-blue)" strokeWidth="1.6" strokeOpacity=".45" />
        <circle r="3.5" fill="#0ea5e9">
          <animateMotion dur="2.6s" repeatCount="indefinite" path="M88 80 C 155 80, 175 28, 250 28" />
        </circle>
        <circle r="3.5" fill="#10b981">
          <animateMotion dur="2.2s" repeatCount="indefinite" path="M88 80 L 250 80" />
        </circle>
        <circle r="3.5" fill="#06b6d4">
          <animateMotion dur="2.9s" repeatCount="indefinite" path="M88 80 C 155 80, 175 132, 250 132" />
        </circle>
        <defs>
          <linearGradient id="grad-blue" x1="88" y1="80" x2="250" y2="28" gradientUnits="userSpaceOnUse">
            <stop stopColor="#0071e3" />
            <stop offset="1" stopColor="#06b6d4" />
          </linearGradient>
          <linearGradient id="grad-teal" x1="88" y1="80" x2="250" y2="80" gradientUnits="userSpaceOnUse">
            <stop stopColor="#0284c7" />
            <stop offset="1" stopColor="#10b981" />
          </linearGradient>
        </defs>
      </svg>
      <div className="viz-node root">主 Agent</div>
      <div className="viz-branches">
        <div className="viz-node sub">
          <i className="dot blue" />
          <span>代码检索</span>
        </div>
        <div className="viz-node sub">
          <i className="dot teal" />
          <span>沙箱验证</span>
        </div>
        <div className="viz-node sub">
          <i className="dot cyan" />
          <span>文档汇总</span>
        </div>
      </div>
    </div>
  );
}

function SandboxDemo() {
  return (
    <div className="viz-terminal">
      <div className="viz-term-line err">
        <span className="tag">TRY 1</span>
        <code>NameError: rate is undefined</code>
      </div>
      <div className="viz-term-line patch">
        <span className="tag">PATCH</span>
        <code>edit_file · line 14 fixed</code>
      </div>
      <div className="viz-term-line ok">
        <span className="tag">PASS</span>
        <code>✓ 12 / 12 tests passed</code>
      </div>
      <div className="viz-term-guard">
        <i />
        <span>SSRF &amp; 路径边界拦截开启</span>
      </div>
    </div>
  );
}

function MemoryStack() {
  return (
    <div className="viz-stack" aria-hidden>
      <div className="stack-layer l3">
        <span>技能沉淀</span>
        <code>ui-audit · 3 rules</code>
      </div>
      <div className="stack-layer l2">
        <span>长期记忆</span>
        <code>偏好：先给方案再改代码</code>
      </div>
      <div className="stack-layer l1">
        <span>SQLite 本地库</span>
        <code>独立账号加密工作区</code>
      </div>
    </div>
  );
}

function CanvasAndHeatmap() {
  const [tab, setTab] = useState<"heat" | "diff">("heat");
  return (
    <div className="viz-canvas-wrap">
      <div className="viz-mini-tabs">
        <button type="button" className={tab === "heat" ? "on" : ""} onClick={() => setTab("heat")}>
          36 周活跃光谱
        </button>
        <button type="button" className={tab === "diff" ? "on" : ""} onClick={() => setTab("diff")}>
          实时 Diff 视图
        </button>
      </div>
      {tab === "heat" ? (
        <div className="viz-cold-heat" aria-hidden>
          {HEAT_LEVELS.map((lv, idx) => (
            <i
              key={idx}
              className={lv ? `c${lv}` : ""}
              style={{ animationDelay: `${(idx % 18) * 35}ms` }}
            />
          ))}
        </div>
      ) : (
        <div className="viz-mini-diff">
          <div>
            <code>src/Intro.css</code>
            <span>+128 -42</span>
          </div>
          <p className="add">+ background: light-dark(#ffffff, #060a10);</p>
          <p className="add">+ accent: #0071e3 / #10b981;</p>
        </div>
      )}
    </div>
  );
}

/* ---------------- 通用小组件 ---------------- */

function Arrow() {
  return (
    <svg className="ix-arrow" width="14" height="14" viewBox="0 0 16 16" aria-hidden>
      <path d="M3.5 8h9M8.5 4l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function ThemeGlyph({ mode }: { mode: "auto" | "light" | "dark" }) {
  if (mode === "dark") {
    return (
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden>
        <path d="M20 14.5A8.5 8.5 0 1 1 9.5 4a7 7 0 0 0 10.5 10.5Z" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
      </svg>
    );
  }
  if (mode === "light") {
    return (
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden>
        <circle cx="12" cy="12" r="4" stroke="currentColor" strokeWidth="1.8" />
        <path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M18.4 5.6 17 7M7 17l-1.4 1.4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      </svg>
    );
  }
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden>
      <circle cx="12" cy="12" r="8.5" stroke="currentColor" strokeWidth="1.8" />
      <path d="M12 3.5a8.5 8.5 0 0 0 0 17V3.5Z" fill="currentColor" />
    </svg>
  );
}

function SplitText({ text, delay = 0, accent = false }: { text: string; delay?: number; accent?: boolean }) {
  return (
    <span className={`split ${accent ? "accent" : ""}`} aria-label={text}>
      {Array.from(text).map((ch, i) => (
        <span key={i} aria-hidden style={{ animationDelay: `${delay + i * 0.032}s` }}>
          {ch}
        </span>
      ))}
    </span>
  );
}

function Stat({ value, suffix, label }: { value: number; suffix?: string; label: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [n, setN] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let raf = 0;
    const io = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return;
        io.disconnect();
        const t0 = performance.now();
        const tick = (now: number) => {
          const p = Math.min(1, (now - t0) / 1000);
          setN(Math.round(value * (1 - (1 - p) ** 3)));
          if (p < 1) raf = requestAnimationFrame(tick);
        };
        raf = requestAnimationFrame(tick);
      },
      { threshold: 0.4 },
    );
    io.observe(el);
    return () => {
      io.disconnect();
      cancelAnimationFrame(raf);
    };
  }, [value]);

  return (
    <div className="spec-item" ref={ref}>
      <div className="spec-val">
        {n}
        {suffix && <small>{suffix}</small>}
      </div>
      <div className="spec-label">{label}</div>
    </div>
  );
}

function Manifesto({ text, root }: { text: string; root: React.RefObject<HTMLDivElement | null> }) {
  const ref = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    const sc = root.current;
    const el = ref.current;
    if (!sc || !el) return;
    const chars = [...el.querySelectorAll<HTMLSpanElement>("span")];
    let raf = 0;
    const update = () => {
      raf = 0;
      const r = el.getBoundingClientRect();
      const vh = window.innerHeight || 900;
      const p = Math.min(1, Math.max(0, (vh * 0.84 - r.top) / (r.height + vh * 0.28)));
      const lit = p * chars.length;
      chars.forEach((node, idx) => {
        node.style.opacity = String(0.16 + 0.84 * Math.min(1, Math.max(0, lit - idx)));
      });
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(update);
    };
    update();
    sc.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      sc.removeEventListener("scroll", onScroll);
      cancelAnimationFrame(raf);
    };
  }, [root]);

  return (
    <section className="ix-manifesto">
      <p ref={ref} aria-label={text}>
        {Array.from(text).map((ch, idx) => (
          <span key={idx} aria-hidden>
            {ch}
          </span>
        ))}
      </p>
    </section>
  );
}
