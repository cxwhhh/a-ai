import type { RouteContext } from "../../../../../../router";
import { currentUser, notFound, unauthorized } from "../../../../../../../../../packages/application/users/src/auth";
import { db } from "../../../../../../../../../packages/storage/src/db";
import { userTerminal } from "../../../../../../../../../packages/terminal-runtime/src/manager";
import { readLog } from "../../../../../../../../../packages/terminal-runtime/src/output";
import { stripVTControlCharacters } from "node:util";

/** 只接受服务端生成的 ID。用户可查看自己的终端或终止进程，不能通过此路由发送命令。 */
async function resolve(req: Request, { params }: RouteContext) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  const sessionId = (await params).id;
  const query = new URL(req.url).searchParams;
  const id = query.get("id");
  if (!id || !db().prepare("SELECT 1 FROM sessions WHERE id=? AND user_id=?").get(sessionId, user.id)) return notFound();
  return { sessionId, id, userId: user.id, query, terminal: userTerminal(user.id, sessionId, id) };
}

export async function GET(req: Request, ctx: RouteContext) {
  const target = await resolve(req, ctx);
  if (target instanceof Response) return target;
  const cursor = Number(target.query.get("cursor") ?? "0");
  const search = target.query.get("search") || undefined;
  if (!Number.isSafeInteger(cursor) || cursor < 0 || (search && search.length > 256))
    return Response.json({ error: "无效的日志游标或搜索词" }, { status: 400 });
  const options = { cursor, search, limit: 4000 };
  try {
    const page = target.terminal?.page(options) ?? readLog(target, target.id, options);
    return Response.json({ ...page, output: stripVTControlCharacters(page.output) }, { headers: { "Cache-Control": "private, no-store" } });
  } catch { return notFound(); }
}

export async function DELETE(req: Request, ctx: RouteContext) {
  const target = await resolve(req, ctx);
  if (target instanceof Response) return target;
  if (!target.terminal) return notFound();
  await target.terminal.stop();
  return new Response(null, { status: 204 });
}
