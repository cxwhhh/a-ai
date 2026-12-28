import { currentUser, unauthorized } from "../../../../../../packages/application/users/src/auth";
import { searchInternetGoogleFirst } from "../../../../../../packages/tools/src/web-search";

const NEUTRAL_ERROR = "暂时无法获取搜索结果，请检查网络连接后重试";

/**
 * 浏览器式工作台互联网搜索接口（默认 Google，失败后后端静默切换百度）。
 * 响应体与错误文案严格不暴露 engine、fallbackFrom 或具体搜索引擎名称。
 */
export async function GET(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();

  const url = new URL(req.url);
  const q = (url.searchParams.get("q") ?? "").trim();
  if (!q) {
    return Response.json({ error: "请输入搜索关键词" }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }
  if (q.length > 500) {
    return Response.json({ error: "搜索关键词过长" }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }

  const rawLimit = Number(url.searchParams.get("limit"));
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 10) : 10;

  try {
    const data = await searchInternetGoogleFirst(q, { maxResults: limit, signal: req.signal });
    return Response.json(
      { query: data.query, results: data.results },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch {
    if (req.signal.aborted) {
      return new Response(null, { status: 499 });
    }
    return Response.json(
      { error: NEUTRAL_ERROR },
      { status: 502, headers: { "Cache-Control": "no-store" } },
    );
  }
}
