import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { data, load, overrides } from "../../../../tests/fixtures/agent-runtime.mjs";

const { budgetLimits, MAX_TASK_STEPS, MAX_TASK_TOOL_CALLS, MAX_TASK_TIMEOUT_MS, MIN_TASK_TIMEOUT_MS } = load("packages/subagent/subagent-contract/src/role-budget.ts");
const { parseTaskContract, DELEGATE_SPEC, MANAGE_SPEC } = load("packages/subagent/subagent-contract/src/task-contract.ts");
const { capabilityScope } = load("packages/subagent/subagent-guardrails/src/capability-scope.ts");
const { readFile, writeFile, editFile } = load("packages/tools/src/files.ts");
const { webSearch } = load("packages/tools/src/web-search.ts");
const { runCommand } = load("packages/tools/src/run-command.ts");
const { runPython } = load("packages/tools/src/run-python.ts");
const { createArtifact } = load("packages/tools/src/create-artifact.ts");
const { deployApp } = load("packages/tools/src/deploy-app.ts");
const { todoWrite } = load("packages/tools/src/todo.ts");
const sandbox = load("packages/sandbox/src/sandbox.ts");

test("budgetLimits 与 parseTaskContract 支持 V2 极简契约、legacy role 归一化与最小安全约束", () => {
  const ro = budgetLimits("readonly", {}, 128_000);
  assert.equal(ro.steps, 64);
  assert.equal(ro.toolCalls, 192);
  assert.equal(ro.timeoutMs, MIN_TASK_TIMEOUT_MS);
  assert.equal(ro.unlimitedTokens, true);

  const ws = budgetLimits("workspace", { steps: 999, toolCalls: 999, timeoutMs: 999_999_999 }, 128_000);
  assert.equal(ws.steps, MAX_TASK_STEPS);
  assert.equal(ws.toolCalls, MAX_TASK_TOOL_CALLS);
  assert.equal(ws.timeoutMs, MAX_TASK_TIMEOUT_MS);

  const parsed = parseTaskContract({
    task: "实现交互待办网页",
    role: "implementation",
    modelTier: "strong",
    writeScope: ["output/"],
    readScope: ["src/"],
    context: "使用纯 HTML/CSS/JS",
  });
  assert.equal(parsed.access, "workspace");
  assert.equal(parsed.modelTier, "strong");
  assert.deepEqual(parsed.writeScope, ["output/"]);
  assert.deepEqual(parsed.readScope, ["src/"]);
  assert.equal(parsed.context, "使用纯 HTML/CSS/JS");

  assert.throws(
    () => parseTaskContract({ task: "非法写", access: "readonly", writeScope: ["a.txt"] }),
    /readonly/,
  );

  // 确认对外暴露的是极简 V2 工具面
  assert.deepEqual(DELEGATE_SPEC.parameters.required, ["purpose", "objective", "tasks"]);
  assert.deepEqual(MANAGE_SPEC.parameters.properties.action.enum, ["status", "wait", "cancel", "send"]);
});

test("capabilityScope 自动继承同类工具、开放 todo_write，并在 readonly 与 readOnlyFollowup 下屏蔽写/执行工具", () => {
  const workspace = mkdtempSync(path.join(data, "cap-scope-"));
  const allTools = [readFile, writeFile, editFile, webSearch, runCommand, runPython, createArtifact, deployApp, todoWrite];
  const builtins = overrides["packages/tool-runtime/src/index.ts"];
  const saved = { ...builtins };
  const realMode = sandbox.sandboxInfo;
  try {
    builtins.findTool = (name) => allTools.find((t) => t.spec.name === name);
    builtins.toolSpecs = () => allTools.map((t) => t.spec);
    sandbox.sandboxInfo = () => ({ ...realMode(), mode: "seatbelt" });

    const ro = capabilityScope({ task: "调研与审阅", access: "readonly" }, { workspace, disabled: {}, canEmitArtifact: true });
    const roNames = ro.specs.map((s) => s.name);
    assert.ok(roNames.includes("read_file"));
    assert.ok(roNames.includes("web_search"));
    assert.ok(roNames.includes("todo_write"));
    for (const blocked of ["write_file", "edit_file", "run_command", "run_python", "create_artifact", "deploy_app"]) {
      assert.ok(!roNames.includes(blocked), `readonly should not include ${blocked}`);
    }

    const ws = capabilityScope({ task: "实现网页", access: "workspace" }, { workspace, disabled: {}, canEmitArtifact: true });
    const wsNames = ws.specs.map((s) => s.name);
    for (const allowed of ["read_file", "web_search", "write_file", "edit_file", "run_command", "run_python", "create_artifact", "deploy_app", "todo_write"]) {
      assert.ok(wsNames.includes(allowed), `workspace should include ${allowed}`);
    }

    const wsNoArtifact = capabilityScope({ task: "写本地文件", access: "workspace" }, { workspace, disabled: {}, canEmitArtifact: false });
    assert.ok(!wsNoArtifact.specs.some((s) => s.name === "create_artifact"));
    assert.ok(!wsNoArtifact.specs.some((s) => s.name === "deploy_app"));

    const followup = capabilityScope({ task: "继续解释", access: "workspace" }, { workspace, disabled: {}, readOnlyFollowup: true, canEmitArtifact: true });
    const followNames = followup.specs.map((s) => s.name);
    assert.ok(followNames.includes("read_file"));
    assert.ok(followNames.includes("todo_write"));
    for (const blocked of ["write_file", "edit_file", "run_command", "run_python", "create_artifact", "deploy_app"]) {
      assert.ok(!followNames.includes(blocked), `readOnlyFollowup should not include ${blocked}`);
    }
  } finally {
    Object.assign(builtins, saved);
    sandbox.sandboxInfo = realMode;
  }
});
