import { existsSync } from "node:fs";
import path from "node:path";
import { DATA_DIR, db } from "../../storage/src/db";

/** 联网策略属于整台服务，不放进个人偏好；最早注册的账号作为部署管理账号。 */
export function canManageNetwork(userId: string): boolean {
  return db().prepare("SELECT id FROM users ORDER BY created_at, rowid LIMIT 1").get()?.id === userId;
}

/** 没有保存过时沿用环境变量；版本号使开关往返切换也不会重新使用旧的联网容器。 */
export function networkPolicy(): { enabled: boolean; revision: number } {
  const row = db().prepare("SELECT enabled, revision FROM sandbox_network WHERE id = 1").get();
  return row ? { enabled: !!row.enabled, revision: Number(row.revision) } : { enabled: process.env.A_SANDBOX_NETWORK === "1", revision: 0 };
}

/**
 * 供 sandboxInfo() 读取当前联网策略：
 * 若数据库已打开或磁盘上已有 a.db，则优先读数据库（使设置页开关实时覆盖 docker/seatbelt/bwrap）；
 * 否则回退读取环境变量，避免纯单元测试或构建期意外在仓库目录创建空 .data/a.db。
 */
export function readSandboxNetworkEnabled(): boolean {
  const g = globalThis as unknown as { __aDb?: unknown };
  if (g.__aDb || existsSync(/*turbopackIgnore: true*/ path.join(DATA_DIR, "a.db"))) {
    try { return networkPolicy().enabled; } catch { /* 数据库尚未就绪时退回环境变量 */ }
  }
  return process.env.A_SANDBOX_NETWORK === "1";
}

/** 后台终端在同一服务进程内订阅策略变化；退出时必须注销，避免永久持有会话。 */
const listeners = new Set<() => void>();
export function onNetworkChange(stop: () => void) {
  listeners.add(stop);
  return () => listeners.delete(stop);
}

/** 写入确认后才返回新策略，数据库错误不会被当作保存成功。 */
export function saveNetworkPolicy(userId: string, enabled: boolean) {
  if (!canManageNetwork(userId)) throw new Error("只有最早注册的管理账号可以修改全局联网设置");
  db().prepare(`INSERT INTO sandbox_network (id, enabled, revision) VALUES (1, ?, 1)
    ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled, revision=sandbox_network.revision+1`).run(enabled ? 1 : 0);
  for (const stop of listeners) stop();
  return networkPolicy();
}
