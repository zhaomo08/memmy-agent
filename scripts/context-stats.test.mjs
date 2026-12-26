import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

function stats(events, ...args) {
  const dir = mkdtempSync(join(tmpdir(), "memmy-stats-"));
  try {
    const path = join(dir, "metrics");
    writeFileSync(path, events.map(e => JSON.stringify(e)).join("\n"));
    return JSON.parse(execFileSync(process.execPath,
      [fileURLToPath(new URL("./context-stats.mjs", import.meta.url)), ...args, path], { encoding: "utf8" }));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const old = { phase: "complete", source: "codex", injected: 2, referenced: 1, confirmedReads: 1 };
const sample = { ...old, day: new Date().toISOString().slice(0, 10), readRanks: [1] };
const unknown = { ...sample, confirmedReads: null, readRanks: null };
test("兼容旧记录，区分无数据、无回执、记忆详情和路径次序", () => {
  const events = [old, sample, unknown, { ...sample, readRanks: [2] },
    { ...sample, injected: 1 }, { ...sample, day: "2020-01-01" },
    { ...unknown, injected: 0, referenced: 0, memorySources: 2, memoryGets: 1, memoryMentions: 0 },
    { ...sample, readRanks: [1,1], confirmedReads: 2 }, { ...sample, referenced: 3 }];
  const report = stats(events, "--days", "7");
  assert.equal(report.跳过无日期行, 1);
  assert.equal(report.无效行, 2);
  const r = report.各端.codex;
  assert.equal(r.记忆.确认读取详情, 1);
  assert.equal(r.读取未知轮次, 1);
  assert.equal(r.确认读取, 3);
  assert.equal(r.代码位置.双路径轮次, 3);
  assert.equal(r.代码位置.仅读第二条, 1);
  assert.equal(r.代码位置.第一条确认读取百分比, 50);
  assert.equal(r.代码位置.回执覆盖百分比, 66.7);
  assert.equal(stats([old]).各端.codex.代码位置.可核对轮次, 0);
  assert.equal(stats([unknown]).各端.codex.代码位置.第二条确认读取百分比, null);
});
test("建议按端独立计算，样本和覆盖率足够才建议试用单路径", () => {
  const many = Array(30).fill(sample);
  const report = stats([...many, { ...sample, source: "antigravity", readRanks: [2] }]);
  assert.match(report.各端.codex.代码位置.建议, /试用/);
  assert.match(report.各端.antigravity.代码位置.建议, /样本不足/);
  assert.match(stats([...many, ...Array(8).fill(unknown)]).各端.codex.代码位置.建议, /覆盖不足/);
  assert.equal(stats([...many, { ...sample, readRanks: [2] }]).各端.codex.代码位置.建议, "保留两条");
});
