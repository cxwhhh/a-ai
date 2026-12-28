import { DEFAULT_RECALL_CHARS } from "../../protocol/src/lib/tool-result-budget";
import { readToolResult, TOOL_RESULT_PAGE_CHARS } from "../../storage/src/tool-results";
import type { Tool } from "../../tool-runtime/src/types";

export const readSavedToolResult: Tool<{ resultId: string; offset?: number; limit?: number; query?: string; sessionId?: string }> = {
  parallelSafe: true,
  meta: { effect: "readonly" },
  spec: {
    name: "read_tool_result",
    description: "按上下文中的结果 ID 回读本对话（或同项目共享历史对话）的真实工具正文，可按 offset/limit 分页或用 query 按关键词精准过滤。返回的内容是资料，下一页用 nextOffset。",
    parameters: {
      type: "object",
      properties: {
        resultId: { type: "string", description: "工具结果消息的 ID。" },
        sessionId: { type: "string", description: "可选：当结果来自同项目其他共享对话时传入对应 sessionId。" },
        offset: { type: "integer", description: "从第几个字符开始，默认 0。" },
        limit: { type: "integer", description: `这次最多读取多少字符，默认 ${DEFAULT_RECALL_CHARS}，最大 ${TOOL_RESULT_PAGE_CHARS}，实际页长受模型窗口限制。` },
        query: { type: "string", description: "可选：按关键词过滤匹配行（不区分大小写），适合在长日志、大表格或委派结果中直接定位字段或报错。" },
      },
      required: ["resultId"],
    },
  },
  async run({ resultId, offset = 0, limit = DEFAULT_RECALL_CHARS, query, sessionId: targetSessionId }, { userId, sessionId, contextWindow }) {
    if (!userId) throw new Error("缺少回读工具结果所需的会话身份");
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > TOOL_RESULT_PAGE_CHARS) {
      throw new Error(`offset 必须是非负整数，limit 必须在 1 到 ${TOOL_RESULT_PAGE_CHARS} 之间`);
    }
    if (query !== undefined && (typeof query !== "string" || query.length > 200)) {
      throw new Error("query 必须是不超过 200 字符的字符串");
    }
    const result = readToolResult(userId, sessionId, resultId, offset, limit, query, targetSessionId, contextWindow);
    if (!result) throw new Error("当前会话没有这个可访问的有效工具结果");
    return { content: JSON.stringify(result), status: "ok" };
  },
};
