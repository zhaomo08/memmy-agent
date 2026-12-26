// 只读汇总。无查询、会话 ID、记忆 ID、路径或源码。
import { createReadStream, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const files = process.argv.slice(2);
let since;
if (files[0] === "--days") {
  files.shift();
  const days = Number(files.shift());
  if (!Number.isInteger(days) || days < 1 || days > 365) throw Error("用法 node scripts/context-stats.mjs [--days 1–365] [日志路径...]");
  since = new Date(Date.now() - (days - 1) * 86400000).toISOString().slice(0, 10);
}
if (!files.length) {
  for (const root of [".codex", ".claude", ".gemini/config"]) {
    const path = join(homedir(), root, "hooks/memmy-context-metrics.jsonl");
    if (existsSync(path)) files.push(path);
  }
}

const count = (n, max) => Number.isSafeInteger(n) && n >= 0 && n <= max;
function valid(e) {
  if (!["codex", "claude_code", "antigravity"].includes(e?.source) ||
      !["start", "complete"].includes(e.phase) || !count(e.injected, 2) ||
      (e.day !== undefined && !/^\d{4}-\d{2}-\d{2}$/u.test(e.day)) ||
      (e.memorySources !== undefined && !count(e.memorySources, 10000))) return false;
  if (e.phase === "start") return true;
  if (!count(e.referenced, e.injected) ||
      (e.confirmedReads != null && !count(e.confirmedReads, e.injected)) ||
      (e.memorySources !== undefined && !count(e.memoryMentions, e.memorySources)) ||
      (e.memoryGets != null && !count(e.memoryGets, e.memorySources))) return false;
  if (e.readRanks === undefined) return true; // 兼容旧日志，不推断位置
  if (e.readRanks === null) return e.confirmedReads === null;
  return Array.isArray(e.readRanks) && e.readRanks.length === e.confirmedReads &&
    new Set(e.readRanks).size === e.readRanks.length &&
    e.readRanks.every(n => Number.isInteger(n) && n >= 1 && n <= e.injected);
}

function summary() {
  return { 轮次: 0, 承接: 0, 代码: 0, 定位超时: 0, 记忆超时: 0,
    注入路径: 0, 完成时路径: 0, 回答引用: 0, 有读取回执的轮次: 0, 确认读取: 0, 读取未知轮次: 0,
    代码位置: { 双路径轮次: 0, 可核对轮次: 0, 读第一条: 0, 读第二条: 0, 仅读第二条: 0 },
    记忆: { 注入来源: 0, 完成时来源: 0, 回答提及ID: 0, 详情读取回执轮次: 0, 确认读取详情: 0, 详情未知轮次: 0 } };
}

function accumulate(r, e) {
  const m = r.记忆;
  if (e.phase === "start") {
    r.轮次++;
    if (e.route === "followup") r.承接++;
    if (e.route === "code") r.代码++;
    if (e.lookup === "timeout") r.定位超时++;
    if (e.memoryStatus === "timeout") r.记忆超时++;
    r.注入路径 += e.injected;
    m.注入来源 += e.memorySources ?? 0;
    return;
  }
  if (e.memorySources) {
    m.完成时来源 += e.memorySources;
    m.回答提及ID += e.memoryMentions;
    if (e.memoryGets == null) m.详情未知轮次++;
    else {
      m.详情读取回执轮次++;
      m.确认读取详情 += e.memoryGets;
    }
  }
  if (!e.injected) return;
  r.完成时路径 += e.injected;
  r.回答引用 += e.referenced;
  if (e.confirmedReads == null) r.读取未知轮次++;
  else {
    r.有读取回执的轮次++;
    r.确认读取 += e.confirmedReads;
  }
  // 只比较同一轮同时给出两个位置的记录。不能将单路径任务计入第一名的分母。
  const p = r.代码位置;
  if (e.injected !== 2 || e.readRanks === undefined) return;
  p.双路径轮次++;
  if (e.readRanks === null) return;
  p.可核对轮次++;
  if (e.readRanks.includes(1)) p.读第一条++;
  if (e.readRanks.includes(2)) {
    p.读第二条++;
    if (e.readRanks.length === 1) p.仅读第二条++;
  }
}

const rows = new Map();
let invalid = 0, undated = 0;
for (const file of new Set(files)) {
  for await (const line of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { invalid++; continue; }
    if (!valid(event)) { invalid++; continue; }
    if (since && !event.day) { undated++; continue; }
    if (since && event.day < since) continue;
    if (!rows.has(event.source)) rows.set(event.source, summary());
    accumulate(rows.get(event.source), event);
  }
}
const percent = (n, d) => d ? Math.round(n * 1000 / d) / 10 : null;
for (const { 代码位置: p } of rows.values()) {
  const n = p.可核对轮次;
  p.回执覆盖百分比 = percent(n, p.双路径轮次);
  p.第一条确认读取百分比 = percent(p.读第一条, n);
  p.第二条确认读取百分比 = percent(p.读第二条, n);
  p.建议 = n < 30 ? "样本不足，保留两条" :
    n < p.双路径轮次 * 0.8 ? "回执覆盖不足，先检查转录" :
    p.读第二条 === 0 && p.读第一条 >= n / 2 ? "可对该端试用单路径并复测" : "保留两条";
}
console.log(JSON.stringify({ 起始日UTC: since, 各端: Object.fromEntries(rows), 无效行: invalid, 跳过无日期行: undated }, null, 2));
