import { db } from "../packages/storage/src/db";
import { agentLogSchema } from "../packages/storage/src/log-schema";
import { findTool, toolSpecs } from "../packages/tool-runtime/src/index";
import { resolveToolMeta } from "../packages/tool-runtime/src/types";
import { capabilityScope } from "../packages/subagent/subagent-guardrails/src/capability-scope";
import type { TaskContract } from "../packages/subagent/subagent-contract/src/task-contract";
import { DEFAULT_SETTINGS } from "../packages/protocol/src/lib/settings";

// 仅供生成器打包到独立进程。必须先确认空目录，避免业务连接接触开发库。
import { readdirSync } from "node:fs";
if (!process.env.A_DATA_DIR || readdirSync(process.env.A_DATA_DIR).length) throw new Error("需要独立的空数据目录");

function schema() {
  const d = db();
  const tables = d.prepare("SELECT name, sql FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  return tables.map(row => {
    const name = String(row.name);
    const indexes = d.prepare("SELECT name, sql FROM sqlite_schema WHERE type='index' AND tbl_name=? AND sql IS NOT NULL ORDER BY name").all(name);
    // 复合唯一索引、带 WHERE 的索引均不能证明其中一个字段全表唯一。
    const unique = d.prepare(`SELECT min(i.name) AS col FROM pragma_index_list(?) l, pragma_index_info(l.name) i
      WHERE l."unique" AND NOT l.partial GROUP BY l.name HAVING count(*)=1`).all(name).map(r => r.col);
    const columns = d.prepare("SELECT * FROM pragma_table_info(?)").all(name);
    const primary = columns.filter(c => c.pk);
    if (primary.length === 1) unique.push(primary[0].name);
    const relations = d.prepare("SELECT * FROM pragma_foreign_key_list(?) ORDER BY id,seq").all(name).map(fk => {
      const field = columns.find(c => c.name === fk.from)!;
      const left = field.notnull || (field.pk && field.type === "INTEGER") ? "||" : "|o";
      return { parent: String(fk.table), field: String(fk.from), child: name,
        edge: left + "--" + (unique.includes(fk.from) ? "o|" : "o{"), onDelete: String(fk.on_delete) };
    });
    return { name, sql: [row.sql, ...indexes.map(i => i.sql)].join(";\n") + ";", relations };
  });
}

function permissions() {
  // 只读能力集合，绝不执行命令、调用模型或启动容器。让真实策略决定各列。
  const scopes = [false, true].flatMap(projectWorker =>
    (["readonly", "workspace"] as const).map(access => capabilityScope({ access } as TaskContract, {
      workspace: process.env.A_DATA_DIR!, disabled: {}, projectWorker, canDelegate: projectWorker, canEmitArtifact: true,
    }).identity.tools));
  const names = new Set([...toolSpecs().map(t => t.name), ...scopes.flat()]);
  return [...names].sort().map(name => {
    const tool = findTool(name);
    const meta = tool && resolveToolMeta(tool);
    return { name, effect: meta?.effect ?? "委派", policy: meta?.approvalPolicy ?? "默认",
      access: scopes.map(s => s.includes(name)) };
  });
}

export function probe() {
  try {
    return { tables: schema(), tools: permissions(), events: agentLogSchema, settingsDefaults: DEFAULT_SETTINGS };
  } finally {
    db().close();
  }
}
process.stdout.write(JSON.stringify(probe()));
