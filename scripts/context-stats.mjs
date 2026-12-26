// 本地只读汇总。日志中没有查询、会话 ID、路径或源码。
import { createReadStream, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const files = process.argv.slice(2);
if (!files.length) {
  for (const root of [".codex", ".claude", ".gemini/config"]) {
    const path = join(homedir(), root, "hooks/memmy-context-metrics.jsonl");
    if (existsSync(path)) files.push(path);
  }
}
const rows = new Map();
let invalid = 0;
for (const file of files) {
  for await (const line of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { invalid++; continue; }
    if (!["codex", "claude_code", "antigravity"].includes(event?.source) ||
        !["start", "complete"].includes(event.phase) || !Number.isInteger(event.injected) ||
        event.injected < 0 || event.injected > 2) { invalid++; continue; }
    const r = rows.get(event.source) ?? { 轮次: 0, 承接: 0, 代码: 0, 定位超时: 0, 记忆超时: 0,
      注入路径: 0, 完成时路径: 0, 回答引用: 0, 有读取回执的轮次: 0, 确认读取: 0, 读取未知轮次: 0 };
    rows.set(event.source, r);
    if (event.phase === "start") {
      r.轮次++;
      if (event.route === "followup") r.承接++;
      if (event.route === "code") r.代码++;
      if (event.lookup === "timeout") r.定位超时++;
      if (event.memoryStatus === "timeout") r.记忆超时++;
      r.注入路径 += event.injected;
    } else {
      r.完成时路径 += event.injected;
      if (Number.isInteger(event.referenced)) r.回答引用 += event.referenced;
      if (Number.isInteger(event.confirmedReads)) {
        r.有读取回执的轮次++;
        r.确认读取 += event.confirmedReads;
      } else r.读取未知轮次++;
    }
  }
}
console.log(JSON.stringify({ 各端: Object.fromEntries(rows), 无效行: invalid }, null, 2));
