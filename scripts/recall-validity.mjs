// 只读检查自动前置的过滤结果。按候选出现次数计数，不打印查询、路径、ID 和正文。
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { homedir } from "node:os";

const days = Number(process.argv[2] ?? 7);
if (!Number.isInteger(days) || days < 1 || days > 365 || process.argv.length > 4) {
  throw Error("用法 node scripts/recall-validity.mjs [天数 1–365] [SQLite 路径]");
}
const db = new DatabaseSync(process.argv[3] ?? join(homedir(), ".memmy/memory-service/memory.sqlite"), { readOnly: true });
try {
  const rows = db.prepare(`
    SELECT json_extract(request_json,'$.contextHints.taskKind') AS route,
           json_extract(request_json,'$.turnValidity') AS counts,
           json_array_length(injected_memory_ids_json) AS injected,
           EXISTS (
             SELECT 1 FROM json_each(dropped_json) d JOIN json_each(injected_memory_ids_json) i
               ON json_extract(d.value,'$.id')=i.value
             WHERE json_extract(d.value,'$.reason') LIKE 'validity:%'
           ) AS leaked
    FROM recall_events
    WHERE created_at >= ? AND json_type(request_json,'$.turnValidity')='object'
      AND json_extract(request_json,'$.contextHints.taskKind') IN ('code','local')
  `);
  const summary = () => ({ 请求:0, 有过滤:0, 零注入:0, 重新注入已排除项:0, 过期:0, 已替代:0, 冲突:0, 重复:0, 失效:0 });
  const stats = { local:summary(), code:summary() };
  for (const row of rows.iterate(new Date(Date.now()-days*86400000).toISOString())) {
    const s = stats[row.route];
    const counts = JSON.parse(row.counts);
    s.请求++;
    if (Object.keys(counts).length) s.有过滤++;
    if (!row.injected) s.零注入++;
    s.重新注入已排除项 += row.leaked;
    s.过期 += Number(counts.expired ?? 0);
    s.已替代 += Number(counts.superseded ?? 0);
    s.冲突 += Number(counts.conflict ?? 0);
    s.重复 += Number(counts.duplicate ?? 0);
    s.失效 += Number(counts.inactive ?? 0);
  }
  console.log(JSON.stringify({ 天数:days, ...stats }, null, 2));
  if (stats.code.重新注入已排除项 || stats.local.重新注入已排除项) process.exitCode = 1;
} finally {
  db.close();
}
