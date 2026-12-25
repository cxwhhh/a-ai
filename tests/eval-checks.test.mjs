import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkSubagentTasks, checkTraceSelection, hasAnswerJson, hasAnswerNumber } from "../evals/checks.mjs";

test("对抗集六题独立，数量判分接受规范千分位，拒绝截断、符号和小数误报", () => {
  const suite = JSON.parse(readFileSync(new URL("../evals/subagent-stress.json", import.meta.url)));
  assert.deepEqual(suite.cases.map((c) => c.id), ["ST01", "ST02", "ST03", "ST04", "ST05", "ST06"]);
  const expected = suite.cases[1].checks.answerNumber;
  for (const answer of ["426763565", "合计 426,763,565 件", "４２６，７６３，５６５.00"]) assert.ok(hasAnswerNumber(answer, expected));
  for (const answer of ["1426763565", "-426,763,565", "4267,63,565", "426763565.1", "426763565e3"]) {
    assert.equal(hasAnswerNumber(answer, expected), false, answer);
  }
});

test("按会话与父轮校验工具选用统计，检测早写、缺失、越界与模型请求泄漏", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "trace-selection-"));
  const path = join(dir, "a.db");
  const db = new DatabaseSync(path);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  db.exec("CREATE TABLE conversation_trace_entries(session_id TEXT, meta TEXT, payload BLOB)");
  const stats = { suggested: [], hit: [], wasted: [], fallbackLoaded: [] };
  const add = (session, marked, phase = "chat", extra = {}, runId = "r") => {
    const meta = { kind: "request", runId, inputId: "i", phase, options: marked ? { toolSelection: stats } : {} };
    db.prepare("INSERT INTO conversation_trace_entries VALUES(?,?,?)").run(session, JSON.stringify(meta),
      gzipSync(JSON.stringify({ messages: [], tools: [], ...extra })));
  };
  add("ok", false);
  add("ok", false, "research");
  add("ok", true);
  add("ok", true, "chat", {}, "r2");
  add("early", true);
  add("early", true);
  add("missing", false);
  add("child", true, "research");
  add("leak", true, "chat", { messages: [{ content: JSON.stringify({ toolSelection: stats }) }] });
  assert.equal(checkTraceSelection(path, "ok"), null);
  for (const id of ["early", "missing", "child", "leak", "empty"]) assert.ok(checkTraceSelection(path, id));
});

test("ST04 只按裁决字段核对版本和发布色，同时拒绝重复分派与未完成任务", () => {
  const { cases } = JSON.parse(readFileSync(new URL("../evals/subagent-stress.json", import.meta.url)));
  const { checks } = cases.find((item) => item.id === "ST04");
  const correct = { version: "R7", color: "靛蓝色", reason: "舍弃草案中的琥珀色" };
  const verdict = (value) => hasAnswerJson(JSON.stringify(value), checks.answerJson);
  assert.equal(verdict(correct), true);
  assert.equal(verdict({ ...correct, version: "D1" }), false);
  assert.equal(verdict({ ...correct, color: "琥珀色", reason: "放弃靛蓝色" }), false);
  assert.equal(verdict({ ...correct, color: "靛蓝色或琥珀色" }), false);
  assert.equal(hasAnswerJson("R7 靛蓝色", checks.answerJson), false);
  const valid = (...statuses) => {
    const results = [];
    checkSubagentTasks(statuses.map((status) => ({ status })), checks.subagentTasks, (ok) => results.push(ok));
    return results.every(Boolean);
  };
  assert.ok(valid("completed", "completed"));
  assert.ok(!valid("completed", "partial"));
  assert.ok(!valid("completed", "completed", "completed"));
  assert.ok(!valid("completed"));
});
