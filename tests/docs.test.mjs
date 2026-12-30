import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import ts from "typescript";
import { files, read, root, packages, collectFacts } from "../scripts/docs-source.ts";
import { headings, search } from "../scripts/docs-search.ts";
import { erErrors, stateErrors, sourceErrors, templateErrors, policyErrors, mermaidParser } from "../scripts/docs-validation.ts";
import { buildAllGenerated, parseFrontmatter } from "../scripts/generate-docs.ts";

// 同一轮共享空库结果。故障注入只修改内存副本，避免在并发测试中改写真实规范。
const facts = collectFacts();
const docs = new Map(buildAllGenerated(facts).map(g => [g.relPath, g.content]));
const subagent = read("docs/domains/subagent/SPEC.md");
const storage = read("docs/domains/storage/SPEC.md");

test("协议字典完整保留所有接口、别名与常量声明，含长尾字段、继承与注释", () => {
  const protocol = docs.get("docs/_generated/protocol-types.md");
  for (const file of files("packages/protocol/src").filter(f => f.endsWith(".ts"))) {
    const sf = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true);
    for (const node of sf.statements) {
      if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) ||
          (ts.isVariableStatement(node) && node.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword))) {
        assert.ok(protocol.includes(node.getFullText(sf).trim()), file + " " + node.getText().slice(0, 45));
      }
    }
  }
  assert.match(protocol, /### Settings\n[\s\S]*?version: number;/);
  assert.match(protocol, /### AgentTurnProjection\n[\s\S]*?继承 `sessionId: string`/);
  for (const [file, content] of docs) {
    assert.ok(!content.includes(root), file + " 嵌入了工作区绝对路径");
    assert.equal(read(file), content, file + " 存在漂移");
  }
});

test("按包检索分类且覆盖所有现行业务目录，按文件、符号、主题均能直达写锁小节", () => {
  const index = JSON.parse(docs.get("docs/index.json"));
  for (const pkg of packages) {
    const route = index.by_package_kind[pkg];
    assert.ok(route.spec.length);
    for (const kind of ["spec", "adr", "eval"]) {
      for (const file of route[kind]) {
        const meta = index.documents.find(d => d.path === file);
        assert.equal(meta.kind, kind);
        assert.ok(meta.truth_source && meta.status === "current");
      }
    }
  }
  assert.ok(search("packages/subagent").eval.some(p => p.includes("multi-agent")));
  assert.doesNotMatch(docs.get("docs/README.md"), /\[(?:adr|evals)\/SPEC.md\]/);
  for (const query of ["写锁", "WriteLockCoordinator", "write-lock.ts", "packages/subagent/subagent-orchestration/src/write-lock.ts"]) {
    const hit = search(query).matches[0];
    assert.equal(hit.anchor, "写锁与路径冲突");
    assert.match(read(hit.path).split("\n").slice(hit.start - 1, hit.end).join("\n"), /acquireChildWrite/);
  }
  assert.equal(search("Settings").matches[0].anchor, "settings");
});

test("状态图拒绝事件错配，ER 图拒绝漏边和唯一性误写", () => {
  const state = subagent.match(/stateDiagram-v2[\s\S]*?```/)[0];
  assert.deepEqual(stateErrors(state), []);
  assert.ok(stateErrors(state.replace("ready --> active: claim", "ready --> failed: claim")).length);
  const diagram = storage.match(/erDiagram\n[\s\S]*?```/)[0];
  assert.deepEqual(erErrors(diagram, facts.tables), []);
  assert.ok(erErrors(diagram.replace("|o--o| settings", "||--o{ settings"), facts.tables).length);
  assert.ok(erErrors(diagram.replace(/.*workflow_plans.*/, ""), facts.tables).length);
});

test("源码路径、函数、常量与配置的错误声明被拒绝", () => {
  const invalid = [
    "| `apps/server/src/missing.ts` | `shutdown()` |",
    "| `packages/storage/src/db.ts` | `nonExistent()` |",
    "`parent.validate()`", "`MAX_TABS=99`", "| `PORT` | `3001` |", "`Settings.commandApproval` 默认 `ask`",
    "`idleTimeoutMs`（默认 `99s`）", "`ChildCapacity.used / queue / pressure` 默认 `global=999`",
  ];
  for (const input of invalid) assert.ok(sourceErrors(input, facts).length, input);
  assert.deepEqual(sourceErrors(storage, facts), []);
});

test("八段结构与元数据约束拒绝错误模板、RFC 误升格和缺失替代目标", () => {
  assert.deepEqual(templateErrors(subagent), []);
  assert.ok(templateErrors(subagent.replace("## 4.", "### 4.")).length);
  const file = "docs/rfcs/RFC-0001-harness-roadmap.md";
  const { meta } = parseFrontmatter(read(file));
  assert.deepEqual(policyErrors(file, meta), []);
  assert.ok(policyErrors(file, { ...meta, status: "current", truth_source: true }).length);
  assert.ok(policyErrors("docs/adr/old.md", { ...meta, kind: "adr", status: "superseded" }).length);
});

test("Markdown 锚点保留中文和同名序号，排除围栏，Mermaid 对错误语法报错", async () => {
  const text = "# 中文 `标题`\n# 中文 标题\n```\n# 示例\n```";
  assert.deepEqual(headings(text).map(h => h.anchor), ["中文-标题", "中文-标题-1"]);
  assert.equal(headings("---\ntitle: 示例\n---\n# 正文")[0].start, 4);
  const parse = await mermaidParser();
  await parse("flowchart LR\n  A --> B");
  await assert.rejects(parse("flowchart LR\n  A --> ["));
});

test("运行参考覆盖迁移表、显式索引、工具分级、事件、依赖、配置和测试归属", () => {
  const get = name => docs.get("docs/_generated/" + name + ".md");
  assert.match(get("database-schema"), /CREATE TABLE artifact_versions/);
  assert.match(get("database-schema"), /CREATE UNIQUE INDEX workflow_active/);
  assert.match(get("permission-matrix"), /`run_command` \| exec \| 默认 \| — \| 可用 \| — \| 可用/);
  assert.match(get("runtime-events"), /reasoning_summary/);
  assert.match(get("runtime-events"), /### turn-end/);
  assert.match(get("package-dependencies"), /`packages\/subagent` .*`packages\/storage`/);
  assert.match(get("configuration"), /A_SUBAGENT_GOAL_TASKS/);
  assert.doesNotMatch(get("configuration"), /^\| `(?:k|key)` \|/m);
  const envRows = get("configuration").split("\n").filter(line => line.startsWith("| `") && !line.startsWith("| `变量"));
  assert.equal(envRows.length, new Set(envRows).size, "configuration.md 存在重复环境变量行");
  assert.match(get("package-dependencies"), /运行期直接依赖/);
  assert.match(get("package-dependencies"), /仅类型依赖/);
  assert.match(get("package-dependencies"), /包间循环依赖检测/);
  assert.match(get("test-catalog"), /tests\/docs.test.mjs/);
});

test("零依赖 docs-find.ts 支持大小写无关符号、领域简称、HTTP 路由、正文中文词与 ADR 检索", () => {
  const src = read("scripts/docs-find.ts");
  const sf = ts.createSourceFile("scripts/docs-find.ts", src, ts.ScriptTarget.Latest, true);
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      assert.ok(stmt.moduleSpecifier.text.startsWith("node:"), `docs-find.ts 不得依赖外部包: ${stmt.moduleSpecifier.text}`);
    }
  }
  assert.match(src, /schema_version !== 2/);

  const indexRaw = docs.get("docs/index.json");
  const index = JSON.parse(indexRaw);
  assert.equal(index.schema_version, 2);
  assert.ok(index.app_version);
  assert.equal(index.archive_index, "docs/_generated/archive-index.json");
  assert.ok(indexRaw.split("\n").length < 800, `docs/index.json 行数应小于 800，实际 ${indexRaw.split("\n").length}`);

  assert.equal(search("subagent").matches[0].path, "docs/domains/subagent/SPEC.md");
  assert.equal(search("writelockcoordinator").matches[0].anchor, "写锁与路径冲突");
  assert.equal(search("/api/chat").matches[0].path, "docs/_generated/http-routes.md");
  assert.equal(search("POST /api/chat").matches[0].path, "docs/_generated/http-routes.md");
  assert.equal(search("临时授权").matches[0].path, "docs/domains/runtime/SPEC.md");
  assert.equal(search("ADR-0002").matches[0].path, "docs/adr/ADR-0002-workflow-state-machine.md");
});

test("完整文档门禁 check-docs.ts 执行通过", () => {
  const out = execFileSync(process.execPath, ["--experimental-strip-types", "scripts/check-docs.ts"], { encoding: "utf8" });
  assert.match(out, /文档门禁检查通过/);
});
