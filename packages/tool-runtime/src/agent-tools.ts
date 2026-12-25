import { Service, type Context } from "@A-ai/cordis";
import type { StoredMessage } from "../../protocol/src/lib/shared";
import type { Tool, ToolRegistry } from "./types";
import { prepare } from "./validate";
import { catalogFor, loadedNames, makeLoadTools } from "./load-tools";

/** spec 是可序列化的说明书。元数据中的写目标函数按引用保留，可变的数组单独复制。 */
function copyTool<A>(tool: Tool<A>): Tool<A> {
  return { ...tool, spec: structuredClone(tool.spec), meta: tool.meta && {
    ...tool.meta, compatUnknownKeys: tool.meta.compatUnknownKeys?.slice(),
  } };
}

/** 内置目录供各 Agent 读取，只有本实例的插件可以修改自己的扩展工具。 */
export class AgentTools extends Service implements ToolRegistry {
  private readonly local = new Map<string, Tool<any>>();

  constructor(ctx: Context, private readonly base: ToolRegistry) {
    super(ctx, "tools");
  }

  register<Args>(tool: Tool<Args>): () => void | Promise<void> {
    const { name } = tool.spec;
    // 子任务工具由 Agent Loop 单独分发，保留其名称。
    if (["research", "delegate_tasks", "recover_subagent_tasks", "manage_agents", "agent_signal"].includes(name) || this.base.findTool(name) || this.local.has(name)) {
      throw new Error(`工具名称已注册：${name}`);
    }
    const entry = prepare(copyTool(tool));
    // Cordis 将 this.ctx 绑定到调用插件。卸载插件时，只移除它登记的这一个工具。
    return this.ctx.effect(() => {
      this.local.set(name, entry);
      return () => {
        if (this.local.get(name) === entry) this.local.delete(name);
      };
    }, `tools.register(${name})`);
  }

  findTool(name: string): Tool<any> | undefined {
    const tool = this.local.get(name) ?? this.base.findTool(name);
    if (name === "load_tools" && tool && this.local.size) {
      // 在执行时重新取目录，插件被卸载后，旧加载器也不能返回已撤销的工具。
      return prepare(makeLoadTools(() => this.toolSpecs().flatMap(({ name }) => {
        const item = this.local.get(name) ?? this.base.findTool(name);
        return item?.meta?.deferredBrief ? [item] : [];
      })));
    }
    // 每次交出去的是说明书的副本，修改它不会污染目录或其他 Agent。
    return tool && copyTool(tool);
  }

  toolsFor(history: Pick<StoredMessage, "toolCalls">[], disabled: Record<string, string> = {}, onSuggested?: (name: string) => void) {
    const tools = this.base.toolsFor(history, disabled, onSuggested);
    const loaded = loadedNames(history, name => !!this.local.get(name)?.meta?.deferredBrief);
    const extensions = [...this.local.values()].filter(({ spec, meta }) => !disabled[spec.name]
      && (!meta?.deferredBrief || loaded.has(spec.name)));
    return [...tools, ...extensions.map(({ spec }) => spec)].map((spec) => structuredClone(spec));
  }

  toolSpecs() {
    const extensions = [...this.local.values()].map(({ spec }) => spec);
    return [...this.base.toolSpecs(), ...extensions].map((spec) => structuredClone(spec));
  }

  deferredCatalog(disabled?: Record<string, string>) {
    return catalogFor([...this.local.values()], disabled, this.base.deferredCatalog(disabled));
  }
}
