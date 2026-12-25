import type { RouteContext } from "../../../../../../router";
import { currentUser, notFound, unauthorized } from "../../../../../../../../../packages/application/users/src/auth";
import { db } from "../../../../../../../../../packages/storage/src/db";
import { revokeGrant, sessionGrants } from "../../../../../../../../../packages/permissions/src/approvals";
import { activeTerminals } from "../../../../../../../../../packages/terminal-runtime/src/manager";

/** 只允许查询或撤销本人会话的授权。授予仍需回答服务端发起的具体审批。 */
async function controls(req: Request, { params }: RouteContext, revoke: boolean) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  const session = (await params).id;
  if (!db().prepare("SELECT 1 FROM sessions WHERE id=? AND user_id=?").get(session, user.id)) return notFound();
  if (revoke) {
    const name = new URL(req.url).searchParams.get("tool");
    if (!name) return Response.json({ error: "缺少工具名" }, { status: 400 });
    revokeGrant(user.id, session, name);
  }
  return Response.json({ grants: sessionGrants(user.id, session), terminals: activeTerminals(user.id, session) },
    { headers: { "Cache-Control": "private, no-store" } });
}

export const GET = (req: Request, ctx: RouteContext) => controls(req, ctx, false);
export const DELETE = (req: Request, ctx: RouteContext) => controls(req, ctx, true);
