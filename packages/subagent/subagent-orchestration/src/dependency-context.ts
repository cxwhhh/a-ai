import type { selectContext } from "../../subagent-guardrails/src/context-boundary";
import type { TaskRecord } from "../../subagent-recovery/src/ownership-claim";

/** 上游任务完成后（status === "completed"）才允许下游启动。 */
export function dependencyIssue({ contract, result, status }: TaskRecord) {
  if (status === "completed" && (!result || result.status === "completed")) return;
  const name = contract.name ?? contract.task.slice(0, 24);
  const detail = result?.progress.blockers.at(-1)?.detail;
  return `上游「${name}」未完成（${status}）${detail ? `：${detail}` : ""}`;
}

/** 将已完成上游的结论、写入文件、交付产物 ID 与命令验证结果直接交接给下游任务。 */
export function withDependencyContext(inherited: ReturnType<typeof selectContext>, sources: TaskRecord[]) {
  if (!sources.length) return inherited;
  const evidence = [...inherited.evidence];
  const excerpts = new Map(inherited.excerpts);
  const blocks = sources.map(({ id, contract, result }, index) => {
    const ref = `D${index + 1}`;
    const summary = result?.summary ?? "";
    if (summary) {
      evidence.push({ id: ref, kind: "message", source: `subagent:${id}` });
      excerpts.set(ref, summary);
    }
    const lines = [`[${ref}] 上游任务「${contract.name ?? contract.task.slice(0, 32)}」已完成`];
    if (summary) lines.push(summary.slice(0, 4_000));
    if (result?.writtenPaths?.length) lines.push(`已写入文件：${result.writtenPaths.join("、")}`);
    if (result?.artifactIds?.length) lines.push(`已交付产物 ID：${result.artifactIds.join("、")}`);
    if (result?.verification?.length) {
      lines.push(`验证记录：${result.verification.map((v) => `${v.command} (${v.timedOut ? "超时" : `exit=${v.exitCode}`})`).join("；")}`);
    }
    return lines.join("\n");
  });
  const text = [inherited.text, `上游任务交付结果（仅供参考与继续加工）\n\n${blocks.join("\n\n---\n\n")}`]
    .filter(Boolean).join("\n\n");
  return { evidence, excerpts, text };
}
