import assert from "node:assert/strict";
import { test } from "node:test";
import { db, load } from "../../../tests/fixtures/agent-runtime.mjs";

const { requestOperationApproval, answerApproval, revokeGrant, sessionGrants } = load("packages/permissions/src/approvals.ts");
const { audit, listAudit } = load("packages/telemetry/src/audit.ts");
const base = { userId: "owner", sessionId: "session", tool: "run_command", mode: "ask",
  request: { command: "不应写入审批审计", reason: "测试", readonly: false }, closed() {} };

test("临时授权只覆盖同账号、同会话同工具，能撤销且达到时限自动失效", async t => {
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const decide = (options, answer) => requestOperationApproval({ ...base, ...options, opened({ approvalId }) {
    assert.ok(answer);
    assert.ok(answerApproval(options.userId ?? base.userId, approvalId, answer));
  } });
  assert.ok(await decide({}, "allow_session"));
  assert.ok(await decide({}));
  assert.equal(sessionGrants("owner", "session")[0].expiresAt, now + 1_800_000);
  for (const options of [{ userId: "other" }, { sessionId: "other" }, { tool: "child:run_command" }, { tool: "write_stdin" },
    { tool: "http_request", mode: "auto" }, { tool: "file_op", mode: "auto" }]) {
    assert.equal(await decide(options, "deny"), false);
  }
  revokeGrant("other", "session", "run_command");
  assert.ok(await decide({}));
  revokeGrant("owner", "session", "run_command");
  assert.equal(await decide({}, "deny"), false);
  assert.ok(await decide({}, "allow_session"));
  Date.now.mock.mockImplementation(() => now + 1_800_000);
  assert.deepEqual(sessionGrants("owner", "session"), []);
  assert.equal(await decide({}, "deny"), false);
  assert.doesNotMatch(JSON.stringify(listAudit("owner")), /不应写入审批审计/);
});

test("审批答复与停止同时发生时不授予后续权限", async () => {
  const controller = new AbortController();
  assert.equal(await requestOperationApproval({ ...base, signal: controller.signal, opened({ approvalId }) {
    answerApproval("owner", approvalId, "allow_session");
    controller.abort();
  } }), false);
  assert.deepEqual(sessionGrants("owner", "session"), []);
});

test("审计写入、旧记录展示均遮盖常见凭据，账号隔离", () => {
  audit({ userId: "mask", sessionId: "demo", tool: "run_command", sandbox: "docker", cwd: ".",
    decision: "allowed", command: "API_KEY='secret value' https://name:pass@test.invalid/?token=example\nAuthorization: Bearer demo-value",
    reason: '{"password":"hidden"}' });
  const row = db().prepare("SELECT * FROM audit_log WHERE user_id='mask'").get();
  assert.ok(row);
  assert.doesNotMatch(JSON.stringify(row), /secret value|name:pass|example|demo-value|hidden/);
  db().prepare("UPDATE audit_log SET command='token=old-value' WHERE id=?").run(row.id);
  assert.equal(listAudit("mask")[0].command, "token=***");
  assert.ok(!listAudit("owner").some(e => e.id === row.id));
});
