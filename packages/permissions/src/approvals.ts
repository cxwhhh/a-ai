
import { audit } from "../../telemetry/src/audit";

/**
 * 工具执行前的“用户确认”（人在回路，human-in-the-loop）。
 *
 * 难点：SSE 只能服务端 → 浏览器单向推送。用户点“允许”必须另发一个请求（POST /api/approve），
 * 而 agent 循环要停在原地等它。做法是把一个还没 resolve 的 Promise 的 resolve 函数存进 Map：
 *
 *   run_command → ctx.confirm → waitApproval() 返回一个 Promise，agent 循环 await 它（停住）
 *   浏览器收到 approval 事件 → 显示确认卡片 → 用户点按钮 → POST /api/approve
 *   → answerApproval() 从 Map 里取出 resolve 调用 → Promise 完成 → agent 循环继续
 *
 * key 带用户 ID 和服务端生成的确认 ID，答复只能唤醒自己的这一次等待。
 * 存在内存里，只适合单进程部署（现在就是）；多实例时要换成 Redis 发布/订阅之类。
 */
export type ApprovalDecision = "allow" | "allow_session" | "deny";
export type ApprovalNotice = { approvalId: string; command: string; reason: string };

/** 主轮推流和独立子任务轮询共用决策语义。执行器的取消信号结束本次等待。 */
export async function requestOperationApproval(options: {
  userId: string; sessionId: string; mode?: "auto" | "readonly" | "ask"; signal?: AbortSignal;
  /** 来自执行器的实际工具名，不能从模型参数或审批文案推断。 */
  tool: string;
  /** 老调用方未提供策略时沿用原有敏感工具判断。 */
  approvalPolicy?: "command" | "explicit";
  request: Omit<ApprovalNotice, "approvalId"> & { readonly: boolean };
  opened(notice: ApprovalNotice): void;
  closed(allowed: boolean): void;
}) {
  const { userId, sessionId, request, signal, tool } = options;
  const key = grantKey(userId, sessionId, tool);
  // 这里只记录授权依据，命令、HTTP 正文及用户输入不再复制进审批记录。
  const record = (ok: boolean, reason: string) => {
    audit({ userId, sessionId, tool, command: "操作审批", sandbox: "approval", cwd: "", decision: ok ? "allowed" : "denied", reason });
    return ok;
  };
  if (signal?.aborted) return false;
  // 命令策略不代替删除、外部写请求的独立授权。子任务使用独立作用域。
  const sensitive = options.approvalPolicy === undefined
    ? /^(?:child:)?(?:file_op|http_request)$/.test(tool)
    : options.approvalPolicy === "explicit";
  if (!sensitive && options.mode === "auto") return record(true, "自动模式");
  if (!sensitive && (options.mode ?? "readonly") === "readonly" && request.readonly) return record(true, "只读自动");
  if ((grants.get(key)?.expiresAt ?? 0) > Date.now()) return record(true, "临时授权");
  grants.delete(key);
  const notice = { approvalId: crypto.randomUUID(), command: request.command, reason: `[${tool}] ${request.reason}` };
  const wait = waitApproval(userId, notice.approvalId, signal);
  options.opened(notice);
  const decision = await wait;
  const allowed = decision !== "deny" && !signal?.aborted;
  if (allowed && decision === "allow_session") {
    const grant = { userId, sessionId, tool, expiresAt: Date.now() + GRANT_MS };
    grants.set(key, grant);
    // 旧定时器不能撤销同名工具稍后获得的新授权。
    setTimeout(() => { if (grants.get(key) === grant) grants.delete(key); }, GRANT_MS).unref();
  }
  options.closed(allowed);
  return record(allowed, !allowed ? "拒绝、超时或取消" : decision === "allow_session" ? "授权 30 分钟" : "单次允许");
}

const WAIT_MS = 5 * 60_000;
const waiting = new Map<string, (d: ApprovalDecision) => void>();
/** 进程内授权不落盘。清理定时器即使延迟执行，每次决策也要核对过期时间。 */
const GRANT_MS = 30 * 60_000;
const grants = new Map<string, { userId: string; sessionId: string; tool: string; expiresAt: number }>();
const grantKey = (userId: string, sessionId: string, tool: string) => JSON.stringify([userId, sessionId, tool]);

/** 等用户决定。5 分钟没人处理、或用户点了停止，都算拒绝 */
export function waitApproval(userId: string, approvalId: string, signal?: AbortSignal): Promise<ApprovalDecision> {
  const key = `${userId}:${approvalId}`;
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve("deny");
    const done = (d: ApprovalDecision) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      waiting.delete(key);
      resolve(d);
    };
    const onAbort = () => done("deny");
    const timer = setTimeout(() => done("deny"), WAIT_MS);
    signal?.addEventListener("abort", onAbort, { once: true });
    waiting.set(key, done);
  });
}

/** 用户点了按钮。返回 false = 这个确认已经超时、已处理过，或者不是这个用户的 */
export function answerApproval(userId: string, approvalId: string, d: ApprovalDecision) {
  const done = waiting.get(`${userId}:${approvalId}`);
  done?.(d);
  return !!done;
}

/** 仅展示本人当前会话的临时授权。撤销不终止已经开始的操作。 */
export function sessionGrants(userId: string, sessionId: string) {
  return [...grants.values()].filter(g => g.userId === userId && g.sessionId === sessionId && g.expiresAt > Date.now())
    .map(({ tool, expiresAt }) => ({ tool, expiresAt }));
}

export function revokeGrant(userId: string, sessionId: string, tool: string) {
  if (grants.delete(grantKey(userId, sessionId, tool))) {
    audit({ userId, sessionId, tool, command: "撤销临时授权", cwd: "", sandbox: "approval", decision: "allowed" });
  }
}
