"use client";
import { useState } from "react";
import { api } from "../../lib/client";
import { useApprovals, type PendingApproval } from "../../lib/live";
import "./ApprovalDock.css";

/**
 * 命令确认弹窗：固定在输入框正上方（以前放在思维链里，过程收起时就看不到）。
 *   需要你确认                        还有 1 条
 *   原因
 *   $ 命令原文
 *   [1  允许          ]
 *   [2  临时允许      ]               ← 一行一个按钮
 *   [3  拒绝          ]
 * 同时有几条在等（模型并行调用了多个命令）时，一次只显示最早的一条，答完自动换下一条。
 * 点完按钮不马上消失，等服务端发来 approval_end 再收起，这样“已经被处理”才是真的。
 */
export interface ExtraApprovalItem {
  sourceLabel: string;
  approval: PendingApproval;
  onJump?(): void;
}

export function ApprovalDock(props: { extraApprovals?: ExtraApprovalItem[]; onResolved?(): void } = {}) {
  const approvals = useApprovals();
  const ids = Object.keys(approvals);
  if (ids.length) {
    const approval = approvals[ids[0]];
    // 切换到相同 callId 的另一张确认卡时，也要重建 busy/err 状态。
    return <ApprovalCard key={approval.approvalId} {...approval} more={ids.length - 1 + (props.extraApprovals?.length ?? 0)} onResolved={props.onResolved} />;
  }
  const extra = props.extraApprovals?.[0];
  if (!extra) return null;
  return (
    <ApprovalCard
      key={extra.approval.approvalId}
      {...extra.approval}
      sourceLabel={extra.sourceLabel}
      onJump={extra.onJump}
      more={(props.extraApprovals?.length ?? 1) - 1}
      onResolved={props.onResolved}
    />
  );
}

const CHOICES = [
  { d: "allow", label: "允许" },
  { d: "allow_session", label: "允许 30 分钟", hint: "本会话该工具的后续操作，可在右上角「工具与权限」撤销" },
  { d: "deny", label: "拒绝" },
] as const;

export function ApprovalCard({ approvalId, command, reason, more = 0, sourceLabel, onJump, onResolved }: PendingApproval & {
  more?: number;
  sourceLabel?: string;
  onJump?(): void;
  onResolved?(): void;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const answer = async (d: (typeof CHOICES)[number]["d"]) => {
    setBusy(true);
    setErr("");
    try {
      await api.approve(approvalId, d);
      onResolved?.();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };
  return (
    <div className="apd" role="alertdialog" aria-label="需要你确认">
      <div className="apd-head">
        <span>{sourceLabel ? `来自子 Agent · ${sourceLabel}` : "需要你确认"}</span>
        {onJump && (
          <button type="button" className="apd-jump" onClick={onJump}>查看线程</button>
        )}
        {more > 0 && <span className="apd-more">还有 {more} 条</span>}
      </div>
      {reason && <div className="apd-reason">{reason}</div>}
      <pre className="apd-cmd">{/^(删除|创建文件|替换文件|局部编辑) /.test(command) ? command : `$ ${command}`}</pre>
      <div className="apd-actions">
        {CHOICES.map((c, i) => (
          <button key={c.d} className={`apd-btn ${c.d === "allow" ? "primary" : ""}`} disabled={busy} onClick={() => answer(c.d)}>
            <span className="apd-num">{i + 1}</span>
            <span>{c.label}</span>
            {"hint" in c && <span className="apd-hint">{c.hint}</span>}
          </button>
        ))}
      </div>
      {err && <div className="tr-err">{err}</div>}
    </div>
  );
}
