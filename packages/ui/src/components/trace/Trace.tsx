"use client";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { STATUS_LABEL, toolStatus, type Artifact, type StoredMessage } from "../../../../protocol/src/lib/shared";
import { displayReasoning } from "../../../../protocol/src/lib/reasoning";
import type { ToolCall } from "../../../../llm/src/types";
import { Markdown } from "../chat/Markdown";
import { CodeBlock, diffStat } from "../chat/Code";
import { join } from "../outputs/FileDrawer";
import { IChevron } from "../shared/Icons";
import { RingSpinner } from "../chat/RingSpinner";
import { api, type TerminalPage } from "../../lib/client";
import { TraceIcon } from "./TraceIcon";
import "./Trace.css";
import { useApprovals, useLiveOutput, type OutputChunk } from "../../lib/live";
import {
  cmdStatus,
  codeLang,
  currentPhaseEn,
  extractPlanTodos,
  failedCmd,
  fieldLang,
  firstLine,
  fmtBytes,
  fmtCompactTokens,
  fmtWorkedDuration,
  isPlan,
  lastNonEmptyLine,
  latestThoughtPreview,
  parse,
  parsePartial,
  planMd,
  rowState,
  sec,
  stepsProgress,
  str,
  stripEvidencePrefix,
  summarizeEn,
  thoughtLine,
  traceTokenStats,
  waitingModel,
  type RowState,
  type TraceRecord as R,
  type TraceTokenStats,
} from "./trace-helpers";

/** 格式化过程块/整轮总控栏的悬浮 token 明细文案。 */
function formatTokenTip(stats: TraceTokenStats): string | undefined {
  if (stats.total <= 0) return undefined;
  const detail = stats.input || stats.output
    ? ` (in ${stats.input.toLocaleString()} / out ${stats.output.toLocaleString()}${stats.reasoning ? ` / think ${stats.reasoning.toLocaleString()}` : ""})`
    : "";
  return `${stats.estimated ? "估算 " : ""}Total ${stats.total.toLocaleString()} tokens${detail}`;
}

export { rowState, type RowState };

/* =====================================================================
   一轮 agent 执行的过程（仿 Claude）：一个细边框盒子，里面一行一个动作。

     用户想看完整的工具链路，我按顺序调用每个工具…        ← 思考：灰色句子，可展开看全文
     已获取时间  2026年10月22日 00:43:03                   ›
     已计算      10000*1.05^10 = 16288.95                  ›
   图标 正在运行 Python  import math … ◌                   ← 类型图标常驻，加载动画位于内容后
     已写入      demo/result.txt  78 B                     ›   ← 文件名可点，右侧打开

   - 展开/收起由用户控制，上方一行显示当前动作或完成摘要 + 计时
   - 全部完成：停止加载动画，保留操作类型图标
   - 每一行默认收起，点击看参数和结果
   ===================================================================== */

/** 每个工具的动词（完成 / 进行中）和“目标”怎么显示。新增工具在这里加一项 */
type Ctx = { a: R; r: R | null; openFile(p: string): void };
const TOOLS: Record<string, { done: string; run: string; label: string; enDone: string; enRun: string; enLabel: string; opensFile?: boolean; target(c: Ctx): ReactNode }> = {
  current_time: { done: "已获取时间", run: "正在获取时间", label: "获取时间", enDone: "Got time", enRun: "Getting time", enLabel: "Time", target: ({ a, r }) => (r ? str(r.text) : str(a.timezone) || "本地时区") },
  calculator: {
    done: "已计算", run: "正在计算", label: "计算", enDone: "Calculated", enRun: "Calculating", enLabel: "Calculate",
    target: ({ a, r }) => <code>{str(a.expression)}{r ? ` = ${str(r.result)}` : ""}</code>,
  },
  web_fetch: {
    done: "已读取网页", run: "正在读取网页", label: "读取网页", enDone: "Fetched", enRun: "Fetching", enLabel: "Fetch web",
    target: ({ a, r }) => (
      <a className="tr-link" href={str(a.url)} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>
        {str(r?.title) || str(a.url)}
      </a>
    ),
  },
  list_files: {
    done: "已查看目录", run: "正在查看目录", label: "查看目录", enDone: "Listed", enRun: "Listing", enLabel: "List files",
    target: ({ a, r, openFile }) => (
      <>
        <FileLink path={str(a.path) || "."} openFile={openFile} />
        {Array.isArray(r?.items) && <span className="tr-dim"> · {r.items.length} items</span>}
      </>
    ),
  },
  read_file: {
    done: "已读取", run: "正在读取", label: "读取文件", enDone: "Read", enRun: "Reading", enLabel: "Read file", opensFile: true,
    target: ({ a, r }) => (
      <>
        <span className="tr-file-name">{str(r?.path) || str(a.path)}</span>
        {r && r.totalLines !== undefined && (
          <span className="tr-dim"> · {r.startLine > 1 || r.nextOffset ? `L${str(r.startLine)}–${str(r.endLine)} / ${str(r.totalLines)}` : `${str(r.totalLines)} lines`}</span>
        )}
      </>
    ),
  },
  edit_file: {
    done: "已修改", run: "正在修改", label: "修改文件", enDone: "Edited", enRun: "Editing", enLabel: "Edit file", opensFile: true,
    target: ({ a, r }) => (
      <>
        <span className="tr-file-name">{str(r?.path) || str(a.path)}</span>
        <EditStat a={a} />
      </>
    ),
  },
  glob: {
    done: "已查找文件", run: "正在查找文件", label: "查找文件", enDone: "Found", enRun: "Finding", enLabel: "Find files",
    target: ({ a, r }) => (
      <>
        <code>{str(a.pattern)}</code>
        {r && <span className="tr-dim"> · {str(r.total)} files</span>}
      </>
    ),
  },
  grep: {
    done: "已搜索", run: "正在搜索", label: "搜索内容", enDone: "Searched", enRun: "Searching", enLabel: "Search",
    target: ({ a, r }) => (
      <>
        <code>{str(a.pattern)}</code>
        {a.glob && <span className="tr-dim"> in {str(a.glob)}</span>}
        {r && <span className="tr-dim"> · {str(r.totalMatches)} matches</span>}
      </>
    ),
  },
  ask_user: {
    done: "已向你提问", run: "正在提问", label: "提问", enDone: "Asked", enRun: "Asking", enLabel: "Ask user",
    target: ({ a }) => str(a.question),
  },
  todo_write: {
    done: "已更新计划", run: "正在更新计划", label: "更新计划", enDone: "Updated steps", enRun: "Updating steps", enLabel: "Update steps",
    target: ({ a, r }) => {
      const list = (Array.isArray(a.todos) ? a.todos : []) as { content?: string; status?: string }[];
      const now = list.find((t) => t.status === "in_progress") ?? list.find((t) => t.status !== "completed");
      return (
        <>
          {now ? str(now.content) : list.length ? "All done" : ""}
          {r && <span className="tr-dim"> · {str(r.progress)}</span>}
        </>
      );
    },
  },
  research: {
    done: "已调研", run: "子 agent 正在调研", label: "调研", enDone: "Researched", enRun: "Researching", enLabel: "Research",
    target: ({ a }) => clip(str(a.task).replace(/\s+/g, " "), 80),
  },
  delegate_tasks: {
    done: "已汇报分工结果", run: "子 Agent 分工执行中", label: "任务分工", enDone: "Delegated", enRun: "Delegating tasks", enLabel: "Delegate",
    target: ({ a }) => clip(str(a.objective).replace(/\s+/g, " "), 80),
  },
  recover_subagent_tasks: {
    done: "已读取子任务恢复结果", run: "正在检查子任务恢复状态", label: "恢复子任务", enDone: "Recovered", enRun: "Recovering tasks", enLabel: "Recover tasks",
    target: ({ a }) => Array.isArray(a.taskIds) && a.taskIds.length ? `${a.taskIds.length} tasks` : "Saved tasks",
  },
  web_search: {
    done: "已搜索网页", run: "正在搜索网页", label: "搜索网页", enDone: "Searched web", enRun: "Searching web", enLabel: "Web search",
    target: ({ a, r }) => (
      <>
        {str(a.query)}
        {Array.isArray(r?.results) && <span className="tr-dim"> · {r.results.length} results</span>}
      </>
    ),
  },
  write_file: {
    done: "已写入", run: "正在写入", label: "写入文件", enDone: "Wrote", enRun: "Writing", enLabel: "Write file", opensFile: true,
    target: ({ a, r }) => <span className="tr-file-name">{str(r?.path) || str(a.path)}</span>,
  },
  read_document: {
    done: "已读取文档", run: "正在读取文档", label: "读取文档", enDone: "Read doc", enRun: "Reading doc", enLabel: "Read doc",
    target: ({ a, r, openFile }) => (
      <>
        <FileLink path={str(a.path)} openFile={openFile} />
        {a.pages && <span className="tr-dim"> p.{str(a.pages)}</span>}
        {r && (
          <span className="tr-dim">
            {" · "}
            {r.totalPages !== undefined ? `${str(r.totalPages)}p` : Array.isArray(r.sheets) ? `${r.sheets.length} sheets` : r.slides !== undefined ? `${str(r.slides)} slides` : ""}
            {r.totalChars !== undefined ? ` · ${str(r.totalChars)} chars` : ""}
          </span>
        )}
      </>
    ),
  },
  file_op: {
    done: "已整理文件", run: "正在整理文件", label: "整理文件", enDone: "Updated", enRun: "Managing file", enLabel: "File op",
    target: ({ a, r, openFile }) => (
      <>
        {{ mkdir: "mkdir ", move: "move ", copy: "copy ", delete: "delete " }[str(a.action)] ?? ""}
        <FileLink path={str(a.path)} openFile={openFile} />
        {a.to ? (
          <>
            {" → "}
            <FileLink path={str(a.to)} openFile={openFile} />
          </>
        ) : null}
        {r?.denied ? <span className="tr-dim"> · denied</span> : null}
      </>
    ),
  },
  write_document: {
    done: "已生成文件", run: "正在生成文件", label: "生成文件", enDone: "Wrote doc", enRun: "Writing doc", enLabel: "Write doc", opensFile: true,
    target: ({ a, r }) => <span className="tr-file-name">{str(r?.path) || str(a.path)}</span>,
  },
  query_data: {
    done: "已查询数据", run: "正在查询数据", label: "查询数据", enDone: "Queried", enRun: "Querying data", enLabel: "Query data",
    target: ({ a, r }) => (
      <>
        <code>{firstLine(str(a.sql))}</code>
        {r && <span className="tr-dim"> · {str(r.rowCount)} rows</span>}
      </>
    ),
  },
  make_chart: {
    done: "已画图", run: "正在画图", label: "画图", enDone: "Created chart", enRun: "Building chart", enLabel: "Chart",
    target: ({ a, r, openFile }) => (r ? <FileLink path={str(r.path)} openFile={openFile} /> : <code>{str(a.title) || str(a.type)}</code>),
  },
  archive: {
    done: "已处理压缩包", run: "正在处理压缩包", label: "压缩包", enDone: "Archived", enRun: "Archiving", enLabel: "Archive",
    target: ({ a, r }) => (
      <>
        <code>{str(a.path)}</code>
        {r && r.extracted !== undefined && <span className="tr-dim"> · {str(r.extracted)} extracted</span>}
        {r && r.files !== undefined && r.extracted === undefined && !Array.isArray(r.files) && <span className="tr-dim"> · {str(r.files)} files</span>}
      </>
    ),
  },
  http_request: {
    done: "已调用接口", run: "正在调用接口", label: "调用接口", enDone: "Requested", enRun: "Requesting", enLabel: "HTTP",
    target: ({ a, r }) => (
      <>
        <code>{str(a.method) || "GET"} {str(a.url)}</code>
        {r && r.status !== undefined && <span className={Number(r.status) >= 400 ? "tr-err" : "tr-dim"}> · {str(r.status)}</span>}
      </>
    ),
  },
  load_tools: {
    done: "已加载工具", run: "正在加载工具", label: "加载工具", enDone: "Loaded tools", enRun: "Loading tools", enLabel: "Load tools",
    target: ({ a }) => <code>{(Array.isArray(a.names) ? a.names : [a.names]).map(str).join(", ")}</code>,
  },
  load_skill: {
    done: "已加载技能", run: "正在加载技能", label: "加载技能", enDone: "Loaded skill", enRun: "Loading skill", enLabel: "Load skill",
    target: ({ a }) => <code>{str(a.name)}</code>,
  },
  read_evidence: {
    done: "已回读证据", run: "正在回读证据", label: "回读证据", enDone: "Read evidence", enRun: "Reading evidence", enLabel: "Read evidence",
    target: ({ a }) => <code>{str(a.id)}</code>,
  },
  deploy_app: {
    done: "已部署应用", run: "正在部署应用", label: "部署应用", enDone: "Deployed", enRun: "Deploying", enLabel: "Deploy app",
    target: ({ a, r }) => <code>{str(r?.title) || str(a.title) || str(a.id)}</code>,
  },
  remember: {
    done: "已记住", run: "正在记住", label: "记住", enDone: "Saved memory", enRun: "Saving memory", enLabel: "Memory",
    target: ({ a }) => <span>{str(a.text)}</span>,
  },
  download_file: {
    done: "已下载", run: "正在下载", label: "下载文件", enDone: "Downloaded", enRun: "Downloading", enLabel: "Download",
    target: ({ a, r, openFile }) =>
      r ? (
        <>
          <FileLink path={str(r.path)} openFile={openFile} />
          <span className="tr-dim"> · {fmtBytes(Number(r.bytes))}</span>
        </>
      ) : (
        <code>{str(a.url)}</code>
      ),
  },
  run_python: {
    done: "已运行 Python", run: "正在运行 Python", label: "运行 Python", enDone: "Ran Python", enRun: "Running Python", enLabel: "Run Python",
    target: ({ a, r }) => (
      <>
        <code>{firstLine(str(a.code))}</code>
        {r && r.exitCode !== 0 && <span className="tr-err"> · {r.timedOut ? "Timed out" : `Exit ${str(r.exitCode)}`}</span>}
      </>
    ),
  },
  get_environment: { done: "已检查执行环境", run: "检查执行环境", label: "检查执行环境", enDone: "Checked env", enRun: "Checking environment", enLabel: "Environment", target: ({ r }) => str(r?.os) },
  inspect_project: { done: "已检查项目清单", run: "检查项目清单", label: "项目清单", enDone: "Inspected project", enRun: "Inspecting project", enLabel: "Inspect project", target: () => "" },
  list_terminal_logs: { done: "已查询历史日志", run: "查询历史日志", label: "历史日志", enDone: "Listed logs", enRun: "Listing logs", enLabel: "Terminal logs", target: () => "" },
  list_terminals: { done: "已查看后台终端", run: "查看后台终端", label: "查看终端", enDone: "Listed terminals", enRun: "Listing terminals", enLabel: "Terminals", target: () => "" },
  read_terminal: { done: "已读取终端", run: "读取终端", label: "读取终端", enDone: "Read terminal", enRun: "Reading terminal", enLabel: "Read terminal", target: ({ a }) => str(a.terminal_id ?? a.log_id).slice(0, 8) },
  write_stdin: { done: "已发送输入", run: "发送终端输入", label: "终端输入", enDone: "Sent stdin", enRun: "Writing stdin", enLabel: "Stdin", target: ({ a }) => str(a.terminal_id).slice(0, 8) },
  stop_terminal: { done: "已停止终端", run: "停止终端", label: "停止终端", enDone: "Stopped terminal", enRun: "Stopping terminal", enLabel: "Stop terminal", target: ({ a }) => str(a.terminal_id).slice(0, 8) },
  run_command: {
    done: "已运行", run: "正在运行", label: "运行命令", enDone: "Ran", enRun: "Running", enLabel: "Run command",
    target: ({ a, r }) => (
      <>
        <code title={str(a.purpose ?? a.description) || undefined}>$ {firstLine(str(a.command))}</code>
        {r && failedCmd(r) && <span className="tr-err"> · {cmdStatus(r)}</span>}
      </>
    ),
  },
  create_artifact: {
    done: "已生成", run: "正在生成", label: "生成产出", enDone: "Created", enRun: "Creating artifact", enLabel: "Create artifact",
    target: ({ a }) => str(a.title),
  },
};

export function Trace(props: {
  sessionId?: string;
  steps: StoredMessage[]; // 本段（或整轮）的 assistant + tool 消息，按时间顺序
  /** 传入整轮 steps 供 step 进度模块读取全局最新清单；未传时回退 steps。 */
  planStepsSource?: StoredMessage[];
  /** 分段渲染时仅第 1 个过程块展示 step 模块，避免整轮重复出现。 */
  showSteps?: boolean;
  /** 分段渲染时外层已流式展示阶段正文，隐藏盒内重复的 .tr-say。 */
  hideSay?: boolean;
  live: boolean;
  startedAt?: number; // 用户发送本轮消息的时间戳：首片到达前 steps 仍为空，用作运行计时兜底
  running: Record<string, number>; // 正在执行的工具 callId → 开始时间
  artifacts: Artifact[];
  /** 项目主对话已上浮到外层的分工说明消息 ID，避免折叠框内重复展示。 */
  hiddenSayIds?: ReadonlySet<string>;
  onOpenArtifact(id: string): void;
  onOpenFile(path: string): void;
}) {
  const { steps, live, running, showSteps = true, hideSay = false } = props;

  // 默认收起（运行中也是）：只显示一行标题，用户手动点开才展示详细思考过程与每一步
  const [open, setOpen] = useState(false);
  // 任务规划卡片位于思考展开按钮下方、详细思考过程上方，默认展开以便随时跟进步骤进度
  const [planOpen, setPlanOpen] = useState(true);
  const now = useNow(live);
  // 首片 SSE 到达前 steps 仍为空，记录本地进入 live 的时间戳，确保 Working... 计时从 0.1s 起正常递增
  const liveStartRef = useRef<number | null>(null);
  if (live && liveStartRef.current === null) liveStartRef.current = Date.now();
  else if (!live && liveStartRef.current !== null) liveStartRef.current = null;
  const [rows, setRows] = useState<Record<string, boolean>>({});
  const rowProps = (key: string) => ({ open: !!rows[key], onToggle: () => setRows((m) => ({ ...m, [key]: !m[key] })) });

  const results = useMemo(() => {
    const m = new Map<string, StoredMessage>();
    for (const s of steps) if (s.role === "tool" && s.toolCallId) m.set(s.toolCallId, s);
    return m;
  }, [steps]);

  const assistants = steps.filter((s) => s.role === "assistant");
  const calls = assistants.flatMap((a) => a.toolCalls ?? []);

  // 提取本轮最新一次 todo_write 的步骤清单并计算圆环进度/动态旋转/完成态（有 todo_write 才显示）
  const planSource = props.planStepsSource ?? steps;
  const planSourceResults = useMemo(() => {
    if (planSource === steps) return results;
    const m = new Map<string, StoredMessage>();
    for (const s of planSource) if (s.role === "tool" && s.toolCallId) m.set(s.toolCallId, s);
    return m;
  }, [planSource, steps, results]);
  const planSourceAssistants = useMemo(
    () => (planSource === steps ? assistants : planSource.filter((s) => s.role === "assistant")),
    [planSource, steps, assistants],
  );
  const planTodos = useMemo(
    () => (showSteps ? extractPlanTodos(planSourceAssistants, planSourceResults) : []),
    [showSteps, planSourceAssistants, planSourceResults],
  );
  const planDone = planTodos.filter((t) => t.status === "completed").length;
  const planLive = live || (planSource === steps ? live : Boolean(props.planStepsSource && planSourceAssistants.some((a) => a.durationMs === undefined)));
  const stepsProg = stepsProgress(planDone, planTodos.length, planLive);

  const started = steps[0]?.createdAt || props.startedAt || liveStartRef.current || undefined;
  const lastStep = steps[steps.length - 1];
  const ended = lastStep ? (lastStep.createdAt || started || now) + (lastStep.durationMs ?? 0) : started;
  const elapsed = started ? Math.max(0, ((live ? now : ended ?? now) - started) / 1000) : 0;
  const failed = calls.filter((c) => {
    const r = results.get(c.id);
    return r && rowState(toolStatus(r)) === "err";
  }).length;

  const approvals = useApprovals();
  const waitingCall = calls.find((c) => approvals[c.id] && !results.has(c.id));

  // 运行态顶部标题实时展示当前执行的工具或当前思考要点（英文），后接 token 与耗时。
  const liveHeadline = waitingCall
    ? `Waiting for approval: $ ${firstLine(approvals[waitingCall.id].command)}`
    : currentPhaseEn(assistants, calls, results, running, (name) => TOOLS[name]?.enRun);
  const fixes = steps.filter((x) => x.feedback?.kind === "retry").length;
  const headline = live
    ? liveHeadline
    : summarizeEn(assistants, calls, failed, (name) => TOOLS[name]?.enLabel, fixes);
  const summaryIcon = calls.at(-1)?.name || "thinking";
  const tokenStats = useMemo(() => traceTokenStats(assistants), [assistants]);
  const tokenLabel = fmtCompactTokens(tokenStats.total);
  const tokenTip = formatTokenTip(tokenStats);

  // Claude 客户端式实时思考预览：运行中且未展开完整框时柔和透出当前思考摘要，结束后自动收拢成单行。
  const activeAssistant = assistants[assistants.length - 1];
  const activeThinking = Boolean(
    live && !open && activeAssistant && activeAssistant.durationMs === undefined
    && !activeAssistant.content && !activeAssistant.toolCalls?.length && !activeAssistant.drafts?.length,
  );
  const activeRawPending = Boolean(
    activeThinking && activeAssistant?.reasoningFormat === "raw"
    && !activeAssistant.reasoningSummary?.trim() && activeAssistant.reasoningSummarySource !== "passthrough",
  );
  const activeThoughtPreview = activeThinking && !activeRawPending ? latestThoughtPreview(displayReasoning(activeAssistant), 3) : "";

  return (
    <div className={`trace ${open ? "open" : ""} ${live ? "live" : ""}`}>
      <div className="trace-head-row">
        <button className="trace-sum" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
          {!live && <TraceIcon name={summaryIcon} />}
          <span className={`trace-sum-text ${live ? "shimmer" : ""}`}>{headline}</span>
          {live && <RingSpinner label="运行中" />}
          {tokenLabel && <span className="trace-sum-tokens" title={tokenTip}>{tokenLabel}</span>}
          <span className="trace-sum-time">{elapsed.toFixed(1)}s</span>
          <IChevron className="trace-chev" width={11} height={11} />
        </button>
        {showSteps && planTodos.length > 0 && (
          <StepsPill stepsProg={stepsProg} open={planOpen} onToggle={() => setPlanOpen((v) => !v)} />
        )}
      </div>

      {/* 任务规划卡片：严格位于思考展开按钮下方、详细思考过程上方 */}
      {showSteps && planTodos.length > 0 && (
        <PlanCard items={planTodos} live={planLive} open={planOpen} />
      )}

      {/* 运行中且未手动展开完整框时柔和展示实时思考摘要预览，结束后自动收拢 */}
      {(activeThoughtPreview || activeRawPending) && (
        <div className="trace-live-think" aria-live="polite">
          {activeRawPending ? "Refining thoughts…" : activeThoughtPreview}
        </div>
      )}

      <div className="ti-panel outer">
        <div className="ti-inner">
          {open && (
          <div className="trace-box">

            {steps.filter((x) => x.role === "assistant" || x.feedback).map((a) => {
              if (a.feedback)
                return (
                  <Row
                    key={a.id}
                    iconName={a.feedback.kind}
                    state="done"
                    verb={a.feedback.kind === "note" ? "你补充" : a.feedback.kind === "compact" ? "已压缩上下文" : "自动检查"}
                    target={<span className={a.feedback.kind === "retry" ? "tr-err" : a.feedback.kind === "note" ? "" : "tr-thought"}>{a.feedback.summary}</span>}
                    meta={a.feedback.kind === "compact" && a.durationMs !== undefined ? sec(a.durationMs) : undefined}
                  >
                    {/* 压缩：展开看摘要全文（之后发给模型的就是这段摘要 + 最近两轮原文） */}
                    {a.feedback.kind === "compact" ? (
                      <div className="tr-think">
                        <Markdown text={a.content} />
                      </div>
                    ) : (
                      a.feedback.kind !== "note" && <div className="tr-think">{a.content}</div>
                    )}
                  </Row>
                );
              const i = assistants.indexOf(a);
              const aLive = live && i === assistants.length - 1 && a.durationMs === undefined;
              const thinking = aLive && !a.content && !a.toolCalls && !a.drafts?.length; // 已经开始写工具参数，就不再算“正在思考”
              // 仅在仍在思考且尚未产生摘要/非免压透传的 raw 流中显示轻量占位；短思考或关闭压缩完成后正常显示原文。
              const rawPending = thinking && a.reasoningFormat === "raw" && !a.reasoningSummary?.trim() && a.reasoningSummarySource !== "passthrough";
              const reasoning = rawPending ? "" : displayReasoning(a);
              const hasReasoning = !!reasoning.trim();
              return (
                <Fragment key={a.id}>
                  {(hasReasoning || thinking) && (
                    <Row
                      state={thinking ? "run" : "done"}
                      verb={thinking ? "Thinking" : "Thought"}
                      target={<span className="tr-thought">{rawPending ? "Refining thoughts…" : (thoughtLine(reasoning, thinking) || "…")}</span>}
                      meta={a.reasoningMs !== undefined ? sec(a.reasoningMs) : undefined}
                    >
                      {/* 预览可能随窗口宽度截断，展开后始终显示已收到的摘要或原话全文，包括首行。 */}
                      {hasReasoning && (
                        <div className="tr-think">
                          <Markdown text={reasoning} />
                        </div>
                      )}
                    </Row>
                  )}

                  {/* 中间步骤说的话（包括被自动检查打回的“完成了”）放进过程里；最后一步的文字是最终回答，在外面显示 */}
                  {isPlan(a.content) ? (
                    <div className="tr tr-say tr-plan">
                      <TraceIcon name="plan" />
                      <Markdown text={planMd(a.content)} />
                    </div>
                  ) : !hideSay && !props.hiddenSayIds?.has(a.id) && (a.toolCalls?.length || a.drafts?.length || i < assistants.length - 1) && a.content.trim() ? (
                    <div className="tr tr-say">
                      <TraceIcon />
                      <Markdown text={a.content} />
                    </div>
                  ) : null}

                  {a.toolCalls?.map((c, j) =>
                    c.name === "run_command" ? (
                      <CommandRow
                        sessionId={props.sessionId}
                        key={c.id}
                        {...rowProps(`${a.id}:${j}`)}
                        call={c}
                        result={results.get(c.id)}
                        startedAt={running[c.id]}
                        live={live}
                        now={now}
                      />
                    ) : (
                    <ToolRow
                      key={c.id}
                      {...rowProps(`${a.id}:${j}`)}
                      call={c}
                      result={results.get(c.id)}
                      startedAt={running[c.id]}
                      live={live}
                      now={now}
                      artifacts={props.artifacts}
                      onOpenArtifact={props.onOpenArtifact}
                      onOpenFile={props.onOpenFile}
                    />
                    ),
                  )}

                  {/* 模型正在生成的工具调用：参数一边生成一边显示（写代码 / 写文件时能看到内容在增长） */}
                  {!a.toolCalls && a.drafts?.map((d, j) => <DraftRow key={j} {...rowProps(`${a.id}:${j}`)} draft={d} onOpenFile={props.onOpenFile} />)}
                </Fragment>
              );
            })}

            {/* 等待模型的空档（刚发出请求，或上一步工具刚执行完）也显示一行简洁英文等待 */}
            {live && waitingModel(assistants, calls, results, running) && <Row state="run" verb="Thinking" target={<span className="tr-thought">Waiting for response…</span>} />}
          </div>
          )}
        </div>
      </div>
    </div>
  );
}

/* ---------------- 一次工具调用 ---------------- */

function ToolRow(props: {
  open: boolean;
  onToggle(): void;
  call: ToolCall;
  result?: StoredMessage;
  startedAt?: number;
  live: boolean;
  now: number;
  artifacts: Artifact[];
  onOpenArtifact(id: string): void;
  onOpenFile(path: string): void;
}) {
  const { call, result, startedAt, live, now } = props;
  const t = TOOLS[call.name];
  const a = parse(call.arguments);
  const r = result && !result.isError ? parse(result.content) : null;
  const status = result ? toolStatus(result) : null;
  const state: RowState = status ? rowState(status) : startedAt || live ? "run" : "err";
  const artifact = result?.artifactId ? props.artifacts.find((x) => x.id === result.artifactId) : undefined;
  const path = t?.opensFile ? str(r?.path) || str(a.path) : "";
  // 只在工具确认成功后打开实际文件。生成中仍只有路径，失败时可展开看报错。
  const openPreview = state !== "done" ? undefined : path
    ? () => props.onOpenFile(path)
    : call.name === "create_artifact" && artifact ? () => props.onOpenArtifact(artifact.id) : undefined;

  const verb =
    state === "run" ? t?.enRun ?? `Calling ${call.name}` : status === "running" ? "Running" : status && status !== "ok" ? `${t?.enLabel ?? call.name} (${status})` : state === "err" ? `${t?.enLabel ?? call.name} failed` : t?.enDone ?? `Called ${call.name}`;
  // 模型写了“这一步的目的”（purpose）就用它当标题，比代码第一行好懂；具体内容在展开后
  const purpose = str(a.purpose);
  const target =
    status && status !== "ok" && status !== "running" && result ? (
      // 工具抛错：显示错误第一行；正常返回但失败（run_python 退出码 1）：显示退出码
      <span className={state === "err" ? "tr-err" : "tr-dim"}>{purpose ? `${purpose} · ` : ""}{result.isError ? firstLine(result.content.replace(/^(工具执行失败|未执行（[^）]+）)：/, "")) : r ? cmdStatus(r) : ""}</span>
    ) : purpose && !t?.opensFile && call.name !== "create_artifact" ? (
      <span className="tr-purpose">{purpose}</span>
    ) : t ? (
      t.target({ a, r, openFile: props.onOpenFile })
    ) : (
      <code>{firstLine(JSON.stringify(a))}</code>
    );
  // 文件类操作完成态对齐图二，省略右侧 3ms/4ms 噪声耗时；运行中或慢操作保留耗时。
  const meta = t?.opensFile && state === "done"
    ? undefined
    : state === "run" ? (startedAt ? `${((now - startedAt) / 1000).toFixed(1)}s` : undefined) : result?.durationMs !== undefined ? sec(result.durationMs) : undefined;

  // 先算出展开内容：没有内容（null）时这一行不能点开
  const body = toolBody({ call, a, r, result, onOpenFile: props.onOpenFile });
  return (
    <Row iconName={call.name} state={state} verb={verb} target={target} meta={meta} open={props.open} onToggle={props.onToggle} onOpenPreview={openPreview}>
      {body}
    </Row>
  );
}

/**
 * 展开后的内容（仿 Claude）：只放“用户想看的那一块”，不列出参数名和原始 JSON。
 *   运行 Python：脚本和输出
 *   读取、写入、修改、生成文件：成功后由操作行直接打开右侧预览（失败时仍展开报错）
 *   网页类：标题链接 + 摘要                           列表类：可点的文件名
 * 标题行已经说清楚的工具（计算、时间、文件操作……）没有展开内容，返回 null，行也就不能点开。
 */
function toolBody({ call, a, r, result, onOpenFile }: { call: ToolCall; a: R; r: R | null; result?: StoredMessage; onOpenFile(p: string): void }) {
  if (result?.isError) return <pre className="io-code err">{result.content.replace(/^工具执行失败：/, "")}</pre>;
  switch (call.name) {
    case "read_file":
    case "edit_file":
    case "write_file":
    case "write_document":
    case "create_artifact":
      // 产出物与已读取文件均在右侧面板预览（标题行整行可点），这里不再重复铺开源码
      return null;
    case "run_python": {
      const out = r ? [str(r.stdout), str(r.stderr)].filter(Boolean).join("\n").replace(/\n$/, "") : "";
      return (
        <>
          <CodeBlock className="io-code" code={str(a.code).replace(/\n$/, "")} lang="python" />
          {r && <pre className={`io-out ${r.exitCode !== 0 ? "err" : ""}`}>{out || "（没有输出）"}</pre>}
          {r?.note ? <div className="io-note">{str(r.note)}</div> : null}
        </>
      );
    }
    case "read_document":
      return r?.content ? <pre className="io-out">{clip(str(r.content), 1500)}</pre> : null;
    case "web_fetch":
      return r?.content ? <pre className="io-out">{clip(str(r.content), 800)}</pre> : null;
    case "web_search":
      return Array.isArray(r?.results) && r.results.length ? (
        <ul className="io-results">
          {(r.results as { title: string; url: string; snippet: string }[]).map((x) => (
            <li key={x.url}>
              <a className="tr-link" href={x.url} target="_blank" rel="noreferrer">
                {x.title || x.url}
              </a>
              {x.snippet && <div className="tr-dim">{x.snippet}</div>}
            </li>
          ))}
        </ul>
      ) : null;
    case "glob":
    case "list_files": {
      const items = call.name === "glob" ? (Array.isArray(r?.files) ? (r.files as { path: string }[]).slice(0, 50).map((f) => f.path) : []) : Array.isArray(r?.items) ? (r.items as { name: string }[]).map((it) => join(str(a.path) || ".", it.name)) : [];
      return items.length ? (
        <div className="io-files">
          {items.map((p) => (
            <button key={p} className="tr-link mono" onClick={() => onOpenFile(p)}>
              {call.name === "list_files" ? p.split("/").pop() : p}
            </button>
          ))}
        </div>
      ) : null;
    }
    case "grep":
      return r ? <pre className="io-out">{str(r.output) || (Array.isArray(r.paths) ? (r.paths as string[]).join("\n") : "") || "（没有匹配）"}</pre> : null;
    case "todo_write":
      return Array.isArray(a.todos) ? (
        <ul className="io-todos">
          {(a.todos as { content?: string; status?: string }[]).map((t, i) => (
            <li key={i} className={`todo-${str(t.status)}`}>
              <span className="todo-box">{t.status === "completed" ? "✓" : t.status === "in_progress" ? "◐" : ""}</span>
              {str(t.content)}
            </li>
          ))}
        </ul>
      ) : null;
    case "load_skill": {
      const skillDoc = str(r?.content) || str(r?.instructions) || str(r?.body);
      if (skillDoc) return <div className="tr-think"><Markdown text={skillDoc} /></div>;
      return (
        <div className="io">
          <IOView json={call.arguments} />
          {result && <IOView json={stripEvidencePrefix(result.content)} />}
        </div>
      );
    }
    case "research":
    case "delegate_tasks":
    case "recover_subagent_tasks":
      // 结果是子 agent 写的 Markdown（结论、要点、来源），末尾附着它调用过的工具
      return result?.content ? <Markdown text={stripEvidencePrefix(result.content)} /> : null;
    case "calculator":
    case "current_time":
    case "ask_user":
    case "file_op":
    case "download_file":
      return null;
    default:
      // 没有专门显示方式的新工具：仍然给出参数和结果，方便排查
      return (
        <div className="io">
          <IOView json={call.arguments} />
          {result && <IOView json={stripEvidencePrefix(result.content)} />}
        </div>
      );
  }
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + "…" : s);

/* ---------------- 终端命令（run_command）：终端样式的输出 + 确认卡片 ---------------- */

function CommandRow(props: { sessionId?: string; open: boolean; onToggle(): void; call: ToolCall; result?: StoredMessage; startedAt?: number; live: boolean; now: number }) {
  const { call, result, startedAt, live, now } = props;
  const a = parse(call.arguments);
  const r = result && !result.isError ? parse(result.content) : null;
  const chunks = useLiveOutput(call.id);
  const approval = useApprovals()[call.id];
  const status = result ? toolStatus(result) : null;
  const state: RowState = status ? rowState(status) : startedAt || live ? "run" : "err";
  const command = str(a.command);

  const verb = approval ? "Waiting for approval" : status === "running" ? "Running in background" : state === "run" ? "Running" : status && status !== "ok" ? `Command ${STATUS_LABEL[status]}` : state === "err" ? "Command failed" : "Ran";
  // 运行中在行尾显示最新一行输出：不用展开也知道它没卡住（比如安装进度、训练的 epoch）
  const lastLine = state === "run" && chunks ? lastNonEmptyLine(chunks.map((c) => c.t).join("")) : "";
  // 标题：有 purpose（这条命令的目的；旧对话里叫 description）就显示目的，命令本身在展开后的终端框里；只有失败时才写状态
  const purpose = str(a.purpose ?? a.description);
  const target =
    result?.isError ? (
      <span className={state === "err" ? "tr-err" : "tr-dim"}>{firstLine(result.content.replace(/^(工具执行失败|未执行（[^）]+）)：/, ""))}</span>
    ) : (
      <>
        {purpose ? <span className="tr-purpose">{purpose}</span> : <code>{firstLine(command)}</code>}
        {r && failedCmd(r) && <span className="tr-err"> · {cmdStatus(r)}</span>}
        {lastLine && <span className="tr-dim term-last"> {lastLine}</span>}
      </>
    );
  const meta = approval ? undefined : state === "run" ? (startedAt ? `${((now - startedAt) / 1000).toFixed(1)}s` : undefined) : result?.durationMs !== undefined ? sec(result.durationMs) : undefined;

  // 结束后以结果里的 output 为准（截断过、刷新页面也一样）；运行中显示实时输出
  const output: OutputChunk[] | string = r ? (r.denied ? "（用户拒绝执行这条命令）" : str(r.output)) : (chunks ?? []);
  const shellStatus = approval
    ? { label: "Waiting approval", tone: "run" as const }
    : state === "run"
      ? { label: "Running…", tone: "run" as const }
      : r?.denied
        ? { label: "Denied", tone: "err" as const }
        : r && failedCmd(r)
          ? { label: r.timedOut ? "Timed out" : r.exitCode !== undefined ? `Exit ${str(r.exitCode)}` : "Failed", tone: "err" as const }
          : state === "err" || (status && status !== "ok" && status !== "running")
            ? { label: status && status !== "ok" ? status : "Failed", tone: "err" as const }
            : { label: "Success", tone: "ok" as const };

  return (
    <>
      <Row iconName="run_command" state={approval ? "run" : state} verb={verb} target={target} meta={meta} open={props.open} onToggle={props.onToggle} canToggle>
        <TerminalView command={command} output={output} follow={state === "run"} statusLabel={shellStatus.label} statusTone={shellStatus.tone} />
        {props.sessionId && (r?.terminal_id || r?.log_id) ? (
          <TerminalLog key={str(r.terminal_id ?? r.log_id)} session={props.sessionId} id={str(r.terminal_id ?? r.log_id)} />
        ) : null}
        {r && !r.denied && (failedCmd(r) || r.truncated || r.note || r.ranIn || r.terminal_id) ? (
          <div className="term-foot">
            {[r.ranIn ? `目录 ${str(r.ranIn)}` : "", failedCmd(r) ? cmdStatus(r) : "", r.terminal_id ? `终端 ${str(r.terminal_id).slice(0, 8)}` : "", r.truncated ? "输出太长，中间已省略" : "", r.log_unavailable ? "日志未能保存" : "", r.note ? str(r.note) : ""].filter(Boolean).join(" · ")}
          </div>
        ) : null}
      </Row>
    </>
  );
}

/** 日志按需取一页。仅展开且进程仍在运行时刷新，不把完整日志塞进对话或浏览器内存。 */
function TerminalLog({ session, id }: { session: string; id: string }) {
  const [query, setQuery] = useState<{ cursor: number; search: string }>();
  const [text, setText] = useState("");
  const [page, setPage] = useState<TerminalPage>();
  const [error, setError] = useState("");
  const [stopping, setStopping] = useState(false);
  useEffect(() => {
    if (!query) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    setPage(undefined);
    setError("");
    async function load() {
      if (!query) return;
      try {
        const data = await api.terminalPage(session, id, query.cursor, query.search, controller.signal);
        if (controller.signal.aborted) return;
        setPage(data);
        if (data.final_status === "running") timer = setTimeout(load, 2000);
      } catch (e) {
        if (!controller.signal.aborted) setError(e instanceof Error ? e.message : "无法读取日志");
      }
    }
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [query, session, id]);

  async function stop() {
    setStopping(true);
    try {
      await api.stopTerminal(session, id);
      setQuery({ cursor: 0, search: "" });
      setText("");
    } catch (e) { setError(e instanceof Error ? e.message : "无法停止终端"); }
    finally { setStopping(false); }
  }

  const labels: Record<string, string> = { running: "运行中", completed: "已完成", cancelled: "已停止", timeout: "超时", failed: "失败" };
  return <div className="term-foot">
    <button className="tr-link" aria-expanded={!!query} onClick={() => setQuery(query ? undefined : { cursor: 0, search: text })}>
      {query ? "收起日志" : "查看终端日志"}
    </button>
    {query && <>
      <form className="term-search" onSubmit={e => { e.preventDefault(); setQuery({ cursor: 0, search: text }); }}>
        <input className="set-input" type="search" value={text} onChange={e => setText(e.target.value)} maxLength={256} aria-label="搜索终端日志" placeholder="搜索终端日志" />
        <button className="tr-link">搜索</button>
        {page && query.cursor > 0 && <button type="button" className="tr-link" onClick={() => setQuery({ ...query, cursor: 0 })}>回到开头</button>}
        {page?.has_more && <button type="button" className="tr-link" onClick={() => setQuery({ ...query, cursor: page.next_cursor })}>下一页</button>}
        {page?.final_status === "running" && <button type="button" className="tr-link tr-err" disabled={stopping} onClick={stop}>{stopping ? "停止中…" : "停止终端"}</button>}
      </form>
      {error ? <span className="tr-err">{error}</span> : !page ? "读取中…" : <>
        <pre className="term">{page.found === false ? "未找到匹配内容" : page.output || "（暂无输出）"}</pre>
        {page.final_status && labels[page.final_status] + " · "}字符 {page.cursor}–{page.next_cursor}
        {page.log_dropped_chars > 0 && ` · 超出配额，${page.log_dropped_chars} 字未保存`}
      </>}
    </>}
  </div>;
}

/** Shell 卡片（仿图一）：顶部 Shell 标签 + 命令与输出 + 右下角 Success/失败状态角标。 */
function TerminalView({
  command,
  output,
  follow,
  statusLabel,
  statusTone,
}: {
  command: string;
  output: OutputChunk[] | string;
  follow: boolean;
  statusLabel?: string;
  statusTone?: "ok" | "err" | "run";
}) {
  const ref = useRef<HTMLPreElement>(null);
  const stick = useRef(true);
  useEffect(() => {
    const el = ref.current;
    if (el && follow && stick.current) el.scrollTop = el.scrollHeight;
  });
  const empty = typeof output === "string" ? !output.trim() : !output.length;
  return (
    <div className="term-card">
      <div className="term-head">Shell</div>
      <pre
        ref={ref}
        className="term"
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
      >
        <span className="term-ps">$ </span>
        {command}
        {"\n"}
        {empty ? (
          <span className="term-dim">{follow ? "Waiting for output…" : "No output"}</span>
        ) : typeof output === "string" ? (
          output
        ) : (
          output.map((c, i) => (
            <span key={i} className={c.s === "err" ? "term-err" : undefined}>
              {c.t}
            </span>
          ))
        )}
      </pre>
      {statusLabel && (
        <div className={`term-status is-${statusTone ?? "ok"}`}>
          {statusTone === "ok" ? "✓ " : statusTone === "err" ? "✕ " : ""}
          {statusLabel}
        </div>
      )}
    </div>
  );
}

/* ---------------- 模型正在生成的工具调用 ---------------- */

/** “已修改 demo/fib.py · 第 1 行 · +6 -4”：这一次修改加了几行、删了几行 */
function EditStat({ a }: { a: Record<string, unknown> }) {
  if (typeof a.old_string !== "string" || typeof a.new_string !== "string") return null;
  const s = diffStat(a.old_string, a.new_string);
  return (
    <span className="tab-stat">
      <b className="add">+{s.add}</b>
      <b className="del">-{s.del}</b>
    </span>
  );
}

/** 这些工具的参数里有一大段正文，生成时实时显示出来 */
const LIVE_FIELD: Record<string, string> = { run_python: "code", run_command: "command" };

function DraftRow({ draft, onOpenFile, open, onToggle }: { draft: { name: string; arguments: string }; onOpenFile(p: string): void; open: boolean; onToggle(): void }) {
  const t = TOOLS[draft.name];
  const a = parsePartial(draft.arguments);
  const field = LIVE_FIELD[draft.name];
  const body = field ? str(a[field]) : "";
  const verb = t?.enRun ?? (draft.name ? `Calling ${draft.name}` : "Preparing tool");
  const target = t ? t.target({ a, r: null, openFile: onOpenFile }) : null;
  if (t?.opensFile || draft.name === "create_artifact") {
    return <Row iconName={draft.name} state="run" verb={verb} target={target} />;
  }
  const meta = body ? `${body.split("\n").length} lines` : undefined;
  return (
    // 代码默认收起，只显示运行动词与行数；写的过程中随时可以点开、再点收起
    <Row iconName={draft.name} state="run" verb={verb} target={target} meta={meta} open={open} onToggle={onToggle} canToggle>
      {body ? <CodeBlock className="io-code" code={body} lang={codeLang(draft.name, a)} /> : <span className="tr-thought">Waiting for arguments…</span>}
    </Row>
  );
}

/* ---------------- 一行：类型图标 动词  目标 … [◌] 耗时  › ---------------- */

function Row(props: {
  state: RowState;
  /** 类型与状态分开：完成、失败、跳过后仍保留原操作图标。 */
  iconName?: string;
  verb?: string;
  target: ReactNode;
  meta?: string;
  children?: ReactNode;
  /** 传了 open/onToggle 就由父组件控制展开状态，否则行自己记 */
  open?: boolean;
  onToggle?(): void;
  /** 文件类操作直接打开右侧；只有有详情的行才提供展开状态。 */
  onOpenPreview?(): void;
  /** 内容还没出来时也允许点开（写代码的行一开始参数是空的） */
  canToggle?: boolean;
}) {
  // 每一行也默认收起，点击才展开参数和结果
  const [own, setOwn] = useState(false);
  const can = !props.onOpenPreview && (!!props.children || !!props.canToggle);
  const open = can && (props.open ?? own);
  const toggle = () => can && (props.onToggle ? props.onToggle() : setOwn((v) => !v));
  const RowElement = props.onOpenPreview ? "button" : "div";
  return (
    <div className={`tr s-${props.state} ${open ? "open" : ""} ${can || props.onOpenPreview ? "can" : ""}`}>
      <RowElement
        className="tr-row"
        type={props.onOpenPreview ? "button" : undefined}
        title={props.onOpenPreview ? "在右侧打开" : undefined}
        role={can ? "button" : undefined}
        tabIndex={can ? 0 : undefined}
        aria-expanded={can ? open : undefined}
        onClick={props.onOpenPreview ?? toggle}
        onKeyDown={can ? (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), toggle()) : undefined}
      >
        <TraceIcon name={props.iconName} />
        {props.verb && <span className="tr-verb">{props.verb}</span>}
        <span className="tr-target">{props.target}</span>
        {/* 动画放在内容后；结束时只移除动画，不让行首的类型提示消失。 */}
        {props.state === "run" && <RingSpinner />}
        {props.meta && <span className="tr-meta">{props.meta}</span>}
        {can && <IChevron className="tr-chev" width={11} height={11} />}
      </RowElement>
      {can && (
        <div className="ti-panel">
          <div className="ti-inner">
            {open && <div className="tr-body">{props.children}</div>}
          </div>
        </div>
      )}
    </div>
  );
}

function FileLink({ path, openFile, label }: { path: string; openFile(p: string): void; label?: string }) {
  return (
    <button className="tr-link mono" onClick={(e) => (e.stopPropagation(), openFile(path))} title={label ? "打开子 Agent 产出物" : "在右侧打开"}>
      {label ?? (path === "." ? "工作区" : path)}
    </button>
  );
}

/* ---------------- 标题行文字 ---------------- */

/** 给右侧任务面板用的纯文字描述：动词 + 目标（面板里不需要可点的链接） */
export function describeStep(name: string, args: string, state: RowState) {
  const t = TOOLS[name];
  const a = parsePartial(args);
  const target = str(a.path ?? a.title ?? a.expression ?? a.url ?? a.query ?? a.pattern ?? (a.command ? `$ ${firstLine(str(a.command))}` : a.code ? firstLine(str(a.code)) : ""));
  const verb = !t ? name : state === "run" ? t.run : state === "err" ? `${t.label}失败` : state === "skip" ? `${t.label}（未执行）` : t.label;
  return { verb, target };
}

/**
 * 参数 / 结果的显示：短字段一行一个 key  value；多行字符串（代码、文件内容、stdout）单独放进代码框，
 * 保留原样缩进，不自动折行（横向滚动），看起来和编辑器里一致。
 */
function IOView({ json, error, lang }: { json: string; error?: boolean; lang?: string }) {
  let v: unknown;
  try {
    v = JSON.parse(json);
  } catch {
    return <pre className={`io-code ${error ? "err" : ""}`}>{json}</pre>;
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return <CodeBlock className="io-code" code={JSON.stringify(v, null, 2)} lang="json" />;
  const entries = Object.entries(v);
  if (!entries.length) return <div className="io-kv io-dim">（无参数）</div>;
  return (
    <div className="io-view">
      {entries.map(([k, x]) =>
        typeof x === "string" && (x.includes("\n") || x.length > 120) ? (
          <div key={k} className="io-field">
            <div className="io-k">{k}</div>
            <CodeBlock className="io-code" code={x.replace(/\n$/, "")} lang={fieldLang(k, lang)} />
          </div>
        ) : (
          <div key={k} className="io-kv">
            <span className="io-k">{k}</span>
            <span className="io-v">{typeof x === "string" ? x : JSON.stringify(x)}</span>
          </div>
        ),
      )}
    </div>
  );
}


function useNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

/**
 * 整轮过程总控折叠栏（图二诉求）：
 * - 运行中默认展开，顶部显示 Working · 实时耗时；
 * - 完成后自动收缩为单行 Worked for <总耗时>（仅保留最终输出文字），点击可展开完整思维链与中间阶段说明；
 * - step 模块保持原样式，仅在本轮存在 todo_write 清单时显示在总控栏正下方。
 */
export function TurnProcess(props: {
  allSteps: StoredMessage[];
  turnLive: boolean;
  /** 运行中且只有一个 trace 段时隐藏外层重复的 Working 总控栏，避免首步双转圈/双耗时镜像。 */
  singleLiveTrace?: boolean;
  startedAt?: number;
  children: ReactNode;
}) {
  const { allSteps, turnLive, singleLiveTrace = false, startedAt, children } = props;
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const [planOpen, setPlanOpen] = useState(true);
  const prevLiveRef = useRef(turnLive);
  useEffect(() => {
    // 从运行中切换到完成态时重置为自动收缩（用户之后可再次手动点击展开）。
    if (prevLiveRef.current && !turnLive) setManualOpen(null);
    prevLiveRef.current = turnLive;
  }, [turnLive]);

  const now = useNow(turnLive);
  const liveStartRef = useRef<number | null>(null);
  if (turnLive && liveStartRef.current === null) liveStartRef.current = Date.now();
  else if (!turnLive && liveStartRef.current !== null) liveStartRef.current = null;

  const assistants = useMemo(() => allSteps.filter((s) => s.role === "assistant"), [allSteps]);
  const results = useMemo(() => {
    const m = new Map<string, StoredMessage>();
    for (const s of allSteps) if (s.role === "tool" && s.toolCallId) m.set(s.toolCallId, s);
    return m;
  }, [allSteps]);
  const planTodos = useMemo(() => extractPlanTodos(assistants, results), [assistants, results]);
  const planDone = planTodos.filter((t) => t.status === "completed").length;
  const stepsProg = stepsProgress(planDone, planTodos.length, turnLive);

  const started = allSteps[0]?.createdAt || startedAt || liveStartRef.current || undefined;
  const lastStep = allSteps[allSteps.length - 1];
  const ended = lastStep ? (lastStep.createdAt || started || now) + (lastStep.durationMs ?? 0) : started;
  const elapsedSec = started ? Math.max(0, ((turnLive ? now : ended ?? now) - started) / 1000) : 0;
  const durationLabel = fmtWorkedDuration(elapsedSec, turnLive);
  const tokenStats = useMemo(() => traceTokenStats(assistants), [assistants]);
  const tokenLabel = fmtCompactTokens(tokenStats.total);
  const tokenTip = formatTokenTip(tokenStats);
  const expanded = singleLiveTrace ? true : (manualOpen !== null ? manualOpen : turnLive);
  const stepsNode = planTodos.length > 0 ? (
    <div className="turn-process-steps">
      <StepsPill stepsProg={stepsProg} open={planOpen} onToggle={() => setPlanOpen((v) => !v)} />
      <PlanCard items={planTodos} live={turnLive} open={planOpen} />
    </div>
  ) : null;

  return (
    <div className={`turn-process${expanded ? " open" : ""}${turnLive ? " live" : ""}`}>
      {!singleLiveTrace && (
        <button
          type="button"
          className="turn-process-toggle"
          aria-expanded={expanded}
          onClick={() => setManualOpen(!expanded)}
        >
          <span className={`turn-process-label${turnLive ? " shimmer" : ""}`}>
            {turnLive ? `Working · ${durationLabel}` : `Worked for ${durationLabel}`}
          </span>
          {turnLive && <RingSpinner label="运行中" />}
          {tokenLabel && <span className="turn-process-tokens" title={tokenTip}>· {tokenLabel}</span>}
          <IChevron className="turn-process-chev" width={11} height={11} />
        </button>
      )}

      {!singleLiveTrace && stepsNode}

      {expanded && <div className="turn-process-body">{children}</div>}

      {singleLiveTrace && stepsNode}
    </div>
  );
}

/** 共享的步骤进度胶囊：与 PlanCard 共用柔和翠绿完成态和主题前景色有机伸缩旋转弧。 */
function StepsPill({ stepsProg, open, onToggle }: {
  stepsProg: ReturnType<typeof stepsProgress>;
  open: boolean;
  onToggle(): void;
}) {
  return (
    <button
      type="button"
      className={`trace-steps-pill${open ? " open" : ""}${stepsProg.complete ? " done" : ""}${stepsProg.spinning ? " running" : ""}`}
      aria-expanded={open}
      onClick={onToggle}
      title={open ? "收起任务规划" : "展开任务规划"}
    >
      <span
        className={`trace-steps-ring${stepsProg.complete ? " complete" : ""}${stepsProg.spinning ? " spinning" : ""}`}
        aria-hidden
      >
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
          {stepsProg.complete ? (
            <>
              <circle cx="8" cy="8" r="5.75" className="trace-steps-done-bg" />
              <path
                d="M5.3 8.15 7.15 9.95 10.75 6.2"
                pathLength={100}
                className="trace-steps-check"
              />
            </>
          ) : (
            <>
              <circle cx="8" cy="8" r="5.5" className="trace-steps-track" />
              <circle
                cx="8"
                cy="8"
                r="5.5"
                pathLength={100}
                className={`trace-steps-arc${stepsProg.percent <= 0 ? " empty" : ""}`}
                strokeDasharray="100 100"
                strokeDashoffset={100 - stepsProg.percent}
                transform="rotate(-90 8 8)"
              />
              {stepsProg.spinning && (
                <g className="trace-steps-spinner">
                  <circle
                    cx="8"
                    cy="8"
                    r="5.5"
                    pathLength={100}
                    className={`trace-steps-spin${stepsProg.percent === 0 ? " solo" : ""}`}
                  />
                </g>
              )}
            </>
          )}
        </svg>
      </span>
      <span className="tnum">{stepsProg.label}</span>
      <IChevron width={10} height={10} className="trace-steps-chev" aria-hidden />
    </button>
  );
}

/** 共享的任务规划展开卡片：撑满对话区宽度，带纵向连接轨、顺滑折叠动画及克制通透的三态图标。 */
function PlanCard({ items, live, open }: {
  items: ReturnType<typeof extractPlanTodos>;
  live: boolean;
  open: boolean;
}) {
  return (
    <div className={`trace-plan-collapse${open ? " open" : ""}`} aria-hidden={!open}>
      <div className="trace-plan-collapse-inner">
        <div className="trace-plan-card" role="region" aria-label="任务规划">
          {items.map((item, idx) => (
            <div key={idx} className={`trace-plan-row st-${item.status}`}>
              <span className={`trace-plan-ico${item.status === "in_progress" && !live ? " paused" : ""}`} aria-hidden>
                {item.status === "completed" ? (
                  <svg viewBox="0 0 16 16" width="15" height="15" fill="none">
                    <circle cx="8" cy="8" r="5.75" className="plan-done-bg" />
                    <path d="M5.3 8.15 7.15 9.95 10.75 6.2" pathLength={100} className="plan-done-check" />
                  </svg>
                ) : item.status === "in_progress" ? (
                  <svg viewBox="0 0 16 16" width="15" height="15" fill="none">
                    <circle cx="8" cy="8" r="5.5" className="plan-run-track" />
                    <g className="plan-run-spin">
                      <circle cx="8" cy="8" r="5.5" pathLength={100} className="plan-run-arc" />
                    </g>
                  </svg>
                ) : (
                  <svg viewBox="0 0 16 16" width="15" height="15" fill="none">
                    <circle cx="8" cy="8" r="5" className="plan-pending-ring" />
                  </svg>
                )}
              </span>
              <span className="trace-plan-text">{item.content}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
