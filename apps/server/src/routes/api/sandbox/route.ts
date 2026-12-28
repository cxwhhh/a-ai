import { currentUser, unauthorized } from "../../../../../../packages/application/users/src/auth";
import { listAudit } from "../../../../../../packages/telemetry/src/audit";
import { dockerProblem, sandboxInfo, unavailableTools } from "../../../../../../packages/sandbox/src/sandbox";
import { canManageNetwork, saveNetworkPolicy } from "../../../../../../packages/sandbox/src/sandbox-network";


/** GET：沙箱状态（隔离方式、授权目录、是否联网）+ 当前用户最近 200 条审计记录。设置页「沙箱」「审计日志」用 */
export async function GET(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  // docker 模式下顺便实际检查一次 Docker 能不能用，有问题放进 warnings 显示在设置页
  const info = sandboxInfo();
  const problem = await dockerProblem();
  const warning = problem && `Docker 沙箱现在不可用，run_command / run_python 已暂时停用：${problem}`;
  return Response.json({ unavailable: await unavailableTools(true), info: warning ? { ...info, warnings: [warning, ...info.warnings] } : info, canManageNetwork: canManageNetwork(user.id), audit: listAudit(user.id, 200) });
}

/** 更新全局沙箱联网策略（适用于 docker / seatbelt / bwrap），不接受目录、隔离方式等部署参数。 */
export async function PUT(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (!canManageNetwork(user.id)) return Response.json({ error: "请使用最早注册的管理账号修改" }, { status: 403 });
  if (sandboxInfo().mode === "local") return Response.json({ error: "当前是未隔离的本机模式，不支持沙箱联网开关" }, { status: 409 });
  const body = await req.json().catch(() => null);
  if (!body || typeof body.network !== "boolean") return Response.json({ error: "network 必须是布尔值" }, { status: 400 });
  saveNetworkPolicy(user.id, body.network);
  return Response.json({ network: sandboxInfo().network });
}
