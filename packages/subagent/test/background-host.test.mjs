import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { data, db, load, store } from "../../../tests/fixtures/agent-runtime.mjs";

const { SubagentOrchestrator } = load("packages/subagent/src/subagent.ts");
const { ParentDelegation } = load("packages/subagent/subagent-orchestration/src/delegation-policy.ts");
const { openSessionWorkspace } = load("packages/workspace/src/session-workspace.ts");

// 只启用内置 mock，子进程唯一可见的库是此文件专属的临时 SQLite。观察方不能调用会结算异进程任务的业务查询。
async function withHost(check, shutdown) {
  const child = spawn(process.execPath, ["dist/server/server.mjs"], {
    env: { ...process.env, HOSTNAME: "127.0.0.1", PORT: "0", A_SANDBOX: "off", A_DATA_DIR: data, A_UPDATES_DIR: data },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  let output = "";
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("启动超时 " + output)), 10000);
      child.stderr.on("data", (chunk) => { output += chunk; });
      child.stdout.on("data", (chunk) => {
        output += chunk;
        if (output.includes("[a-ai] http://")) { clearTimeout(timer); resolve(); }
      });
      exited.then(() => { clearTimeout(timer); reject(new Error("服务提前退出 " + output)); }, reject);
    });
    check(output);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill(shutdown);
    await exited;
  }
}

test("生产入口先接管已移交任务，进程异常退出后下一 Host 重新领取同一组", { timeout: 30000 }, async () => {
  const service = new SubagentOrchestrator();
  const parent = new ParentDelegation();
  const session = store.createSession("u");
  store.addMessage(session, { id: "source", role: "user", content: "苹果库存", createdAt: Date.now() });
  const ctx = { userId: "u", sessionId: session.id, workspace: openSessionWorkspace("u", session.id).workspace,
    session, disabled: {}, provider: { id: "mock", async *stream({ signal }) {
      if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    } } };
  const assignments = ["a", "b"].map((key) => ({ task: key, taskKey: key, role: "analysis", tools: [], plan: ["检查"],
    acceptance: ["确认"], contextMessages: ["source"], factKeys: [key], dependsOn: key === "b" ? ["a"] : [] }));
  const jobs = service.startPlan({ objective: "核对", reason: "并行", synthesis: "摘要", dispatch: "background", assignments },
    ctx, { runId: "r", inputId: "i", parentCallId: "call" }, parent).assignments;
  await parent.close(true);
  await service.close(true);
  const query = db().prepare("SELECT status,executor,json_extract(contract,'$.assignment.resumes') AS resumes FROM subagent_tasks WHERE id=?");
  let first;
  for (const count of [1, 2]) await withHost((output) => {
    const [a, b] = jobs.map(({ record }) => query.get(record.id));
    assert.deepEqual([a.resumes, b.resumes], [count, count], output);
    assert.deepEqual([a.status, b.status], ["running", "queued"]);
    assert.equal(a.executor, b.executor);
    assert.notEqual(first, a.executor);
    first = a.executor;
  }, count === 1 ? "SIGKILL" : "SIGTERM");
});
