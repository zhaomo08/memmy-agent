import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect } from "vitest";
import { renderMemmyResumeHookScript } from "../memmy-resume-hook.js";

it.each(["claude-code", "codex", "antigravity"] as const)("%s 按任务召回，保留归档并限制联动输出", { timeout: 30000 }, async mode => {
  const dir = mkdtempSync(join(tmpdir(), "memmy-hook-"));
  const calls: Array<Record<string, unknown>> = [];
  const server = createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    calls.push(JSON.parse(data));
    if (String(calls.at(-1)?.query).endsWith("记忆服务慢请求") && req.url?.endsWith("/start")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.flushHeaders();
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ sessionId: "sid", turnId: "t", sourceMemoryIds: ["m"],
      injectedContext: { markdown: "记忆 /repo/known.ts" } }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const config = join(dir, "test.yaml");
  const script = join(dir, "hook.mjs");
  const bin = join(dir, "heimdall");
  const metrics = join(dir, "memmy-context-metrics.jsonl");
  const transcript = join(dir, "transcript.jsonl");
  writeFileSync(script, renderMemmyResumeHookScript({ mode, source: mode }));
  writeFileSync(config, 'storage:\n  endpoint: "http://127.0.0.1:' + (server.address() as AddressInfo).port + '"\n');
  writeFileSync(bin, "#!/bin/sh\necho '" + JSON.stringify({ results: [
    { path: "/repo/known.ts", verdict: "STRONG" }, { path: "/repo/stale", verdict: "WEAK" },
    { path: "/repo/a.ts", line: 12, verdict: "STRONG", snippet: "RAW_SOURCE" },
    { path: "/repo/a.ts", verdict: "STRONG" }, { path: "/repo/<invalid>", verdict: "STRONG" }
  ] }) + "'", { mode: 0o755 });

  const run = (prompt: string, options: Record<string,string> = {}, cwd = dir) => new Promise<string>((resolve, reject) => {
    const child = execFile(process.execPath, [script], { env: { ...process.env, MEMMY_CONFIG: config,
      MEMMY_HEIMDALL_BIN: bin, MEMMY_HEIMDALL_TIMEOUT_MS: "2000", MEMMY_CONTEXT_METRICS: "1", MEMMY_HEIMDALL: "1", MEMMY_HEIMDALL_MAX_PATHS: "2", MEMMY_CONTEXT_BUDGET: "1800",
      ...options } }, (err, stdout) => err ? reject(err) : resolve(stdout));
    child.stdin!.end(JSON.stringify({ session_id: "s", turn_id: "t", prompt, cwd, transcript_path: transcript,
      hook_event_name: prompt ? "UserPromptSubmit" : "Stop", last_assistant_message: "已查看 /repo/a.ts" }));
  });
  try {
    expect(await run("继续！")).not.toContain("记忆");
    expect(calls.at(-1)?.layers).toEqual([]);
    await run("");
    expect(calls.at(-1)).toMatchObject({ query: "继续！", sourceMemoryIds: [] });
    expect(await run("继续下一阶段")).not.toContain("记忆");
    expect(calls.at(-1)?.layers).toEqual([]);
    expect(await run("继续下一阶段修复 queryTokens 函数")).toContain("a.ts:12");
    expect(await run("继续后续计划")).not.toContain("记忆");
    expect(calls.at(-1)?.layers).toEqual([]);
    expect(await run("请继续完成数据分析报告")).toContain("记忆");
    expect(calls.at(-1)).not.toHaveProperty("layers");
    expect(calls.at(-1)?.contextHints).toEqual({ taskKind: "local" });
    for (const prompt of ["做第一条改进", "按照你这个计划来实施", "就按第二个"]) {
      expect(await run(prompt)).not.toContain("记忆");
      expect(calls.at(-1)?.layers).toEqual([]);
    }
    await run("做第一条改进并修复 queryTokens");
    expect(calls.at(-1)?.contextHints).toEqual({ taskKind: "code" });
    await run("上次我们怎么修复登录的");
    expect(calls.at(-1)?.contextHints).toBeUndefined();
    await run("分析个人电脑维护成本", { MEMMY_FAST_RECALL: "0" });
    expect(calls.at(-1)?.contextHints).toBeUndefined();
    const output = await run("修复 queryTokens 函数");
    expect(calls.at(-1)).toMatchObject({ contextHints: { taskKind: "code" }, contextBudget: 1560 });
    expect(output).toContain(mode === "antigravity" ? "injectSteps" : "additionalContext");
    expect(output.match(/\/repo\/known.ts/g)).toHaveLength(1);
    expect(output.match(/\/repo\/a.ts/g), readFileSync(metrics, "utf8")).toHaveLength(1);
    expect(output).toContain("a.ts:12");
    expect(output).not.toMatch(/RAW_SOURCE|stale|invalid/);
    const call = { type: "response_item", payload: { type: "function_call", name: "exec_command",
      call_id: "r", arguments: JSON.stringify({ cmd: "cat /repo/a.ts" }) } };
    const ok = { type: "response_item", payload: { type: "function_call_output", call_id: "r",
      output: JSON.stringify({ exit_code: 0 }) } };
    const user = { type: "event_msg", payload: { type: "user_message", message: "修复 queryTokens 函数" } };
    writeFileSync(transcript, [user, call, ok, user, call, { ...ok, payload: { ...ok.payload, output: JSON.stringify({exit_code:1}) } }]
      .map(event => JSON.stringify(event)).join("\n"));
    await run("");
    expect(readFileSync(metrics, "utf8")).toContain('"confirmedReads":0');
    await run("修复 queryTokens 函数");
    writeFileSync(transcript, [user, call, ok, call, ok].map(event => JSON.stringify(event)).join("\n"));
    await run("");
    expect(calls.at(-1)).toMatchObject({ sourceMemoryIds: ["m"] });
    expect(await run("修复 queryTokens 函数", { MEMMY_HEIMDALL: "0" })).not.toContain("Heimdall");
    const fallback = await run("修复 queryTokens 记忆服务慢请求", { MEMMY_START_TIMEOUT_MS: "150" });
    expect(fallback).toContain("a.ts:12");
    expect(fallback).not.toContain("记忆 /repo");
    await run("");
    expect(calls.at(-1)).toMatchObject({ query: "修复 queryTokens 记忆服务慢请求", sourceMemoryIds: [] });
    writeFileSync(bin, "#!/bin/sh\necho '" + JSON.stringify({ results: [
      { path: "/repo/a.ts", verdict: "STRONG" }, { path: "/repo/b.ts", verdict: "STRONG" }
    ] }) + "'");
    const completed = () => JSON.parse(readFileSync(metrics, "utf8").trim().split("\n").at(-1)!);
    const finishWith = async (records: unknown[]) => {
      writeFileSync(transcript, records.map(row => JSON.stringify(row)).join("\n"));
      await run("");
      return completed();
    };
    const command = (cmd: string) => ({ ...call, payload: { ...call.payload, arguments: JSON.stringify({ cmd }) } });
    const view = { type: "assistant", message: { content: [
      { type: "tool_use", id: "v", name: "Read", input: { file_path: "/repo/b.ts" } },
      { type: "tool_use", id: "g", name: "Bash", input: { command: "memmy-memory get m" } }
    ] } };
    const receipt = { type: "user", message: { content: ["v","g"].map(tool_use_id =>
      ({ type: "tool_result", tool_use_id, content: "PRIVATE_RESULT" })) } };
    expect(await run("修复 queryTokens 函数")).toContain("/repo/b.ts");
    const record = await finishWith([user, view, receipt, command("sed -n '2,8p' /repo/b.ts"), ok,
      command("memmy-memory get m --source codex"), ok]);
    expect(record).toMatchObject({ injected: 2, readRanks: [2], referenced: 1, confirmedReads: 1,
      memorySources: 1, memoryGets: 1, memoryMentions: 0 });
    expect(record.day).toMatch(/^\d{4}-\d\d-\d\d$/u);
    expect(await run("修复 queryTokens 函数", { MEMMY_HEIMDALL_MAX_PATHS: "1" })).not.toContain("/repo/b.ts");
    expect(await finishWith([user, command("cat /repo/a.ts | head"), ok, call,
      { ...ok, payload: { ...ok.payload, output: "still running" } },
      command("memmy-memory get m-other"), ok])).toMatchObject({ injected: 1, readRanks: null, memoryGets: 0 });
    await run("修复 queryTokens 函数");
    expect(await finishWith([{ type: "turn_context", payload: { turn_id: "prior" } }, user, call, ok]))
      .toMatchObject({ confirmedReads: null, memoryGets: null });
    await run("修复 queryTokens 函数");
    expect(await finishWith([user, command("head -n 20 /repo/a.ts"), ok,
      command("memmy-memory get m"), ok])).toMatchObject({ readRanks: [1], memoryGets: 1 });
    await run("普通讨论");
    expect(await finishWith([])).toMatchObject({ injected: 0, memorySources: 1, memoryGets: null });
    expect(readFileSync(metrics, "utf8")).not.toMatch(/PRIVATE_RESULT|m-other|prior|\/repo/);
    writeFileSync(bin, "#!/usr/bin/env node\nsetTimeout(()=>{},5000)");
    expect(await run("修复 queryTokens 函数", { MEMMY_HEIMDALL_TIMEOUT_MS: "70" })).toContain("记忆");
    expect(await run("记忆服务慢请求", { MEMMY_START_TIMEOUT_MS: "150" })).not.toContain("记忆");
    await run("");
    expect(calls.at(-1)).toMatchObject({ query: "记忆服务慢请求", sourceMemoryIds: [] });
    const log = readFileSync(metrics, "utf8");
    expect(log).toContain('"confirmedReads":1');
    expect(log).toContain('"referenced":1');
    expect(log).toContain('"lookup":"timeout"');
    expect(log).not.toMatch(/queryTokens|\/repo|记忆/);
    if (process.env.TEST_HEIMDALL_BIN && process.env.TEST_HEIMDALL_ROOT) {
      const real = await run("修复 queryTokens 函数", { MEMMY_HEIMDALL_BIN: process.env.TEST_HEIMDALL_BIN,
        MEMMY_HEIMDALL_TIMEOUT_MS: "2000" }, process.env.TEST_HEIMDALL_ROOT);
      expect(real).toContain(process.env.TEST_HEIMDALL_ROOT + "/bin/lib/kb-store.mjs");
    }
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
