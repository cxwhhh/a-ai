import { randomUUID } from "node:crypto";
import { getProject } from "../../application/projects/src/projects";
import { readProjectRules } from "../../application/projects/src/rules";
import { getSettings } from "../../application/settings/src/settings";
import { createConversationTrace } from "../../conversation-trace/src/recorder";
import { getProvider, makeSubagentResolver } from "../../llm/src/index";
import { currentOption } from "../../protocol/src/lib/settings";
import { unavailableTools } from "../../sandbox/src/sandbox";
import { agentSessions } from "../../session/src/agent-session";
import { resolveModelSelection } from "../../session/src/model-selection";
import { getSessionCommandApproval } from "../../storage/src/store";
import { getSubagentCommandApproval, type TaskOwner } from "../../subagent/subagent-recovery/src/ownership-claim";
import { workspaceOf } from "../../tools/src/files";
import { openSessionWorkspace } from "../../workspace/src/session-workspace";

/** 按当前设置重新装配后台运行环境。数据库里不保存模型密钥、审批对象或已失效的父轮引用。 */
export async function backgroundContext(owner: TaskOwner) {
  const { sessionId, userId } = owner;
  const disabled = await unavailableTools();
  const session = agentSessions.get(sessionId, userId);
  if (!session || agentSessions.isArchived(sessionId, userId)) return;
  const scope = openSessionWorkspace(userId, sessionId);
  if (!scope) return;
  const defaults = getSettings(userId);
  const selection = resolveModelSelection(sessionId, userId, defaults);
  const settings = { ...defaults, currentModel: selection.model, reasoningEffort: selection.effort };
  const projectRules = await readProjectRules(workspaceOf(userId), getProject(session.projectId, userId)?.rulesFile);
  return {
    ...owner, session, workspace: scope.workspace, disabled, projectRules,
    provider: getProvider(settings), contextWindow: currentOption(settings).contextWindow,
    resolveProvider: makeSubagentResolver(settings, getProvider),
    commandApproval: getSessionCommandApproval(sessionId, userId) ?? settings.commandApproval,
    resolveCommandApproval: (taskId: string) =>
      getSubagentCommandApproval(owner, taskId)
      ?? getSessionCommandApproval(sessionId, userId)
      ?? getSettings(userId).commandApproval,
    // 后台恢复拥有独立的 Trace 记录器，避免重连后黑盒执行无法审计。
    trace: {
      recorder: createConversationTrace({
        sessionId,
        runId: `background-restore:${randomUUID()}`,
        inputId: `background-restore:${randomUUID()}`,
        ...selection,
      }),
      step: 1,
    },
  };
}
