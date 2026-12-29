import { deleteSession, getSession, renameSession, setMultiAgent, setSessionCommandApproval } from "../../../../../../../packages/storage/src/store";
import { isCommandApprovalMode } from "../../../../../../../packages/protocol/src/lib/settings";
import type { RouteContext } from "../../../../router";
import { moveSession } from "../../../../../../../packages/application/projects/src/projects";
import { currentUser, notFound, unauthorized } from "../../../../../../../packages/application/users/src/auth";
import { setArchive } from "../../../../../../../packages/session/src/archive-admission";
import { parseModelSelection, setModelSelection } from "../../../../../../../packages/session/src/model-selection";
import { getSettings } from "../../../../../../../packages/application/settings/src/settings";
import { collectOutputs } from "../../../../../../../packages/protocol/src/lib/outputs";
import { openSessionWorkspace } from "../../../../../../../packages/workspace/src/session-workspace";
import { statWorkspaceOutput } from "../../../../../../../packages/workspace/src/output-files";


type Ctx = { runtime: RouteContext["runtime"]; params: Promise<{ id: string }> };

/**
 * 读、改名、删除都带上 user.id：别人的会话和不存在的会话一样，统一返回 404。
 * 不返回 403 是因为 403 等于告诉对方“这个 id 存在，只是你没权限”。
 */
export async function GET(req: Request, { params, runtime }: Ctx) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  const s = getSession((await params).id, user.id);
  if (!s) return notFound();
  const scope = openSessionWorkspace(user.id, s.id);
  if (!scope) return notFound();
  const { outputs } = collectOutputs(s.messages, s.artifacts);
  const unavailable = await Promise.all(outputs.map(async ({ key, view }) => {
    // 成品有独立的会话快照。只有依赖磁盘的文件入口要因缺失而隐藏。
    return view.type === "file" && !(await statWorkspaceOutput(scope.workspace, view.path)) ? key : undefined;
  }));
  s.unavailableOutputKeys = unavailable.filter((key) => key !== undefined);
  return Response.json(s);
}

export async function PATCH(req: Request, { params, runtime }: Ctx) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  const body = ((await req.json().catch(() => null)) ?? {}) as { title?: string; projectId?: string | null; archived?: unknown; modelSelection?: unknown; multiAgent?: unknown; commandApproval?: unknown };
  const id = (await params).id;
  if (typeof body.archived === "boolean") {
    const result = setArchive((sid, uid) => runtime.agents.get(sid, uid), "session", id, user.id, body.archived,
      (sessionId, userId) => !!runtime.subagents?.isBusy({ sessionId, userId }));
    if (result === "busy") return Response.json({ error: "请等对话停止并收尾后再归档" }, { status: 409 });
    return result === "ok" ? Response.json({ ok: true }) : notFound();
  }
  if (body.modelSelection !== undefined) {
    const selection = parseModelSelection(body.modelSelection, getSettings(user.id));
    if (!selection) return Response.json({ error: "所选模型或思考强度不可用" }, { status: 400 });
    return setModelSelection(id, user.id, selection) ? Response.json(selection) : notFound();
  }
  if (body.multiAgent !== undefined) {
    if (typeof body.multiAgent !== "boolean") return Response.json({ error: "多 Agent 模式必须是布尔值" }, { status: 400 });
    const session = getSession(id, user.id);
    if (!session) return notFound();
    if (session.projectId) return Response.json({ error: "项目会话自动使用多 Agent 协作" }, { status: 409 });
    return setMultiAgent(id, user.id, body.multiAgent) ? Response.json({ multiAgent: body.multiAgent }) : notFound();
  }
  if (body.commandApproval !== undefined) {
    if (body.commandApproval !== null && !isCommandApprovalMode(body.commandApproval)) {
      return Response.json({ error: "命令权限模式无效" }, { status: 400 });
    }
    return setSessionCommandApproval(id, user.id, body.commandApproval)
      ? Response.json({ commandApproval: body.commandApproval })
      : notFound();
  }
  // { projectId }：移进项目 / 移出项目（null）
  if (Object.hasOwn(body, "projectId")) return moveSession(id, body.projectId || null, user.id) ? Response.json({ ok: true }) : notFound();
  const { title } = body;
  if (typeof title !== "string" || !title.trim()) return Response.json({ error: "标题不能为空" }, { status: 400 });
  const meta = renameSession(id, user.id, title.trim().slice(0, 80));
  return meta ? Response.json(meta) : notFound();
}

export async function DELETE(req: Request, { params, runtime }: Ctx) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  const { id } = await params;
  if (!deleteSession(id, user.id)) return notFound();
  await runtime.subagents?.cancelSession({ sessionId: id, userId: user.id });
  await runtime.agents.dispose(id, user.id);
  return new Response(null, { status: 204 });
}
