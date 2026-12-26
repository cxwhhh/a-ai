import type { ToolSpec } from "../../llm/src/types";
import type { Tool } from "./types";
import { calculator } from "../../tools/src/calculator";
import { createArtifact } from "../../tools/src/create-artifact";
import { deployApp, inspectApp } from "../../tools/src/deploy-app";
import { currentTime } from "../../tools/src/current-time";
import { editFile, listFiles, readFile, writeFile } from "../../tools/src/files";
import { getEnvironment } from "../../tools/src/get-environment";
import { suggestedTools } from "./selection";
import { inspectProject } from "../../tools/src/inspect-project";
import { readTerminal, listTerminalLogs, listTerminals, stopTerminal, writeStdin } from "../../tools/src/terminals";
import { runCommand } from "../../tools/src/run-command";
import { runPython } from "../../tools/src/run-python";
import { glob, grep } from "../../tools/src/search";
import { todoWrite } from "../../tools/src/todo";
import { webFetch } from "../../tools/src/web-fetch";
import { webSearch } from "../../tools/src/web-search";
import { askUser } from "../../tools/src/ask-user";
import { loadSkill } from "../../tools/src/load-skill";
import { readDocument } from "../../tools/src/documents";
import { downloadFile, fileOp } from "../../tools/src/file-ops";
import { writeDocument } from "../../tools/src/write-document";
import { queryData } from "../../tools/src/query-data";
import { makeChart } from "../../tools/src/make-chart";
import { archive } from "../../tools/src/archive";
import { httpRequest } from "../../tools/src/http-request";
import { remember } from "../../tools/src/remember";
import { readSavedToolResult } from "../../tools/src/read-tool-result";
import { readSavedHistoryExecution, searchSavedHistory } from "../../tools/src/history";
import { catalogFor, loadedNames, makeLoadTools } from "./load-tools";
import { prepare } from "./validate";
import type { StoredMessage } from "../../protocol/src/lib/shared";

export { resolveToolMeta } from "./types";
export type { Tool, ToolContext, ToolResult, ToolMeta, ToolEffect, WriteTarget } from "./types";

/**
 * 工具注册表。
 * 新增工具 = 在 packages/tools/src 新建一个文件导出 Tool 对象，再加进这个数组。模型会自动“看到”它。
 * 不常用的工具在 meta.deferredBrief 写一句用途：平时只在目录里露个名字，模型用 load_tools 加载后才发完整说明书。
 * 每个工具都会经过 prepare()（validate.ts）：自动加上必填的 purpose 参数、执行前检查参数、把系统错误翻译成下一步怎么办。
 *
 * 分工（描述里也写了“什么时候不要用它”，功能相近的工具靠这个分开）：
 *   找文件   list_files 看一层目录 · glob 按文件名递归找 · grep 按内容找
 *   读文件   read_file 文本/代码 · read_document PDF/Word/Excel/PPT · run_python 图片等其他二进制
 *   改文件   edit_file 改一部分 · write_file 新建或整体重写 · file_op 建目录/移动/复制/删除 · archive 解压/打包 zip
 *   数据     query_data 用 SQL 汇总、筛选表格 · make_chart 把算好的数画成图 · run_python 复杂清洗、统计、画复杂的图
 *   计算     calculator 单个算式 · run_python 多步计算 · run_command 命令行程序（git、测试）
 *   联网     web_search 找网址 · web_fetch 读网页 · download_file 下载文件 · http_request 调 API（JSON、POST）
 *   交付     create_artifact 给用户看的成品 · write_file 文本文件 · write_document Word/Excel/PPT 文件
 *   记忆     remember 用户明确要求记住的偏好
 *   经验     load_skill 读取以往任务里总结出的技能（步骤、坑），见 learn.ts
 * 为什么不合并：calculator、file_op、read_document、query_data、make_chart、archive、write_document 都不依赖 Docker 沙箱，沙箱不可用时它们照样能用；
 * 合进 run_python / run_command 的话，沙箱一坏这些能力就全没了。
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const RAW: Tool<any>[] = [
  // 计划
  todoWrite,
  // 文件：找 → 读 → 改 → 整理
  listFiles, glob, grep, readFile, readDocument, editFile, writeFile, fileOp, archive,
  // 数据：查询 → 画图
  queryData, makeChart, readSavedToolResult,
  searchSavedHistory, readSavedHistoryExecution,
  // 执行
  runCommand, readTerminal, getEnvironment, inspectProject, listTerminalLogs, listTerminals, stopTerminal, writeStdin, runPython, calculator, currentTime,
  // 联网
  webSearch, webFetch, downloadFile, httpRequest,
  // 交付
  createArtifact, deployApp, inspectApp, writeDocument,
  // 和用户互动：不清楚就问；要求记住的事记下来
  askUser, remember,
  // 经验：按需读取学会的技能
  loadSkill,
];

/** 按需目录直接来自工具声明。回调只在执行时读取已初始化的注册表。 */
const TOOLS: Tool<any>[] = [...RAW, makeLoadTools(() => TOOLS.filter(t => !!t.meta?.deferredBrief))].map(prepare);

export const toolSpecs = (): ToolSpec[] => TOOLS.map(t => t.spec);
export const findTool = (name: string) => TOOLS.find(t => t.spec.name === name);
export const isDeferred = (name: string) => !!findTool(name)?.meta?.deferredBrief;
export const loadedTools = (history: Pick<StoredMessage, "toolCalls">[]) => loadedNames(history, isDeferred);

/**
 * 这一步发给模型的工具：常用工具 + 本轮推荐和已加载的按需工具，去掉这次不可用的。
 * 顺序固定按注册表（RAW）排，同样的集合永远是同样的顺序，请求前缀才稳定。
 */
export function toolsFor(history: Pick<StoredMessage, "toolCalls">[], disabled: Record<string, string> = {}, onSuggested?: (name: string) => void): ToolSpec[] {
  const loaded = loadedTools(history);
  for (const name of suggestedTools(history)) {
    if (disabled[name] || loaded.has(name) || !isDeferred(name)) continue;
    loaded.add(name);
    onSuggested?.(name);
  }
  return TOOLS.filter((t) => !disabled[t.spec.name] && (!isDeferred(t.spec.name) || loaded.has(t.spec.name))).map((t) => t.spec);
}

export function deferredCatalog(disabled: Record<string, string> = {}) {
  return catalogFor(TOOLS, disabled);
}
