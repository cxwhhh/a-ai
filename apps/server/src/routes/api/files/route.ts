import { isUtf8 } from "node:buffer";
import { createReadStream, existsSync, promises as fs, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { safePath } from "../../../../../../packages/tools/src/files";
import { currentUser, notFound, unauthorized } from "../../../../../../packages/application/users/src/auth";
import { readDocument } from "../../../../../../packages/tools/src/documents";
import { resolvePath } from "../../../../../../packages/workspace/src/access";
import { hashFileBytes } from "../../../../../../packages/workspace/src/file-fingerprint";
import { replaceWorkspaceFile } from "../../../../../../packages/workspace/src/file-write";
import { registerWorkspaceFile, workspaceFilePath } from "../../../../../../packages/storage/src/workspace-files";
import { markdownTaskMarker } from "../../../../../../packages/protocol/src/markdown-task";
import { normalizeOutputPath } from "../../../../../../packages/protocol/src/lib/outputs";
import { isSessionArchived } from "../../../../../../packages/session/src/archive-admission";
import { legacyFilePath, openSessionWorkspace } from "../../../../../../packages/workspace/src/session-workspace";


const MAX = 200_000;
const isMarkdown = (name: string) => /\.(md|markdown)$/i.test(name);
/** raw 预览只放行这几种：图片和 PDF。svg/html 这类能带脚本的不在这里，避免上传的文件在本站域名下执行代码 */
const MIME: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", bmp: "image/bmp", avif: "image/avif",
  pdf: "application/pdf",
};

/** 仅为完整 UTF-8 文本签发编辑版本。预览格式即使头部看似文本也只提供原有查看能力。 */
function editableText(file: string, bytes: Buffer) {
  const ext = path.extname(file).slice(1).toLowerCase();
  return bytes.length <= MAX && !bytes.includes(0) && isUtf8(bytes)
    && !Object.hasOwn(MIME, ext) && !["docx", "xlsx", "pptx"].includes(ext);
}

/**
 * GET /api/files?sessionId=…&path=demo/result.txt
 * 给右侧文件弹窗用：读取工作区内的文件或目录；传 `locate=1` 时按裸文件名在当前工作区有界查找唯一真实路径。
 * search 按相对路径子串搜索前 50 个文件。相对路径和文件 ID 都在服务端校验过的对话范围内解析。
 */
export async function GET(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  const q = new URL(req.url).searchParams;
  const sessionId = q.get("sessionId") ?? "";
  const scope = openSessionWorkspace(user.id, sessionId);
  if (!scope) return notFound();
  const { workspace } = scope;
  const id = q.get("id");
  const legacy = q.get("legacy") === "1";
  const search = q.get("search")?.trim();
  if (search && !legacy) {
    const paths = await locateWorkspaceFile(workspace, search, true);
    return Response.json({ paths });
  }
  const p = id ? workspaceFilePath(sessionId, id) : q.get("path") || ".";
  if (!p) return Response.json({ error: "文件不存在" }, { status: 404 });
  if (q.get("locate") === "1" && !legacy) {
    try {
      const { full } = ownedPath(workspace, p);
      await fs.stat(/*turbopackIgnore: true*/ full);
      return Response.json({ path: p === "." ? "." : (normalizeOutputPath(p) ?? p), found: true });
    } catch {
      if (p.includes("/") || p.includes("\\") || p === "." || p === "..") {
        return Response.json({ path: p, found: false, candidates: [] });
      }
      const matches = await locateWorkspaceFile(workspace, p);
      if (matches.length === 1) return Response.json({ path: matches[0], found: true });
      return Response.json({ path: p, found: false, candidates: matches.slice(0, 5) });
    }
  }
  try {
    const { full, shown } = legacy ? { full: legacyFilePath(user.id, p), shown: p } : ownedPath(workspace, p);
    const st = await fs.stat(/*turbopackIgnore: true*/ full);
    if (st.isDirectory()) {
      const entries = await fs.readdir(/*turbopackIgnore: true*/ full, { withFileTypes: true });
      const isRoot = p === "." || p === "";
      const items = entries
        .filter((e) => !e.name.startsWith(".") && (e.isDirectory() || e.isFile()) && !isHiddenWorkspaceCacheDir(full, e.name, isRoot))
        .map((e) => ({ name: e.name, dir: e.isDirectory() }))
        .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
      return Response.json({ path: p, type: "dir", items });
    }
    if (legacy) return notFound();
    if (!st.isFile()) return Response.json({ path: p, error: "只能读取普通文件" }, { status: 404 });
    const streamFile = () => Readable.toWeb(createReadStream(full)) as ReadableStream<Uint8Array>;
    // ?raw=1：直接返回文件本身，给图片 <img> 和 PDF <iframe> 预览用（上传的附件点开能看到原样）
    if (q.get("raw")) {
      const type = MIME[path.extname(full).slice(1).toLowerCase()];
      if (!type) return new Response("不支持预览这种文件", { status: 415 });
      return new Response(streamFile(), { headers: { "Content-Type": type, "Cache-Control": "private, no-cache", "X-Content-Type-Options": "nosniff" } });
    }
    // ?download=1：原样下载（Word / Excel / PPT 这类不能直接显示的文件用）。
    // 强制 attachment + octet-stream，浏览器只会存成文件，不会在本站打开执行
    if (q.get("download")) {
      const name = encodeURIComponent(path.basename(full));
      return new Response(streamFile(), {
        headers: { "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename*=UTF-8''${name}`, "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-cache" },
      });
    }
    const file = await fs.open(full, "r");
    let buf: Buffer;
    try {
      const prefix = Buffer.alloc(Math.min(st.size, MAX + 1));
      const { bytesRead } = await file.read(prefix);
      buf = prefix.subarray(0, bytesRead);
    } finally {
      await file.close();
    }
    const binary = buf.subarray(0, 8000).includes(0);
    const ext = path.extname(full).slice(1).toLowerCase();
    // Office 文件：借用 read_document 的解析，取出文字给右侧预览（以前只显示“二进制文件，无法预览”）
    let preview: string | undefined;
    if (["docx", "xlsx", "pptx"].includes(ext)) {
      try {
        const r = await readDocument.run({ path: p }, { workspace } as Parameters<typeof readDocument.run>[1]);
        preview = String(JSON.parse(r.content).content ?? "");
      } catch {
        /* 解析失败就只给下载 */
      }
    }
    return Response.json({
      path: p,
      id: registerWorkspaceFile(sessionId, shown),
      ...(buf.length === st.size && editableText(full, buf) ? { revision: hashFileBytes(buf) } : {}),
      type: "file",
      size: st.size,
      mtime: st.mtimeMs,
      binary,
      content: binary ? "" : buf.toString("utf8", 0, Math.min(buf.length, MAX)),
      truncated: st.size > MAX,
      ext,
      preview,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return Response.json({ path: p, error: msg.includes("ENOENT") ? "文件不存在" : msg }, { status: 404 });
  }
}

/** PUT 按文件 ID 和读取时的 revision 保存已有文本。冲突返回 409，客户端保留草稿。 */
export function PUT(req: Request) {
  return updateFile(req, "text");
}

/** PATCH 只提交任务标记位置和勾选状态，旧客户端仍按原协议更新 Markdown。 */
export function PATCH(req: Request) {
  return updateFile(req, "task");
}

async function updateFile(req: Request, mode: "task" | "text") {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (!/^application\/json(?:;|$)/i.test(req.headers.get("content-type") ?? "")) {
    return Response.json({ error: "需要 JSON 请求" }, { status: 415 });
  }
  const body = await req.json().catch(() => null);
  if (!body || typeof body.id !== "string" || typeof body.revision !== "string" || !/^[a-f\d]{64}$/.test(body.revision) ||
      (mode === "task" ? !Number.isSafeInteger(body.itemStart) || typeof body.checked !== "boolean" : typeof body.content !== "string")) {
    return Response.json({ error: "无效的文件修改" }, { status: 400 });
  }
  const sessionId = new URL(req.url).searchParams.get("sessionId") ?? "";
  const scope = openSessionWorkspace(user.id, sessionId);
  if (!scope) return notFound();
  const p = workspaceFilePath(sessionId, body.id);
  if (!p) return Response.json({ error: "文件不存在" }, { status: 404 });
  if (isSessionArchived(sessionId, user.id)) return Response.json({ error: "对话或项目已归档，请先恢复" }, { status: 409 });
  const conflict = () => Response.json({ error: mode === "task" ? "文件已更新，已重新载入，请核对后再勾选" : "文件已更新，请复制草稿后重新载入" }, { status: 409 });
  try {
    const { full, shown } = ownedPath(scope.workspace, p, "write");
    if (shown !== p) return notFound();
    const st = statSync(full);
    if (!st.isFile() || st.size > MAX || (mode === "task" && !isMarkdown(full))) {
      return Response.json({ error: "只能修改完整的文本文件" }, { status: 400 });
    }
    const before = readFileSync(full);
    if (hashFileBytes(before) !== body.revision) return conflict();
    if (!editableText(full, before)) return Response.json({ error: "文件不可编辑" }, { status: 400 });
    let content: string = body.content;
    if (mode === "task") {
      const text = before.toString("utf8");
      const marker = markdownTaskMarker(text, body.itemStart);
      if (marker === undefined) return Response.json({ error: "找不到对应的任务项" }, { status: 400 });
      content = text.slice(0, marker) + (body.checked ? "x" : " ") + text.slice(marker + 1);
    }
    const next = Buffer.from(content, "utf8");
    if (next.length > MAX) return Response.json({ error: "文件超过 200,000 字节" }, { status: 413 });
    if (next.includes(0) || next.toString("utf8") !== content) return Response.json({ error: "需要有效的 UTF-8 文本" }, { status: 400 });
    if (!replaceWorkspaceFile(full, before, next)) return conflict();
    return Response.json({ content, revision: hashFileBytes(next), mtime: statSync(full).mtimeMs, size: next.length });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return Response.json({ error: "文件不存在" }, { status: 404 });
    return Response.json({ error: "工作区文件保存失败" }, { status: 500 });
  }
}

/** 隐藏运行期生成的缓存目录（__pycache__ 及旧工作区根下由 macOS Python 写出的 Library 缓存），避免误伤包含用户文件的同名目录。 */
function isHiddenWorkspaceCacheDir(fullDir: string, entryName: string, isRoot: boolean): boolean {
  if (entryName === "__pycache__") return true;
  if (!isRoot || entryName !== "Library") return false;
  const libDir = path.join(fullDir, "Library");
  if (existsSync(path.join(libDir, "Caches", "com.apple.python"))) return true;
  try {
    const children = readdirSync(libDir).filter((n) => !n.startsWith("."));
    return children.length === 1 && children[0] === "Caches";
  } catch {
    return false;
  }
}

/** 在当前会话工作区内有界 BFS 查找同名文件，跳过隐藏目录、node_modules 与缓存目录。 */
async function locateWorkspaceFile(workspace: string, fileName: string, partial = false): Promise<string[]> {
  const MAX_DEPTH = 6;
  const MAX_ENTRIES = 2000;
  const targetLower = fileName.toLowerCase();
  const exact: string[] = [];
  const insensitive: string[] = [];
  const queue: { rel: string; full: string; depth: number }[] = [{ rel: "", full: workspace, depth: 0 }];
  let scanned = 0;

  while (queue.length > 0 && scanned < MAX_ENTRIES) {
    const current = queue.shift()!;
    const entries = await fs.readdir(/*turbopackIgnore: true*/ current.full, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (++scanned > MAX_ENTRIES) break;
      if (entry.name.startsWith(".")) continue;
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || isHiddenWorkspaceCacheDir(current.full, entry.name, current.rel === "")) continue;
        if (current.depth + 1 <= MAX_DEPTH) {
          const rel = current.rel ? `${current.rel}/${entry.name}` : entry.name;
          queue.push({ rel, full: path.join(current.full, entry.name), depth: current.depth + 1 });
        }
      } else if (entry.isFile()) {
        const rel = current.rel ? `${current.rel}/${entry.name}` : entry.name;
        if (partial) {
          if (rel.toLowerCase().includes(targetLower)) exact.push(rel);
          if (exact.length === 50) return exact;
        } else if (entry.name === fileName) exact.push(rel);
        else if (entry.name.toLowerCase() === targetLower) insensitive.push(rel);
      }
    }
  }
  return exact.length > 0 ? exact : insensitive;
}

function ownedPath(workspace: string, name: string, mode: "read" | "write" = "read") {
  const target = resolvePath(workspace, safePath(workspace, name), mode);
  if (!target.inWorkspace) throw new Error("路径超出工作区");
  return target;
}
