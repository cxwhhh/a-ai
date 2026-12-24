import type { ToolContext } from "../../tool-runtime/src/types";
import { currentRunScope } from "../../storage-manager/src/index";
import { sandboxInfo } from "../../sandbox/src/sandbox";
import { executionKey } from "./directory";
import { classify } from "./policy";

type Observation = {
  status: "available" | "broken" | "restricted" | "dependency_missing";
  errorKind?: string;
  at: number;
};

// 版本探测结果仅作短期诊断。不同用户、会话、工作区、目录和 Docker 轮次不共享结果。
const observed = new Map<string, Observation>();
type Location = { ranIn: string; temporary: boolean };
const key = (ctx: ToolContext, location: Location, name: string) =>
  JSON.stringify([executionKey(ctx), currentRunScope()?.id, sandboxInfo().network, location.temporary, location.ranIn, name]);

/** 只采纳经过正常命令审批的单条版本查询，不把普通构建失败归因为工具损坏。 */
export function recordVersion(ctx: ToolContext, location: Location, cmd: string, errorKind?: string) {
  const match = /^([a-zA-Z0-9][a-zA-Z0-9_.+-]{0,63}) --version$/.exec(cmd);
  if (!match) return;
  const id = key(ctx, location, match[1]);
  observed.delete(id);
  if (observed.size >= 512) observed.delete(observed.keys().next().value!);
  const status = !errorKind ? "available" : errorKind === "dependency_missing" ? "dependency_missing"
    : ["network_disabled", "permission_denied", "sandbox_error"].includes(errorKind) ? "restricted" : "broken";
  observed.set(id, { status, errorKind, at: Date.now() });
}

/** PATH 中的入口可能仅是 Corepack 等启动器。发现入口不能承诺依赖已就绪。 */
export function capability(ctx: ToolContext, location: Location, name: string, readonlyPath: boolean, commandPath: boolean) {
  const found = classify(name + " --version").readonly ? readonlyPath : commandPath;
  const last = observed.get(key(ctx, location, name));
  const recent = found && last && Date.now() - last.at < 60_000 ? last : undefined;
  return { readonlyPath, commandPath, status: recent?.status ?? (found ? "unknown" : "missing"), errorKind: recent?.errorKind };
}
