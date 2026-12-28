import { promises as fs } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";
import { fitReadPage, READ_PAGE_CHARS, readPageBudget, safePageEnd } from "../../protocol/src/lib/tool-result-budget";
import { DATA_DIR } from "../../storage/src/db";
import { resolvePath } from "../../workspace/src/access";
import { hashFileBytes, readFileHash } from "../../workspace/src/file-fingerprint";
import { commitWorkspaceFile, readWorkspaceFile, replaceWorkspaceFile } from "../../workspace/src/file-write";
import type { Tool } from "../../tool-runtime/src/types";

/**
 * 文件工具使用执行入口传入的工作区。聊天会话分别传入自己的持久目录。
 * 这是 agent 安全的基本功 —— 沙箱（sandbox）：
 * （代码里的 turbopackIgnore 注释只是告诉打包器：这些路径是运行时才确定的，不要去追踪）
 * 模型给出的路径一律先 resolve，再检查是否还在工作区内，防止 ../../ 逃逸到系统文件或别的用户的目录。
 */

export function workspaceOf(userId: string) {
  if (!/^[a-z0-9_-]+$/i.test(userId)) throw new Error("非法用户 id");
  return path.join(/*turbopackIgnore: true*/ DATA_DIR, "users", userId, "workspace");
}

export function safePath(root: string, p = ".") {
  const full = path.resolve(root, p);
  if (full !== root && !full.startsWith(root + path.sep)) throw new Error("路径超出工作区");
  return full;
}

export const listFiles: Tool<{ path?: string }> = {
  parallelSafe: true,
  meta: { effect: "readonly" },
  spec: {
    name: "list_files",
    description:
      "列出一个目录下的文件和子文件夹（只看这一层），返回 {path, items: [{name, size}]}，文件夹名以 / 结尾。" +
      "适合：不知道有哪些文件时先看一眼，或确认某个文件夹里有什么。" +
      "不要用于：在多层目录里找某类文件（用 glob）；找包含某段文字的文件（用 grep）。同一个目录看过就不要再列，除非刚刚改动过。" +
      "路径：相对路径 = 工作区，授权目录用绝对路径。",
    parameters: {
      type: "object",
      properties: { path: {
        type: "string",
        description: "目录：相对工作区的路径，或授权目录里的绝对路径。例：.、data、/Users/me/Documents。不填 = 工作区根目录"
      } },
    },
  },
  async run({ path: p }, ctx) {
    if (!ctx.readPath) await fs.mkdir(ctx.workspace, { recursive: true });
    const { full: dir, shown } = ctx.readPath ? ctx.readPath(p) : resolvePath(ctx.workspace, p, "read");
    const entries = await fs.readdir(/*turbopackIgnore: true*/ dir, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
      throw new Error(e.code === "ENOENT" ? `目录不存在：${shown}。用 list_files 看上一级目录，或用 glob 按名字找` : e.code === "ENOTDIR" ? `${shown} 是文件不是目录，用 read_file 读它` : e.message);
    });
    const items = await Promise.all(
      entries
        // 目录扫描只按当前目录中的条目取信息，避免 stat 跟到其它会话的链接目标。
        .filter((e) => !e.name.startsWith(".") && (e.isDirectory() || e.isFile()))
        .map(async (e) => {
          const st = await fs.stat(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ dir, e.name));
          return {
            name: e.name + (e.isDirectory() ? "/" : ""),
            size: e.isDirectory() ? undefined : st.size
          };
        }),
    );
    return { content: JSON.stringify({
      path: shown,
      items
    }) };
  },
};

/** 先取连续完整行，再按实际回执大小收缩。只有首行自身也放不下时才需要列游标。 */
const READ_LINES = 3_000;
const MAX_READ_LINES = 8_000;
/** 避免整份超大日志/数据文件一次读入内存导致 OOM；超过此体积引导改用 grep / query_data / run_python。 */
const MAX_READ_FILE_BYTES = 20 * 1024 * 1024;

export const readFile: Tool<{
  path: string;
  offset?: number;
  column?: number;
  limit?: number
}> = {
  parallelSafe: true,
  meta: { effect: "readonly" },
  spec: {
    name: "read_file",
    description:
      "读取一个文本文件（代码、txt、md、csv、json、日志），返回 {path, totalLines, startLine, endLine, content, nextOffset?, nextColumn?}。" +
      "content 每行前面带行号和制表符（例：\"  12\\tprint(x)\"），行号只是显示用，不属于文件内容，edit_file 时不要带上。" +
      `默认最多 ${READ_LINES} 行，按窗口自动分页。需要全貌时直接读，只找局部先 grep 再指定 offset/limit。续读将 nextOffset 传给 offset，若还有 nextColumn 则同时传给 column。` +
      "不要用于：PDF、Word、Excel、PPT（用 read_document）；图片等二进制文件（用 run_python）；对 csv 做统计（用 run_python + pandas，不要整份读进来心算）。",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "相对工作区的文件路径，或授权目录里的绝对路径。例：notes.md、/Users/me/Documents/a.txt"
        },
        offset: {
          type: "integer",
          description: "从第几行开始读（从 1 开始）。不填 = 1"
        },
        column: {
          type: "integer",
          description: "起始行内的 UTF-16 偏移，默认 0，超长行续读用上次返回的 nextColumn"
        },
        limit: {
          type: "integer",
          description: `最多读几行，默认 ${READ_LINES}，最大 ${MAX_READ_LINES}`
        },
      },
      required: ["path"],
    },
  },
  async run({ path: p, offset, column = 0, limit }, ctx) {
    const { full, shown } = ctx.readPath ? ctx.readPath(p) : resolvePath(ctx.workspace, p, "read");
    const st = await fs.stat(/*turbopackIgnore: true*/ full).catch(() => null);
    if (!st) throw new Error(`文件不存在：${shown}。先用 glob 或 list_files 确认文件名和路径`);
    if (st.isDirectory()) throw new Error(`${shown} 是目录不是文件，用 list_files 看里面有什么`);
    if (st.size > MAX_READ_FILE_BYTES) {
      throw new Error(`${shown} 太大（${(st.size / 1048576).toFixed(1)} MB），超过 read_file 的 ${MAX_READ_FILE_BYTES / 1048576} MB 上限。大表格用 query_data，大文本用 run_python 或 grep 按需检索`);
    }
    const text = await fs.readFile(/*turbopackIgnore: true*/ full, "utf8");
    if (text.slice(0, 8000).includes("\0")) throw new Error("这是二进制文件，不能按文本读取。PDF、Word、Excel、PPT 用 read_document；其他格式用 run_python 处理");
    const lines = text.split(/\r?\n/);
    if (lines.at(-1) === "") lines.pop(); // 文件以换行结尾时，最后那个空串不算一行
    const start = Math.max(1, Math.floor(Number(offset) || 1));
    const max = Math.min(Math.max(1, Math.floor(Number(limit) || READ_LINES)), MAX_READ_LINES);
    const first = lines[start - 1] ?? "";
    if (!Number.isSafeInteger(column) || column < 0 || column > first.length || safePageEnd(first, column) !== column) {
      throw new Error("column 必须是起始行内的有效偏移，续读请使用上次返回的 nextColumn");
    }
    const budget = readPageBudget(ctx.contextWindow);
    const header = {
      path: shown, totalLines: lines.length, startLine: start,
      ...(start > lines.length && lines.length ? { note: `文件只有 ${lines.length} 行` } : {}),
    };
    const numbered = (line: number, value: string) => `${String(line).padStart(6)}\t${value}`;
    const out: string[] = [];
    let chars = 0;
    for (let i = start - 1; i < lines.length && out.length < max; i++) {
      const line = i === start - 1 ? first.slice(column) : lines[i];
      if (chars + line.length > READ_PAGE_CHARS) break;
      chars += line.length + 1;
      out.push(numbered(i + 1, line));
    }
    if (out.length || start > lines.length) {
      const page = fitReadPage(out.length, budget, count => {
        const endLine = start - 1 + count;
        return { ...header, endLine, content: out.slice(0, count).join("\n"),
          ...(endLine < lines.length ? { nextOffset: endLine + 1 } : {}) };
      });
      if (page) return { content: JSON.stringify(page) };
    }
    // 压缩代码、单行 JSON 等不能丢弃行尾。保留原始行号，续读从该行下一列开始。
    const chunk = fitReadPage(Math.min(READ_PAGE_CHARS, first.length - column), budget, size => {
      const end = safePageEnd(first, column + size);
      return { ...header, endLine: start, content: numbered(start, first.slice(column, end)),
        ...(end < first.length ? { nextOffset: start, nextColumn: end }
          : start < lines.length ? { nextOffset: start + 1 } : {}) };
    });
    if (!chunk || ("nextColumn" in chunk && chunk.nextColumn === column)) throw new Error("当前模型窗口过小，无法容纳文件回执");
    return { content: JSON.stringify(chunk) };
  },
};

/**
 * 精确替换：把文件里的 old_string 换成 new_string（和 Claude Code 的 Edit 工具同一个思路）。
 * 为什么不用 write_file 整体覆盖：改 1 行也要把整个文件重新生成一遍，又慢又费 token，
 * 还容易把没打算改的地方“顺手”改坏。只发要改的那一段，模型出错的面积小得多。
 * 要求 old_string 在文件里唯一：不唯一时报错并告诉模型出现在哪几行，让它多带几行上下文。
 */
export const editFile: Tool<{
  path: string;
  old_string: string;
  new_string: string;
  replace_all?: boolean;
  purpose?: string
}> = {
  meta: { effect: "workspace_write", writeTargets: ({ path }) => [{ raw: path }] },
  spec: {
    name: "edit_file",
    description:
      "修改已有的文本文件：把 old_string 精确替换成 new_string，返回 {path, replacements, line, preview}（preview 是改完后的那一段，不用再 read_file 确认）。" +
      "适合：改已有文件里的一处或几处。使用前先用 read_file 看过要改的那一段。" +
      "old_string 必须和文件内容逐字一致（包括缩进和空格，不要带 read_file 显示的行号），并且在文件中唯一；不唯一时多带几行上下文，确实要全部替换时设 replace_all=true。new_string 为空字符串 = 删除这段。" +
      "不要用于：新建文件或几乎整个重写（用 write_file）；改名、移动（用 file_op）。",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "相对工作区的文件路径，或可读写授权目录里的绝对路径。例：src/main.py"
        },
        old_string: {
          type: "string",
          description: "要被替换的原文（逐字一致，含缩进）"
        },
        new_string: {
          type: "string",
          description: "替换后的新内容"
        },
        replace_all: {
          type: "boolean",
          description: "替换所有出现的地方（例如改变量名）。默认 false"
        },
      },
      required: ["path", "old_string", "new_string"],
    },
  },
  async run({ path: p, old_string, new_string, replace_all }, ctx) {
    const { full, shown, inWorkspace } = ctx.writePath ? ctx.writePath(p) : resolvePath(ctx.workspace, p, "write");
    let original: Buffer;
    try {
      original = await fs.readFile(/*turbopackIgnore: true*/ full);
    } catch {
      throw new Error(`文件不存在：${shown}。新建文件请用 write_file`);
    }
    const text = original.toString("utf8");
    let oldS = String(old_string ?? "");
    let newS = String(new_string ?? "");
    if (!oldS) throw new Error("old_string 不能为空。新建或整体重写文件请用 write_file");
    if (oldS === newS) throw new Error("old_string 和 new_string 相同，没有需要修改的内容。如果文件已经是想要的样子，这一步可以跳过");
    // Windows 换行（\r\n）的文件：模型给的一般是 \n，统一成文件自己的换行再找
    if (!text.includes(oldS) && text.includes("\r\n")) {
      oldS = oldS.replace(/\r?\n/g, "\r\n");
      newS = newS.replace(/\r?\n/g, "\r\n");
    }

    const positions = findAll(text, oldS);
    if (!positions.length) throw new Error(notFoundHint(text, oldS));
    if (positions.length > 1 && !replace_all)
      throw new Error(
        `old_string 在文件中出现了 ${positions.length} 次（第 ${positions.map((i) => lineAt(text, i)).slice(0, 10).join("、")} 行），无法确定改哪一处。` +
          "请多带几行上下文让它唯一，或者设 replace_all=true 全部替换。",
      );

    // 用 split/join 而不是 String.replace：replace 会把 new_string 里的 $& $1 当成特殊符号
    const next = replace_all ? text.split(oldS).join(newS) : text.slice(0, positions[0]) + newS + text.slice(positions[0] + oldS.length);
    const bytes = Buffer.from(next, "utf8");
    // 右侧 Markdown 也可写入工作区。从读到提交之间出现了其他编辑，就让模型重读。
    // Windows 同时预览时，文件或临时文件可能短暂被占用。重试同一份替换，每次都核对原字节。
    let checkpointed = false;
    for (let attempt = 0; ; attempt++) {
      ctx.signal?.throwIfAborted();
      try {
        if (ctx.writePath && ctx.writePath(p).full !== full) throw new Error("写入目标已变化");
        const replaced = replaceWorkspaceFile(full, original, bytes, () => {
          if (inWorkspace && !checkpointed) ctx.checkpointFileWrite?.(shown, hashFileBytes(original), hashFileBytes(bytes));
          checkpointed = true;
        });
        if (!replaced) throw new Error(`文件已被更新：${shown}。请重新读取修改位置后再编辑`);
        break;
      } catch (error) {
        const cause = error as NodeJS.ErrnoException;
        if (process.platform !== "win32" || attempt >= 3 || cause.syscall !== "rename" ||
          !["EPERM", "EBUSY", "EACCES"].includes(cause.code ?? "")) throw error;
        await delay(40 * (attempt + 1), undefined, { signal: ctx.signal });
      }
    }

    // 返回修改后那一段（前后各带 2 行），模型不用再 read_file 就能确认改对了
    const line = lineAt(next, positions[0]);
    const all = next.split(/\r?\n/);
    const span = newS.split(/\r?\n/).length;
    const from = Math.max(1, line - 2);
    const to = Math.min(all.length, line + span + 1);
    const preview = all
      .slice(from - 1, to)
      .map((l, k) => `${String(from + k).padStart(6)}\t${l}`)
      .join("\n");
    return { content: JSON.stringify({
      path: shown,
      replacements: replace_all ? positions.length : 1,
      line,
      preview: preview.slice(0, 4000)
    }) };
  },
};

function findAll(text: string, s: string) {
  const out: number[] = [];
  for (let i = text.indexOf(s); i !== -1; i = text.indexOf(s, i + s.length)) out.push(i);
  return out;
}

const lineAt = (text: string, index: number) => text.slice(0, index).split("\n").length;

/**
 * 找不到时给模型一个线索：最常见的原因是缩进 / 空格不一致，或者带上了 read_file 的行号。
 * 用 old_string 的第一行（去掉首尾空白）在文件里找，找到就告诉它在第几行、原文长什么样。
 */
function notFoundHint(text: string, oldS: string) {
  let msg = "在文件中找不到 old_string。";
  if (/^\s*\d+\t/.test(oldS)) return msg + "看起来带上了 read_file 显示的行号，请去掉每行开头的行号和制表符再试。";
  const first = oldS.split("\n").find((l) => l.trim())?.trim();
  if (first) {
    const lines = text.split(/\r?\n/);
    const hit = lines.findIndex((l) => l.includes(first));
    if (hit !== -1) return msg + `第一行在文件第 ${hit + 1} 行能找到，但后面的内容或缩进不一致。文件原文：\n${lines.slice(hit, hit + 6).join("\n")}\n请先用 read_file 读这一段，照原文复制 old_string。`;
  }
  return msg + "请先用 read_file（或 grep）找到要改的原文，逐字复制（包括缩进）后再试。";
}

export const writeFile: Tool<{
  path: string;
  content: string;
  purpose?: string
}> = {
  meta: { effect: "workspace_write", writeTargets: ({ path }) => [{ raw: path }] },
  spec: {
    name: "write_file",
    description:
      "创建一个文本文件，或整体覆盖已有文件（自动创建上级目录），返回 {path, bytes}。" +
      "适合：新建代码、脚本、配置、数据文件，或者要把文件彻底重写。用户指定了保存路径，或后面的脚本要读这个文件时，用它。" +
      "不要用于：只改已有文件的一部分（用 edit_file，更快也不容易改坏）；只是给用户看的成品，不需要留在工作区（用 create_artifact）；二进制文件、图片（用 run_python 生成）。" +
      "同名文件会被直接覆盖，覆盖用户的文件之前先确认。",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "相对工作区的文件路径，或可读写授权目录里的绝对路径。例：output/report.md"
        },
        content: {
          type: "string",
          description: "文件的完整内容（不是增量修改）"
        },
      },
      required: ["path", "content"],
    },
  },
  async run({ path: p, content }, ctx) {
    const bytes = Buffer.from(String(content ?? ""), "utf8");
    if (ctx.writePath) {
      ctx.signal?.throwIfAborted();
      const { full, shown } = ctx.writePath(p);
      const previous = readWorkspaceFile(full);
      commitWorkspaceFile(full, previous, bytes, (before, expected) => ctx.checkpointFileWrite?.(shown, before, expected));
      return { content: JSON.stringify({ path: shown, bytes: bytes.length, created: previous === null }) };
    }
    const { full, shown, inWorkspace } = resolvePath(ctx.workspace, p, "write");
    let created: boolean | undefined;
    if (inWorkspace && ctx.checkpointFileWrite) {
      const beforeHash = await readFileHash(full, ctx.signal);
      created = beforeHash === null;
      ctx.signal?.throwIfAborted();
      ctx.checkpointFileWrite(shown, beforeHash, hashFileBytes(bytes));
    }
    ctx.signal?.throwIfAborted();
    await fs.mkdir(path.dirname(full), { recursive: true });
    ctx.signal?.throwIfAborted();
    await fs.writeFile(full, bytes);
    return { content: JSON.stringify({
      path: shown,
      bytes: bytes.length,
      created
    }) };
  },
};
