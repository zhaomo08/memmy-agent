import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect } from "vitest";
import { missingLocalSkill } from "../../../src/service/retrieval/indexed-candidate-pool.js";
import { buildInjectedContext } from "../../../src/service/retrieval/retrieval-service.js";
import { repositoryHints, resolveWorkspaceIdentity } from "../../../src/utils/workspace.js";
import { buildSearchQuery, turnStartContextHints } from "../../../src/service/turn/turn-normalization.js";
import type { RecallHit } from "../../../src/types.js";

it("已卸载的本机技能不参与召回，跨机器来源保留", () => {
  const home = mkdtempSync(join(tmpdir(), "skill-"));
  try {
    const skill = join(home, ".gemini/config/skills/test");
    mkdirSync(skill, { recursive: true });
    const file = join(skill, "SKILL.md");
    expect(missingLocalSkill(file, home)).toBe(true);
    writeFileSync(file, "test");
    expect(missingLocalSkill(file, home)).toBe(false);
    expect(missingLocalSkill("/remote/.codex/skills/test/SKILL.md", home)).toBe(false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

it("同仓库不同工作区保留各自身份，哈希不参与词法查询", () => {
  const home = mkdtempSync(join(tmpdir(), "repo-"));
  try {
    const main = join(home, "example");
    const linked = join(home, "branch");
    mkdirSync(join(main, ".git/worktrees/branch"), { recursive: true });
    mkdirSync(linked);
    writeFileSync(join(linked, ".git"), "gitdir: ../example/.git/worktrees/branch");
    const request = { sessionId: "a", query: "修复 queryTokens", contextHints: {taskKind: "code"} };
    const hints = turnStartContextHints(request, linked);
    expect(hints).toMatchObject(repositoryHints(main));
    expect(hints.repository).toBe("example");
    expect(resolveWorkspaceIdentity(linked).workspaceId).not.toEqual(hints.repositoryId);
    const text = buildSearchQuery({ ...request, contextHints: hints });
    expect(text).toContain("example");
    expect(text).not.toContain(String(hints.repositoryId));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

it("只过滤代码任务自动注入的低相关和重复内容，并严格执行预算", () => {
  const hit: RecallHit = { id: "a", kind: "user_memory", memoryLayer: "UserMemory", status: "activated",
    score: 1, tags: [], source: "search", snippet: "queryTokens separates words" };
  const hits = [hit, { ...hit, id: "b", snippet: "无关的播客录制" }, { ...hit, id: "c" }];
  const args = [{ taskKind: "code" }, "修复 queryTokens"] as const;
  expect(buildInjectedContext(hits, 1800, [], "turn_start", ...args).sourceMemoryIds).toEqual(["a"]);
  expect(buildInjectedContext(hits, 1, [], "turn_start", ...args).sourceMemoryIds).toEqual([]);
  expect(buildInjectedContext(hits, 1800, [], "search", ...args).sourceMemoryIds).toContain("b");
});
