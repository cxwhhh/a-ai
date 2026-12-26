import type { StoredMessage } from "../../protocol/src/lib/shared";
import type { Tool } from "./types";

/**
 * load_tools：按需加载工具的“开关”。
 *
 * 为什么需要它：工具越来越多，每一步请求都要把全部说明书发给模型，
 * 又占上下文、又贵，工具一多模型还更容易选错。所以工具分成两类（见 index.ts）：
 *   - 常用工具：每一步都带完整说明书（读写文件、终端、搜索……）
 *   - 按需工具：系统提示词里只有一行“名字 + 用途”的目录（见 deferredCatalog）
 *
 * 程序按本轮任务预载常用说明书，其余由模型读目录决定是否加载。
 * 例如用户说“做成 Word 发我”，模型在目录里看到“write_document：生成 Word/Excel/PPT 文件”，
 * 就先调用 load_tools({names:["write_document"]})。这个工具本身什么都不执行，只回一句“已加载”；
 * 真正起作用的是 run.ts：每一步发请求前从对话历史里找出“已经加载过哪些工具”，把它们的完整说明书加进 tools 列表，
 * 所以下一步模型就能看到参数、正常调用了。
 *
 * 和 load_skill 是同一个思路：目录常驻、全文按需（技能是“怎么做”，工具是“能做什么”）。
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function makeLoadTools(deferred: () => Tool<any>[]): Tool<{ names: string[] }> {
  return {
    meta: { effect: "readonly" },
    parallelSafe: true,
    spec: {
      name: "load_tools",
      description:
        "加载系统提示词「按需加载的工具」目录里的工具。加载后下一步起就能像其他工具一样调用（能看到完整参数）。" +
        "目录里的工具还没有完整参数时先调用它，用得上几个就一次加载几个；同一个会话里加载过的不用再加载。" +
        "不要用于：已经能直接调用的工具。",
      parameters: {
        type: "object",
        properties: {
          names: {
            type: "array",
            items: { type: "string" },
            description: '要加载的工具名，和目录里写的一样。例：["write_document"]、["query_data","make_chart"]'
          },
        },
        required: ["names"],
      },
    },
    async run({ names }, ctx) {
      const all = deferred().filter(t => !ctx.disabledTools?.[t.spec.name]);
      const want = [...new Set((names ?? []).map((n) => String(n).trim()).filter(Boolean))];
      const found = all.filter((t) => want.includes(t.spec.name));
      const unknown = want.filter((n) => !found.some((t) => t.spec.name === n));
      if (!found.length) {
        throw new Error(`目录里没有 ${unknown.join("、")}。能加载的是：${all.map((t) => t.spec.name).join("、")}；请检查本轮可用工具和禁用原因`);
      }
      return {
        content: JSON.stringify({
          loaded: found.map((t) => t.spec.name),
          ...(unknown.length ? {
            unknown,
            note: "这些工具本轮不能按需加载，请检查当前可用工具和禁用原因"
          } : {}),
          next: "下一步起可以直接调用，完整参数见工具列表",
        }),
      };
    },
  };
}

/**
 * 从对话历史里找出已经加载过的按需工具：
 *   - 调用过 load_tools，参数里写了的
 *   - 没加载就直接调用过的（模型从目录里知道名字，直接调也照样执行）
 * 不单独存状态：历史就是状态，刷新页面、下一轮对话、服务重启都一样。加载过的一直保留到会话结束，
 * 这样 tools 列表只在加载那一步变一次，之后每一步都和上一步相同，模型服务的前缀缓存才能命中。
 */
export function loadedNames(history: Pick<StoredMessage, "toolCalls">[], isDeferred: (name: string) => boolean): Set<string> {
  const loaded = new Set<string>();
  for (const m of history) {
    for (const c of m.toolCalls ?? []) {
      if (isDeferred(c.name)) loaded.add(c.name);
      if (c.name !== "load_tools") continue;
      try {
        const names = JSON.parse(c.arguments || "{}").names;
        for (const n of Array.isArray(names) ? names : [names]) if (isDeferred(String(n).trim())) loaded.add(String(n).trim());
      } catch {
        /* 参数坏了：这次加载没成功，模型会看到报错再调一次 */
      }
    }
  }
  return loaded;
}

/** 接在系统提示词后面的目录：按需工具只有名字和一句用途。全部不可用时不写 */
export function catalogFor(tools: Tool<any>[], disabled: Record<string, string> = {}, prefix = ""): string {
  const list = tools.filter(t => t.meta?.deferredBrief && !disabled[t.spec.name]);
  if (!list.length) return prefix;
  const header = prefix || (
    "## 按需加载的工具\n" +
    "部分工具已根据本轮任务提供完整参数，可直接调用。若所需工具尚无参数，先调用 load_tools 加载（例：load_tools({names:[\"write_document\"]})，用得上几个就一次加载几个），下一步起就能正常调用。加载过的整个会话都能用，不用再加载。\n"
  );
  return header.trimEnd() + "\n" + list.map(t => `- ${t.spec.name}：${t.meta!.deferredBrief}`).join("\n");
}
