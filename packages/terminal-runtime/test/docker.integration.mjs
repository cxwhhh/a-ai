// 独立执行真实 Docker 验收。使用随机容器标签和测试目录，不能继承生产挂载或触碰服务的沙箱。
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

const namespace = "terminal-test-" + randomUUID();
const temp = mkdtempSync(path.join(os.tmpdir(), "aai-linux-"));
Object.assign(process.env, {
  TMPDIR: temp, A_SANDBOX_NAMESPACE: namespace, A_SANDBOX: "docker", A_SANDBOX_NETWORK: "0",
  A_SANDBOX_DIRS: "", A_SANDBOX_DATA_VOLUME: "", A_SANDBOX_MAX_CONCURRENT: "1", A_TERMINAL_MAX_BACKGROUND: "1",
});
const { load, data, db } = await import("../../../tests/fixtures/agent-runtime.mjs");
const { runCommand } = load("packages/tools/src/run-command.ts");
const { getEnvironment } = load("packages/tools/src/get-environment.ts");
const { writeStdin, readTerminal, stopTerminal } = load("packages/tools/src/terminals.ts");
const { StorageManager } = load("packages/storage-manager/src/index.ts");
const manager = new StorageManager(path.join(data, "resources"));
const workspace = path.join(data, "workspace");
const ctx = { userId: "u", sessionId: "test-linux", workspace, confirm: async () => true };
const run = async (command, options = {}) => JSON.parse((await runCommand.run({ command, ...options }, ctx)).content);
const containers = () => execFileSync("docker", ["ps", "-aq", "--filter", "label=a-ai.sandbox=" + namespace], { encoding: "utf8" }).trim();
after(() => {
  try {
    const ids = containers();
    if (ids) execFileSync("docker", ["rm", "-f", ...ids.split(/\s+/)]);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test("Linux 真容器：只读工作区、可写临时目录、交互、前后台并存、停止和轮次清理", { timeout: 90000 }, async () => {
  const { dockerProblem } = load("packages/sandbox/src/sandbox.ts");
  assert.equal(await dockerProblem(), null);
  db().exec("INSERT INTO sessions(id,user_id,title,created_at,updated_at) VALUES('test-linux','u','test',1,1)");
  mkdirSync(path.join(workspace, "folder with space"), { recursive: true });
  await manager.withRun("u", async () => {
    const env = JSON.parse((await getEnvironment.run({}, ctx)).content);
    assert.equal(env.os, "Linux");
    assert.equal(env.workspaceWritable, false);
    assert.equal(env.network, false);
    assert.equal(env.tools.pnpm, true);
    assert.equal((await run("test -w \"$HOME\" && touch check.txt && pnpm --version")).exitCode, 0);
    assert.equal((await run("pwd", { cwd: "folder with space" })).output, "/workspace/folder with space");
    assert.equal((await run("false | tail -n 1")).exitCode, 1);
    const interactive = await run("test -t 0 && read -r value && printf 'received-%s' \"$value\"", { mode: "background", tty: true, timeout_ms: 15000 });
    assert.equal(interactive.status, "running");
    const terminal_id = interactive.terminal_id;
    assert.equal((await run("test -f check.txt")).exitCode, 0);
    let state = interactive;
    for (let round = 0; !state.input_ready && state.status === "running" && round < 20; round++) {
      state = JSON.parse((await readTerminal.run({ terminal_id, wait_ms: 200 }, ctx)).content);
    }
    assert.equal(state.input_ready, true);
    await writeStdin.run({ terminal_id, chars: "example\n" }, ctx);
    const done = JSON.parse((await readTerminal.run({ terminal_id, wait_ms: 5000 }, ctx)).content);
    assert.equal(done.exitCode, 0);
    assert.equal(done.input_ready, false);
    assert.doesNotMatch(done.output, /AAI_PTY_READY_/);
    assert.match(done.output, /received-example/);
    const job = await run("sleep 30", { mode: "background" });
    assert.equal(job.status, "running");
    assert.equal(JSON.parse((await stopTerminal.run({ terminal_id: job.terminal_id }, ctx)).content).final_status, "cancelled");
    assert.equal((await run("sleep 30", { mode: "background" })).status, "running");
  });
  assert.equal(containers(), "");
});
