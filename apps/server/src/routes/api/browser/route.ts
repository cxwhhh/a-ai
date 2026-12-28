import { currentUser, unauthorized } from "../../../../../../packages/application/users/src/auth";
import { browserFrame } from "../../../browser";

/** 只接收已登录客户端的同源 JSON 操作，第三方页面无法用表单提交浏览请求。 */
export async function POST(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  const site = req.headers.get("sec-fetch-site");
  if ((site && site !== "same-origin") || !/^application\/json(?:;|$)/i.test(req.headers.get("content-type") ?? "")) {
    return new Response(null, { status: 403 });
  }
  const length = Number(req.headers.get("content-length"));
  if (!length || length > 65536) return new Response(null, { status: 413 });
  const request = await req.json().catch(() => null);
  return browserFrame(user.id, request, req.signal);
}
