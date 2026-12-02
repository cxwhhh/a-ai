"use client";
import { useEffect, useState, type FormEvent } from "react";
import { CoreLogo } from "../intro/CoreLogo";
import { IEye, IEyeOff } from "../shared/Icons";
import { cx } from "../../utils/cx";
import "./LoginForm.css";

const slides = [
  { src: new URL("../../assets/auth/shark-collage.webp", import.meta.url).href, caption: "多智能体协同 · 工具直连" },
  { src: new URL("../../assets/auth/floral.webp", import.meta.url).href, caption: "温润纸感 · 专注对话" },
  { src: new URL("../../assets/auth/space-squid.webp", import.meta.url).href, caption: "沙箱执行 · 自动修复闭环" },
  { src: new URL("../../assets/auth/sunrise.webp", import.meta.url).href, caption: "长期记忆 · 技能沉淀" },
];

/** Apple 同心圆角 × Claude 温润纸感登录与注册页，调用原有 /api/auth/* 接口。 */
export function LoginForm() {
  const [mode, setMode] = useState<"login" | "register">("login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPwd, setShowPwd] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [slideIdx, setSlideIdx] = useState(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const registering = mode === "register";

  useEffect(() => {
    if (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const timer = window.setInterval(() => {
      setSlideIdx((prev) => (prev + 1) % slides.length);
    }, 5200);
    return () => window.clearInterval(timer);
  }, []);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const trimmedUser = username.trim();
    if (!trimmedUser) {
      setError("请输入用户名");
      return;
    }
    if (!password) {
      setError("请输入密码");
      return;
    }
    if (registering && password !== confirmPassword) {
      setError("两次输入的密码不一致");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/auth/${mode}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: trimmedUser, password }),
      });
      if (res.ok) {
        location.replace("/A.ai/chat");
        return;
      }
      const body = await res.json().catch(() => ({})) as { error?: string };
      setError(body.error || `请求失败（${res.status}）`);
    } catch {
      setError("网络错误，请重试");
    }
    setBusy(false);
  };

  return (
    <main className="aai-auth">
      <div className="aai-auth-stage">
        <div className="aai-auth-shell">
          <section className="aai-auth-form-pane">
            <div className="aai-auth-head">
              {!registering && (
                <div className="aai-auth-logo">
                  <CoreLogo size={56} morph={false} />
                </div>
              )}
              <div className="aai-auth-badge">
                <span className="aai-auth-dot" aria-hidden />
                <span>A.ai · 本地优先工作区</span>
              </div>
              <h1>{registering ? "创建您的账户" : "登录 A.ai"}</h1>
              <p>{registering ? "使用用户名和密码创建您的 A.ai 账户" : "继续你的对话、文件与长期记忆"}</p>
            </div>

            <form className="aai-auth-form" onSubmit={(e) => void submit(e)} noValidate>
              <label className="aai-auth-field">
                <span>用户名</span>
                <input
                  className="aai-auth-input"
                  name="username"
                  type="text"
                  autoComplete="username"
                  placeholder="请输入用户名"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  required
                />
              </label>

              <label className="aai-auth-field">
                <span>密码</span>
                <div className="aai-auth-input-wrap">
                  <input
                    className="aai-auth-input"
                    name="password"
                    type={showPwd ? "text" : "password"}
                    autoComplete={registering ? "new-password" : "current-password"}
                    placeholder={registering ? "设置登录密码" : "请输入密码"}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    required
                  />
                  <button
                    type="button"
                    className="aai-auth-reveal"
                    aria-label={showPwd ? "隐藏密码" : "显示密码"}
                    onClick={() => setShowPwd((v) => !v)}
                  >
                    {showPwd ? <IEyeOff width={15} height={15} /> : <IEye width={15} height={15} />}
                  </button>
                </div>
              </label>

              {registering && (
                <label className="aai-auth-field">
                  <span>确认密码</span>
                  <div className="aai-auth-input-wrap">
                    <input
                      className="aai-auth-input"
                      name="confirmPassword"
                      type={showConfirm ? "text" : "password"}
                      autoComplete="new-password"
                      placeholder="请再次输入密码"
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      required
                    />
                    <button
                      type="button"
                      className="aai-auth-reveal"
                      aria-label={showConfirm ? "隐藏确认密码" : "显示确认密码"}
                      onClick={() => setShowConfirm((v) => !v)}
                    >
                      {showConfirm ? <IEyeOff width={15} height={15} /> : <IEye width={15} height={15} />}
                    </button>
                  </div>
                </label>
              )}

              {error && (
                <div className="aai-auth-error" role="alert">
                  {error}
                </div>
              )}

              <button type="submit" className="aai-auth-submit" disabled={busy}>
                {busy ? (registering ? "注册中…" : "登录中…") : (registering ? "注册并登录" : "登录")}
              </button>
            </form>

            <div className="aai-auth-switch-row">
              <span>{registering ? "已有账号？" : "没有账号？"}</span>
              <button
                type="button"
                className="aai-auth-switch"
                onClick={() => {
                  setMode(registering ? "login" : "register");
                  setConfirmPassword("");
                  setError("");
                }}
              >
                {registering ? "去登录" : "注册一个"}
              </button>
            </div>
          </section>

          <aside className="aai-auth-media-pane" aria-label="产品视觉轮播">
            <div className="aai-auth-media-frame">
              {slides.map((slide, idx) => (
                <img
                  key={slide.src}
                  src={slide.src}
                  alt={slide.caption}
                  className={cx("aai-auth-slide", idx === slideIdx && "active")}
                  loading={idx === 0 ? "eager" : "lazy"}
                />
              ))}
              <div className="aai-auth-dots" role="tablist" aria-label="切换展示图">
                {slides.map((slide, idx) => (
                  <button
                    key={slide.src}
                    type="button"
                    role="tab"
                    aria-selected={idx === slideIdx}
                    aria-label={`第 ${idx + 1} 张`}
                    className={cx("aai-auth-dot-btn", idx === slideIdx && "active")}
                    onClick={() => setSlideIdx(idx)}
                  />
                ))}
              </div>
            </div>
          </aside>
        </div>

        <footer className="aai-auth-footnote">
          <a href="/A.ai" className="aai-auth-back">返回 A.ai 介绍页</a>
        </footer>
      </div>
    </main>
  );
}
