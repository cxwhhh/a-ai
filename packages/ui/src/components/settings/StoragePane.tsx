"use client";
import { useEffect, useState } from "react";
import { InlineConfirm, SettingsRow, SettingsSection } from "./SettingsPrimitives";
import { IRetry } from "../shared/Icons";
import "./StoragePane.css";

type Usage = { bytes: number; count: number };
type StorageState = {
  admin: boolean;
  mode: string;
  limitMiB: number;
  workspace: { uploads: number; output: number; other: number };
  managed: Record<"run" | "cache" | "test" | "evaluation" | "report", Usage>;
  dockerCache: { containers: number; bytes: number | null; scratchBytes: number | null };
};
const format = (bytes: number) => bytes < 1024 ? `${bytes} B` : bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / 1024 ** 2).toFixed(1)} MiB`;

export function StoragePane() {
  const [data, setData] = useState<StorageState | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [quota, setQuota] = useState(512);
  const [hoveredCat, setHoveredCat] = useState<string | null>(null);
  const load = async () => {
    const response = await fetch("/api/storage", { cache: "no-store" });
    if (!response.ok) throw new Error("无法读取存储用量");
    const snapshot: StorageState = await response.json();
    setData(snapshot);
    setQuota(snapshot.limitMiB);
  };
  useEffect(() => { void load().catch((error) => setStatus(error.message)); }, []);

  const change = async (action: "refresh" | "clear-cache" | "clear-tests" | "set-quota") => {
    setBusy(true);
    setStatus("");
    try {
      if (action === "refresh") await load();
      else {
        const response = await fetch("/api/storage", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, mib: quota }) });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || "操作失败");
        await load();
        setStatus(action === "set-quota" ? "配额已保存，从下一轮临时执行开始生效。"
          : `已回收 ${result.removed} 项${result.failed ? `，${result.failed} 项暂无法回收` : ""}。`);
      }
    } catch (error) {
      if (action === "clear-tests") throw error;
      setStatus(error instanceof Error ? error.message : "操作失败");
    }
    finally { setBusy(false); }
  };

  const categories = data ? [
    { label: "上传附件", hint: "随消息上传到工作区的文件", size: data.workspace.uploads, color: "#7091e6" },
    { label: "交付文件", hint: "写入输出目录的文件", size: data.workspace.output, color: "#3ca989" },
    { label: "其他工作区", hint: "其余工作区文件及测评报告", size: data.workspace.other + (data.admin ? data.managed.report.bytes : 0), color: "#a089d2" },
    { label: "运行暂存", hint: "工具执行临时文件及可见测试现场", size: data.managed.run.bytes + (data.dockerCache.scratchBytes ?? 0) + (data.admin ? data.managed.test.bytes + data.managed.evaluation.bytes : 0), color: "#db9b54", partial: data.dockerCache.scratchBytes === null },
    { label: "工具缓存", hint: "工具运行目录和可读取的容器缓存", size: data.managed.cache.bytes + (data.dockerCache.bytes ?? 0), color: "#8393a6", partial: data.dockerCache.bytes === null },
  ] : [];
  const total = categories.reduce((sum, category) => sum + category.size, 0);

  return <>
    <SettingsSection title="空间占用总览" action={
      <button className="icon-btn" type="button" aria-label="刷新存储用量" title="刷新存储用量" disabled={busy} onClick={() => void change("refresh")}><IRetry /></button>
    }>
      {data ? <>
        <div className="set-block storage-overview">
          <span className="set-hint">{categories.some((category) => category.partial) ? "已统计用量 · 部分容器用量暂不可用" : "总占用"}</span>
          <strong>{format(total)}</strong>
          <div className={`storage-bar${hoveredCat ? " filtering" : ""}`} role="img" aria-label={`分类占比：${categories.map((category) => `${category.label} ${format(category.size)}`).join("、")}`} onMouseLeave={() => setHoveredCat(null)}>
            {categories.filter(({ size }) => size > 0).map(({ label, size, color }) => (
              <span
                key={label}
                className={hoveredCat === label ? "hi" : undefined}
                style={{ flexGrow: size / total, background: color }}
                onMouseEnter={() => setHoveredCat(label)}
              />
            ))}
          </div>
        </div>
        {categories.map(({ label, hint, size, color, partial }) => (
          <div
            key={label}
            className={`set-row storage-row${hoveredCat && hoveredCat !== label ? " dimmed" : ""}`}
            onMouseEnter={() => size > 0 && setHoveredCat(label)}
            onMouseLeave={() => setHoveredCat(null)}
          >
            <div className="set-row-description">
              <div className="set-label"><span className="storage-category"><i style={{ background: color }} />{label}</span></div>
              <div className="set-hint">{hint}</div>
            </div>
            <div className="set-ctl"><span className="storage-value">{partial ? "已知 " : ""}{format(size)}</span></div>
          </div>
        ))}
      </> : !status && <div className="set-empty">正在读取存储用量…</div>}
    </SettingsSection>

    {data && <SettingsSection title="缓存与清理">
      <SettingsRow label="空闲工具缓存" hint="清理当前未使用的缓存">
        <span className="storage-value">{data.dockerCache.bytes === null ? "已知 " : ""}{format(data.managed.cache.bytes + (data.dockerCache.bytes ?? 0))}</span>
        <button type="button" className="btn" disabled={busy} onClick={() => void change("clear-cache")}>清理空闲缓存</button>
      </SettingsRow>
      {data.admin && <>
        <SettingsRow label="历史测试现场" hint="清理已结束测试的临时文件，测评报告会保留">
          <span className="storage-value">{format(data.managed.test.bytes + data.managed.evaluation.bytes)}</span>
          <InlineConfirm label="清理测试文件" question="确认删除已结束测试的临时现场？" disabled={busy}
            onConfirm={() => change("clear-tests")} />
        </SettingsRow>
        <SettingsRow label="测评报告"><span className="storage-value">{format(data.managed.report.bytes)}</span></SettingsRow>
      </>}
    </SettingsSection>}

    {data?.mode === "docker" && <SettingsSection title="Docker 空间配额">
      <SettingsRow label="单轮临时空间" hint="Docker 临时执行和该容器的缓存共用"
        htmlFor={data.admin ? "storage-quota" : undefined}>
        {data.admin ? <>
          <div className="set-unit">
            <input id="storage-quota" className="set-input num" type="number" min={32} max={512} step={1} value={Number.isNaN(quota) ? "" : quota} onChange={(event) => setQuota(event.target.valueAsNumber)} />
            <span>MiB</span>
          </div>
          <button type="button" className="btn" disabled={busy || quota === data.limitMiB || !Number.isInteger(quota) || quota < 32 || quota > 512}
            onClick={() => void change("set-quota")}>保存</button>
        </> : <span className="pill">{data.limitMiB} MiB</span>}
      </SettingsRow>
    </SettingsSection>}
    {status && <div className="set-notice" role="status">{status}</div>}
  </>;
}
