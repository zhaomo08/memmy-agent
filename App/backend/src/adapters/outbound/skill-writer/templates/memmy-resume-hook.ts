/** Memmy resume hook template. */

export type MemmyResumeHookMode = "claude-code" | "codex" | "antigravity";

export interface RenderMemmyResumeHookScriptOptions {
  source: string;
  mode: MemmyResumeHookMode;
}

/** Renders the Node hook script used by prompt-submit hooks. */
export function renderMemmyResumeHookScript(options: RenderMemmyResumeHookScriptOptions): string {
  return String.raw`#!/usr/bin/env node
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, readFile, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, isAbsolute, resolve } from "node:path";

const SOURCE = ${JSON.stringify(options.source)};
const MODE = ${JSON.stringify(options.mode)};
const CONFIG_URL = new URL("./memmy-memory-config.json", import.meta.url);
const STATE_URL = new URL("./memmy-resume-state.json", import.meta.url);
const DEFAULT_MEMMY_CONFIG_PATH = join(homedir(), ".memmy", "config.yaml");
const FETCH_TIMEOUT_MS = 45000;
/**
 * Reads a positive integer tuning knob from the environment.
 *
 * @param name Environment variable name.
 * @param fallback Value used when unset or out of range.
 * @param min Lowest accepted value.
 * @param max Highest accepted value.
 * @returns The resolved value.
 */
function envInt(name, fallback, min, max) {
  const parsed = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

const SEARCH_LIMIT = envInt("MEMMY_SEARCH_LIMIT", 20, 1, 200);
// Character budget the service applies when building the per-turn injected context.
// Injection happens on every prompt, so this is the main knob on what memory costs
// in tokens; the service default is 1800 and is mirrored here so it can be tuned
// without rebuilding the app.
const CONTEXT_BUDGET = envInt("MEMMY_CONTEXT_BUDGET", 1800, 200, 24000);
const DISPLAY_LIMIT = 5;
const STATE_TTL_MS = 10 * 60 * 1000;
const TURN_STATE_TTL_MS = 24 * 60 * 60 * 1000;
const RESUME_CONTEXT_MAX_CHARS = envInt("MEMMY_RESUME_CONTEXT_MAX_CHARS", 24000, 1000, 200000);
// Claude Code delivers a hook's additionalContext only up to 10,000 characters. One more
// and the model is handed a file path and a 2,000-character preview instead, while the
// hook still reports success. Everything this script emits is held under that.
const HOOK_DELIVERY_MAX_CHARS = envInt("MEMMY_HOOK_DELIVERY_MAX_CHARS", 9500, 1000, 200000);

async function main() {
  const input = await readStdin();
  const payload = parseJson(input) || {};
  // AGY invokes hooks inside a tool loop too. Recall only for the first invocation,
  // and capture only once the host says the turn is fully idle.
  if (MODE === "antigravity" && (
    (isStopEvent(payload) && (payload.fullyIdle === false ||
      !["", "NO_TOOL_CALL", "model_stop"].includes(normalizeText(payload.terminationReason)))) ||
    (!isStopEvent(payload) && Number(payload.invocationNum) > 0)
  )) {
    writeAllowOutput();
    return;
  }
  if (isStopEvent(payload)) {
    try {
      await captureCompletedTurn(payload);
    } catch {
      // Memory capture must not interrupt host turn completion.
    }
    writeStopOutput();
    return;
  }

  const prompt = extractPrompt(payload);
  const selection = parseResumeSelection(prompt);
  if (selection) {
    try {
      const client = await createMemmyClient();
      const state = await readPendingState();
      const selected = resolvePendingSelection(state, selection, sessionStateKey(payload));
      if (selected) {
        const detail = await client.get("/api/v1/memory/" + encodeURIComponent(selected.episodeId));
        await clearPendingState();
        writeResumeContextOutput(buildResumeContext(selected, detail));
        return;
      }
    } catch (error) {
      writeResultOutput("Memmy resume selection failed: " + formatError(error));
      return;
    }
  }

  const query = parseResumeQuery(prompt);
  if (!isResumeCommand(prompt)) {
    if (isSyntheticAgentPrompt(prompt)) {
      writeAllowOutput();
      return;
    }
    try {
      const started = await startCapturedTurn(payload, prompt);
      writeTurnStartOutput(started);
    } catch {
      writeAllowOutput();
    }
    return;
  }

  if (!query) {
    writeResultOutput("Usage: /memmy-resume <query>");
    return;
  }

  if (query === "cancel") {
    await clearPendingState();
    writeResultOutput("Memmy resume selection cancelled.");
    return;
  }

  try {
    const client = await createMemmyClient();
    const result = await client.post("/api/v1/memory/search", {
      query,
      layers: ["L1"],
      limit: SEARCH_LIMIT,
      contextBudget: CONTEXT_BUDGET,
      verbose: true
    });
    const candidates = await buildEpisodeCandidates(client, query, result);
    await writePendingState({
      createdAt: new Date().toISOString(),
      sessionKey: sessionStateKey(payload),
      query,
      candidates: candidates.map(candidate => ({
        index: candidate.index,
        episodeId: candidate.episodeId,
        title: candidate.title,
        score: candidate.score
      }))
    });
    writeResultOutput(formatResumeSearchResult(query, candidates));
  } catch (error) {
    writeResultOutput("Memmy resume search failed: " + formatError(error));
  }
}

function readStdin() {
  return new Promise((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("error", reject);
    process.stdin.on("end", () => resolve(data));
  });
}

function parseJson(value) {
  try {
    return value.trim() ? JSON.parse(value) : {};
  } catch {
    return {};
  }
}

function isStopEvent(payload) {
  return normalizeText(payload.hook_event_name || payload.hookEventName).toLowerCase() === "stop";
}

async function captureCompletedTurn(payload) {
  const pending = await readTurnState(payload);
  const status = completedTurnStatus(payload);
  if (status === "cancelled") {
    await clearTurnState(payload);
    return;
  }
  const transcriptPath = normalizeText(payload.transcript_path || payload.transcriptPath);
  const paths = Array.isArray(pending?.codePaths) ? pending.codePaths : [];
  const sources = memorySources(pending);
  const tracking = metricsEnabled() && (paths.length || sources.length);
  const evidence = tracking
    ? readEvidence(pending.query, platformTurnId(payload), workspacePath(payload), paths, sources) : null;
  const transcriptMessages = transcriptPath ? await readTranscriptMessages(transcriptPath, evidence) : [];
  const query = sanitizeCaptureText(
    normalizeText(pending && pending.query) ||
    latestMessageText(transcriptMessages, "user") ||
    extractPrompt(payload)
  );
  const answer = sanitizeCaptureText(
    normalizeText(pending && pending.answer) ||
    normalizeText(payload.last_assistant_message || payload.lastAssistantMessage) ||
    latestAssistantAfterLastUser(transcriptMessages) ||
    (status === "failed" ? failedTurnText(payload) : "")
  );
  if (!query || !answer || isResumeCommand(query) || isSyntheticAgentPrompt(query)) {
    await clearTurnState(payload);
    return;
  }

  const client = await createMemmyClient();
  const externalSessionId = memoryExternalSessionId(payload);
  const opened = await client.post("/api/v1/sessions/open", {
    sessionId: externalSessionId,
    source: SOURCE,
    workspacePath: workspacePath(payload) || undefined
  });
  const sessionId = normalizeText(opened.sessionId) || externalSessionId;
  const turnId = normalizeText(pending && pending.turnId) || platformTurnId(payload) ||
    SOURCE + "-fallback-" + hashText([sessionId, query, answer].join("\\u0000"));

  await client.post("/api/v1/turns/" + encodeURIComponent(turnId) + "/complete", {
    adapterId: "memmy-" + SOURCE + "-hook",
    requestId: SOURCE + "-complete:" + turnId + ":" + hashText([status, query, answer].join("\\u0000")),
    sessionId,
    episodeId: normalizeText(pending && pending.episodeId) || undefined,
    query,
    answer,
    status,
    source: SOURCE,
    sourceMemoryIds: Array.isArray(pending && pending.sourceMemoryIds) ? pending.sourceMemoryIds : undefined
  });
  if (tracking) {
    const readRanks = evidence.ranks();
    const mentioned = new Set(answer.match(/[a-zA-Z0-9_-]+/gu) || []);
    await contextMetric({ phase: "complete", injected: paths.length,
      referenced: paths.filter(path => answer.includes(path)).length,
      confirmedReads: readRanks?.length ?? null, readRanks,
      memorySources: sources.length, memoryMentions: sources.filter(id => mentioned.has(id)).length,
      memoryGets: evidence.gets() });
  }
  await clearTurnState(payload);
}

// 仅转发可检索的短词，避免把整段用户输入、代码块或凭据放入命令行。
function codeTerms(query) {
  if (/password|secret|token\s*[:=]|api[_-]?key|bearer\s|密码|密钥|https?:\/\//iu.test(query)) return "";
  const tokens = query.replace(/(?:~~~|\x60{3})[\s\S]*?(?:~~~|\x60{3}|$)/gu, "").match(/[a-zA-Z_][a-zA-Z_0-9]*|[\p{Script=Han}]+/gu) || [];
  const words = tokens.map(t => t.replace(/请帮我|帮我|实现|修复|代码|重构|开发|函数|接口/gu, " "))
    .flatMap(t => t.trim().split(/\s+/u)).filter(t => t.length >= 2 && t.length <= 32 &&
      !/^(?:please|the|fix|implement|debug|refactor|function|bug|class|这个|一下|当前|项目)$/iu.test(t));
  return [...new Set(words)].slice(0, 8).join(" ");
}

function lookupCode(binary, terms, cwd) {
  const start = Date.now();
  return new Promise(resolve => {
    const finish = (status, results = []) => resolve({ status, results, elapsedMs: Date.now() - start });
    try {
      execFile(binary, ["context", terms], {
        cwd, timeout: envInt("MEMMY_HEIMDALL_TIMEOUT_MS", 500, 50, 3000),
        maxBuffer: 16384, killSignal: "SIGKILL", env: { ...process.env, HEIMDALL_VECTOR: "0" }
      }, (error, stdout) => {
        if (error) return finish(error.killed ? "timeout" : "unavailable");
        const report = parseJson(stdout);
        if (!Array.isArray(report?.results)) return finish("invalid");
        finish("ok", report.results);
      });
    } catch { finish("unavailable"); }
  });
}

function metricsEnabled() {
  const flag = process.env.MEMMY_CONTEXT_METRICS;
  return flag === "1" || (flag === undefined && existsSync(join(homedir(), ".memmy", "context-metrics.enabled")));
}

function memorySources(state) {
  return Array.isArray(state?.sourceMemoryIds)
    ? [...new Set(state.sourceMemoryIds.filter(id => typeof id === "string" && id))] : [];
}

// 严格识别单个命令。不执行转录中的代码，也不猜测管道、变量或复合命令的结果。
function readTarget(name, input, cwd) {
  let path;
  if (["Read", "read_file", "view_file"].includes(name)) {
    path = input?.file_path || input?.path || input?.AbsolutePath;
  } else if (name === "exec_command" || name === "Bash") {
    const cmd = normalizeText(name === "Bash" ? input?.command : input?.cmd);
    const get = /^memmy-memory +get +([a-zA-Z0-9_-]+)(?: +--source +[a-zA-Z0-9_-]+)?$/u.exec(cmd);
    if (get) return { kind: "memory", value: get[1] };
    const match = /^(?:(?:\/bin\/)?cat|(?:head|tail)(?: +-n +[1-9]\d*)?|sed +-n +(?:'\d+(?:,\d+)?p'|"\d+(?:,\d+)?p"|\d+(?:,\d+)?p))(?: +--)? +(['"]?)([\p{L}\p{N}_.@+ /-]+)\1$/u.exec(cmd);
    if (!match || (!match[1] && match[2].includes(" ")) || match[2].startsWith("-")) return;
    path = match[2];
  }
  const base = input?.workdir || cwd;
  if (typeof path !== "string" || !path || (!isAbsolute(path) && !isAbsolute(base || ""))) return;
  return { kind: "file", value: isAbsolute(path) ? resolve(path) : resolve(base, path) };
}

// 按本轮调用 ID 配对。文件和记忆详情分别统计，缺回执时保留未知。
function readEvidence(query, turnId, cwd, paths, sources) {
  const calls = new Map();
  const reads = new Set();
  const details = new Set();
  const observed = new Set();
  let active = false;
  let transcriptTurn = "";
  function start(id, name, input) {
    if (!active || !id) return;
    const target = readTarget(name, input, cwd);
    if (target) calls.set(id, target);
  }
  function finish(id, success) {
    if (!active || !calls.has(id)) return;
    const { kind, value } = calls.get(id);
    calls.delete(id);
    if (success === null) return;
    observed.add(kind);
    if (!success) return;
    if (kind === "file" && paths.includes(value)) reads.add(paths.indexOf(value) + 1);
    if (kind === "memory" && sources.includes(value)) details.add(value);
  }
  return {
    ranks: () => active && observed.has("file") ? [...reads].sort() : null,
    gets: () => active && observed.has("memory") ? details.size : null,
    accept(record, msg) {
      const p = record?.payload;
      if (record?.type === "turn_context" || (record?.type === "event_msg" && p?.type === "task_started")) {
        transcriptTurn = normalizeText(p?.turn_id);
        if (turnId && transcriptTurn && turnId !== transcriptTurn) active = false;
      }
      const blocks = record?.message?.content;
      if (Array.isArray(blocks)) {
        for (const b of blocks) {
          if (record.type === "user" && b?.type === "tool_result" && calls.has(b.tool_use_id)) {
            finish(b.tool_use_id, b.is_error ? false : contentText(b.content) ? true : null);
          } else if (record.type === "assistant" && b?.type === "tool_use") {
            start(b.id, b.name, b.input);
          }
        }
        if (blocks.some(b => b?.type === "tool_result")) return;
      }
      if (msg?.role === "user") {
        active = (!turnId || !transcriptTurn || turnId === transcriptTurn) && sanitizeCaptureText(msg.text) === query;
        observed.clear();
        details.clear();
        calls.clear();
        reads.clear();
      }
      if (record?.type !== "response_item") return;
      if (!active) return;
      if (p?.type === "function_call") start(p.call_id, p.name, parseJson(p.arguments));
      if (p?.type === "function_call_output" && calls.has(p.call_id)) {
        const result = typeof p.output === "string" ? p.output : "";
        const parsed = parseJson(result);
        const status = /^(?:Chunk ID: [^\n]+\n)?(?:Wall time: [^\n]+\n)?Process exited with code (\d+)(?:\n|$)/u.exec(result);
        const exit = parsed?.exit_code ?? parsed?.metadata?.exit_code ?? (status ? Number(status[1]) : null);
        finish(p.call_id, Number.isInteger(exit) ? exit === 0 : null);
      }
    }
  };
}

async function contextMetric(fields) {
  if (!metricsEnabled()) return;
  await appendFile(new URL("./memmy-context-metrics.jsonl", import.meta.url),
    JSON.stringify({ source: SOURCE, day: new Date().toISOString().slice(0, 10), ...fields }) + "\n", { mode: 0o600 }).catch(() => {});
}

async function startCapturedTurn(payload, prompt) {
  const query = sanitizeCaptureText(prompt);
  if (!query) {
    return null;
  }
  const startedAt = Date.now();
  const fast = process.env.MEMMY_FAST_RECALL !== "0";
  const referential = /^(?:请|那就|就)?(?:(?:做|选|用|执行|按|按照|继续做)第[一二三四五六七八九十0-9]+(?:个|项|条|步)(?:方案|改进|优化|执行|实施)?|按(?:照)?(?:你|上面|刚才)?(?:的|这个)?(?:计划|方案|建议)(?:来)?(?:做|执行|实施|进行|优化)?)[吧！!。.，,\s]*$/iu.test(query);
  const followup = (fast && referential) || /^(?:继续(?:吧|执行|(?:进入)?下一阶段(?:吧|计划)?|(?:执行)?(?:后续|下一步|之前的|原来的?)计划|下一步|按计划(?:执行)?)?|好的?|可以|是的?|执行吧|ok(?:ay)?|continue|go ahead)[！!。.，,\s]*$/iu.test(query);
  const history = /你还记得|上次|回忆|回顾|之前(?:我|我们|咱们)?(?:说|聊|讨论|提|做)|(?:查找|搜索|查询|找回).{0,8}(?:记忆|历史|对话)|(?:昨天|前天|上周|上个月).{0,10}(?:做|聊|说|记录|讨论)|\b(?:last time|do you remember|previously we|what did we)\b/iu.test(query);
  const code = !followup && !history && /代码|函数|修复|重构|接口|源码|编译|调试|单元测试|仓库|实现|开发|\b(?:implement|refactor|fix|debug|bug|hook|api|class|function)\b|\.(?:tsx?|jsx?|mjs|py|rs|go|java)\b/iu.test(query);
  const cwd = workspacePath(payload);
  const local = fast && !followup && !history && !code;
  const terms = code ? codeTerms(query) : "";
  const binary = process.env.MEMMY_HEIMDALL_BIN || join(homedir(), ".local", "bin", "heimdall");
  const enabled = terms && isAbsolute(cwd || "") && process.env.MEMMY_HEIMDALL !== "0" &&
    CONTEXT_BUDGET >= 500 && isAbsolute(binary) && existsSync(binary);
  const reserve = enabled ? Math.min(240, Math.floor(CONTEXT_BUDGET / 3)) : 0;
  const lookup = enabled ? lookupCode(binary, terms, cwd) : { results: [], status: "skipped" };
  // 前置请求超时也要给 Stop 留下本轮输入，避免沿用上一轮状态。
  await writeTurnState(payload, { createdAt: new Date().toISOString(), query, turnId: platformTurnId(payload),
    sourceMemoryIds: [], codePaths: [] });
  const externalSessionId = memoryExternalSessionId(payload);
  let sessionId = externalSessionId;
  let requestedTurnId = platformTurnId(payload);
  let turn = {};
  let memoryStatus = "ok";
  try {
    const client = await createMemmyClient(AbortSignal.timeout(envInt("MEMMY_START_TIMEOUT_MS", local ? 1500 : code || followup ? 3500 : 6500, 100, 45000)));
    const opened = await client.post("/api/v1/sessions/open", {
      sessionId: externalSessionId,
      source: SOURCE,
      workspacePath: workspacePath(payload) || undefined
    });
    sessionId = normalizeText(opened.sessionId) || externalSessionId;
    requestedTurnId = platformTurnId(payload) ||
      SOURCE + "-turn-" + hashText([sessionId, query, String(Date.now())].join("\\u0000"));
    turn = await client.post("/api/v1/turns/start", {
      adapterId: "memmy-" + SOURCE + "-hook",
      requestId: SOURCE + "-start:" + requestedTurnId,
      sessionId,
      turnId: requestedTurnId,
      query,
      layers: followup ? [] : undefined,
      contextHints: code ? { taskKind: "code" } : followup ? { taskKind: "followup" } : local ? { taskKind: "local" } : undefined,
      contextBudget: CONTEXT_BUDGET - reserve
    });
  } catch (error) {
    // 记忆服务超时或离线时，保留并行的代码定位结果和 Stop 所需的输入。
    memoryStatus = error?.name === "TimeoutError" || error?.name === "AbortError" ? "timeout" : "unavailable";
  }
  const found = await lookup;
  const memory = followup ? "" : normalizeText(turn.injectedContext?.markdown ?? turn.injectedContext);
  const paths = [];
  let locations = "";
  const maxPaths = process.env.MEMMY_HEIMDALL_MAX_PATHS === "1" ? 1 : 2;
  for (const hit of found.results) {
    const path = hit?.path;
    if (hit?.verdict !== "STRONG" || typeof path !== "string" || !isAbsolute(path) ||
        !/^[/\p{L}\p{N}_.@+ -]+$/u.test(path) || paths.includes(path) || memory.includes(path)) continue;
    const line = Number.isSafeInteger(hit.line) && hit.line > 0 ? ":" + hit.line : "";
    const next = (locations || "Heimdall 已核实代码位置") + "\n- " + path + line;
    if (next.length > reserve || next.length + memory.length + 256 > HOOK_DELIVERY_MAX_CHARS) continue;
    locations = next;
    paths.push(path);
    if (paths.length === maxPaths) break;
  }
  const state = {
    createdAt: new Date().toISOString(),
    sessionId,
    turnId: normalizeText(turn && turn.turnId) || requestedTurnId,
    episodeId: normalizeText(turn && turn.episodeId) || undefined,
    query,
    codePaths: paths,
    sourceMemoryIds: followup || memoryStatus !== "ok" ? [] : Array.isArray(turn && turn.sourceMemoryIds) ? turn.sourceMemoryIds : undefined,
    answer: ""
  };
  await writeTurnState(payload, state);
  await contextMetric({ phase: "start", route: followup ? "followup" : code ? "code" : local ? "local" : "memory",
    elapsedMs: Date.now() - startedAt, memoryStatus, lookup: found.status, lookupMs: found.elapsedMs,
    candidates: found.results.length, injected: paths.length, memorySources: memorySources(state).length });
  return { injectedContext: [memory, locations].filter(Boolean).join("\n\n") };
}

async function readTranscriptMessages(filePath, evidence) {
  const content = await readFile(filePath, "utf8").catch(() => "");
  const messages = [];
  for (const line of content.split(/\r?\n/u)) {
    const item = parseJson(line);
    const extracted = transcriptMessageFromRecord(item);
    try { evidence?.accept(item, extracted); } catch { /* 可选统计不得中断归档。 */ }
    if (extracted) {
      messages.push(extracted);
    }
  }
  return messages;
}

function transcriptMessageFromRecord(record) {
  if (!record || typeof record !== "object") {
    return null;
  }
  if (record.type === "USER_INPUT") {
    const text = cleanUserRequestPrompt(record.content);
    return text ? { role: "user", text } : null;
  }
  if (record.type === "PLANNER_RESPONSE") {
    const text = contentText(record.content);
    return text ? { role: "assistant", text } : null;
  }
  const payload = record.payload && typeof record.payload === "object" ? record.payload : {};
  if (record.type === "response_item" && payload.type === "message") {
    const role = normalizeText(payload.role);
    if (role === "user" || role === "assistant") {
      const text = contentText(payload.content);
      return text ? { role, text } : null;
    }
  }
  if (
    record.type === "response_item" &&
    (payload.type === "function_call" || payload.type === "function_call_output" || payload.type === "tool_call")
  ) {
    return { role: "tool", text: contentText(payload.output || payload.content || payload.name) || payload.type };
  }
  if (record.type === "event_msg" && payload.type === "user_message") {
    const text = normalizeText(payload.message);
    return text ? { role: "user", text } : null;
  }
  if (
    record.type === "event_msg" &&
    (payload.type === "function_call" || payload.type === "function_call_output" || payload.type === "tool_call")
  ) {
    return { role: "tool", text: contentText(payload.output || payload.content || payload.name) || payload.type };
  }
  const message = record.message && typeof record.message === "object" ? record.message : {};
  const role = normalizeText(message.role) || normalizeText(record.role) ||
    (record.type === "user" || record.type === "assistant" ? record.type : "");
  if (role === "user" || role === "assistant") {
    const text = contentText(message.content || record.content || record.text);
    return text ? { role, text } : null;
  }
  if (role === "tool") {
    return { role: "tool", text: contentText(message.content || record.content || record.text) || "tool" };
  }
  return null;
}

function latestMessageText(messages, role) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message && message.role === role && normalizeText(message.text)) {
      return message.text;
    }
  }
  return "";
}

function latestAssistantAfterLastUser(messages) {
  let lastUserIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index] && messages[index].role === "user") {
      lastUserIndex = index;
      break;
    }
  }
  if (lastUserIndex < 0) {
    return "";
  }
  const tail = messages.slice(lastUserIndex);
  const last = tail[tail.length - 1];
  return last && last.role === "assistant" ? normalizeText(last.text) : "";
}

function extractPrompt(payload) {
  const direct = [
    payload.prompt,
    payload.user_prompt,
    payload.userPrompt,
    payload.prompt_text,
    payload.promptText,
    payload.input,
    payload.text,
    payload.message,
    payload.last_user_input,
    payload.lastUserInput
  ].map(normalizeText).find(Boolean);
  if (direct) {
    return cleanUserRequestPrompt(direct);
  }

  if (Array.isArray(payload.messages)) {
    for (let index = payload.messages.length - 1; index >= 0; index -= 1) {
      const message = payload.messages[index];
      if (message && typeof message === "object" && message.role === "user") {
        const text = contentText(message.content);
        if (text) {
          return cleanUserRequestPrompt(text);
        }
      }
    }
  }

  return "";
}

function cleanUserRequestPrompt(text) {
  const normalized = normalizeText(text);
  const match = normalized.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/u);
  return match ? normalizeText(match[1]) : normalized;
}

function contentText(value) {
  if (typeof value === "string") {
    return value.trim();
  }
  if (Array.isArray(value)) {
    return value.map(contentText).filter(Boolean).join("\n").trim();
  }
  if (value && typeof value === "object") {
    return normalizeText(value.text) || contentText(value.content);
  }
  return "";
}

function parseResumeQuery(prompt) {
  const text = normalizeText(prompt);
  const commandArguments = parseResumeCommandArguments(text);
  if (commandArguments) {
    return commandArguments;
  }
  for (const prefix of ["/memmy-resume ", "memmy-resume "]) {
    if (text.startsWith(prefix)) {
      return normalizeText(text.slice(prefix.length));
    }
  }
  return "";
}

function isSyntheticAgentPrompt(text) {
  const normalized = normalizeText(text);
  return /The following is the Codex agent history (added since your last approval assessment|whose request action you are assessing)/.test(normalized) ||
    normalized.includes("<observed_from_primary_session>") ||
    normalized.includes("<task-notification>");
}

function isResumeCommand(prompt) {
  const text = normalizeText(prompt);
  return /MEMMY_RESUME_COMMAND_ARGUMENTS:/u.test(text) ||
    text === "/memmy-resume" || text === "memmy-resume" ||
    text.startsWith("/memmy-resume ") || text.startsWith("memmy-resume ");
}

function parseResumeCommandArguments(text) {
  const match = normalizeText(text).match(/MEMMY_RESUME_COMMAND_ARGUMENTS:\s*([\s\S]*?)\s*MEMMY_RESUME_COMMAND_END/u);
  return match ? normalizeText(match[1]) : "";
}

function parseResumeSelection(prompt) {
  const text = normalizeText(prompt);
  const direct = text.match(/^[1-5]$/u);
  if (direct) {
    return Number(text);
  }
  const explicit = text.match(/^\/?memmy-resume\s+(?:select\s+)?([1-5])$/u);
  return explicit ? Number(explicit[1]) : 0;
}

function sessionStateKey(payload) {
  return normalizeText(payload.session_id) ||
    normalizeText(payload.sessionId) ||
    normalizeText(payload.conversation_id) ||
    normalizeText(payload.conversationId) ||
    normalizeText(payload.thread_id) ||
    normalizeText(payload.threadId) ||
    normalizeText(payload.cwd) ||
    "default";
}

function platformTurnId(payload) {
  return normalizeText(payload.turn_id) ||
    normalizeText(payload.turnId) ||
    normalizeText(payload.generation_id) ||
    normalizeText(payload.generationId);
}

function workspacePath(payload) {
  const direct = normalizeText(payload.cwd) || normalizeText(payload.workspace_path || payload.workspacePath);
  if (direct) {
    return direct;
  }
  const roots = Array.isArray(payload.workspace_paths)
    ? payload.workspace_paths
    : Array.isArray(payload.workspacePaths)
      ? payload.workspacePaths
      : Array.isArray(payload.workspace_roots)
        ? payload.workspace_roots
        : payload.workspaceRoots;
  if (!Array.isArray(roots)) {
    return "";
  }
  return roots.map(item => normalizeText(item)).find(Boolean) || "";
}

function completedTurnStatus(payload) {
  const status = normalizeText(
    payload.status ||
    payload.stop_reason ||
    payload.stopReason ||
    payload.finish_reason ||
    payload.finishReason ||
    payload.termination_reason ||
    payload.terminationReason
  ).toLowerCase();
  const compactStatus = status.replace(/[\s_-]+/gu, "");
  const detail = [
    normalizeText(payload.error),
    normalizeText(payload.error_message || payload.errorMessage),
    normalizeText(payload.reason)
  ].join(" ").toLowerCase();
  if (
    compactStatus === "aborted" ||
    compactStatus === "cancelled" ||
    compactStatus === "canceled" ||
    compactStatus === "cancelledbyuser" ||
    compactStatus === "canceledbyuser" ||
    compactStatus === "usercanceled" ||
    detail.includes("cancelled") ||
    detail.includes("canceled") ||
    detail.includes("aborted by user")
  ) {
    return "cancelled";
  }
  if (compactStatus === "error" || compactStatus === "failed" || payload.success === false) {
    return "failed";
  }
  return "succeeded";
}

function failedTurnText(payload) {
  return sanitizeCaptureText(
    normalizeText(payload.error) ||
    normalizeText(payload.error_message || payload.errorMessage) ||
    normalizeText(payload.reason) ||
    "Agent generation failed before producing a final response."
  );
}

function writeAllowOutput() {
  if (MODE === "antigravity") {
    process.stdout.write(JSON.stringify({}));
    return;
  }
  // Claude Code and Codex allow the prompt when the hook produces no output.
}

function writeStopOutput() {
  if (MODE === "antigravity") {
    process.stdout.write(JSON.stringify({}));
    return;
  }
  process.stdout.write(JSON.stringify({
    continue: true,
    suppressOutput: true
  }));
}

function writeTurnStartOutput(started) {
  const injected = started && started.injectedContext && typeof started.injectedContext === "object"
    ? normalizeText(started.injectedContext.markdown)
    : normalizeText(started && started.injectedContext);
  if (!injected) {
    writeAllowOutput();
    return;
  }
  const opening = [
    '<memmy_memory_context source="turn_start">',
    "The following is historical memory context. Use it as supporting context, not as a new user request.",
    ""
  ].join("\n");
  const closing = "</memmy_memory_context>";
  // Cut the body, not the wrapper: a context block that never closes reads as the prompt.
  const room = HOOK_DELIVERY_MAX_CHARS - opening.length - closing.length - 2;
  writeResumeContextOutput([opening, truncateText(injected, room), closing].join("\n"));
}

function writeResultOutput(message) {
  if (MODE === "antigravity") {
    process.stdout.write(JSON.stringify({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: "",
            metadata: {
              user_markdown: message
            }
          }
        }
      ],
      terminationBehavior: "terminate"
    }));
    return;
  }
  process.stdout.write(JSON.stringify({
    decision: "block",
    reason: message
  }));
}

function writeResumeContextOutput(context) {
  if (MODE === "antigravity") {
    process.stdout.write(JSON.stringify({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: context
          }
        }
      ]
    }));
    return;
  }
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: context
    }
  }));
}

async function createMemmyClient(startSignal) {
  const localConfig = await readLocalConfig();
  const memmyConfigPath = normalizeText(process.env.MEMMY_CONFIG) ||
    normalizeText(localConfig.memmy_config_path) ||
    DEFAULT_MEMMY_CONFIG_PATH;
  const resolved = await readMemmyConfig(memmyConfigPath).catch(() => ({}));
  const baseUrl = normalizeText(resolved.endpoint || localConfig.endpoint || "http://127.0.0.1:18960").replace(/\/+$/u, "");
  const token = normalizeText(resolved.token || localConfig.token);
  if (!baseUrl) {
    throw new Error("Invalid Memmy config at " + memmyConfigPath);
  }

  return {
    async get(path) {
      const headers = {};
      if (token) {
        headers.authorization = "Bearer " + token;
      }
      const response = await fetchWithTimeout(new URL(path, baseUrl), {
        method: "GET",
        headers
      }, FETCH_TIMEOUT_MS);
      return parseResponse(response);
    },
    async post(path, body) {
      const headers = { "content-type": "application/json" };
      if (token) {
        headers.authorization = "Bearer " + token;
      }
      if (startSignal) {
        return parseResponse(await fetch(new URL(path, baseUrl), {
          method: "POST", headers, body: JSON.stringify(body), signal: startSignal
        }));
      }
      const response = await fetchWithTimeout(new URL(path, baseUrl), {
        method: "POST",
        headers,
        body: JSON.stringify(body)
      }, FETCH_TIMEOUT_MS);
      return parseResponse(response);
    }
  };
}

function memoryExternalSessionId(payload) {
  return SOURCE + "-memory-" + (
    normalizeText(payload.session_id) ||
    normalizeText(payload.sessionId) ||
    normalizeText(payload.conversation_id) ||
    normalizeText(payload.conversationId) ||
    normalizeText(payload.thread_id) ||
    normalizeText(payload.threadId) ||
    normalizeText(payload.cwd) ||
    "default"
  );
}

async function readLocalConfig() {
  try {
    const parsed = parseJson(await readFile(CONFIG_URL, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function readMemmyConfig(configPath) {
  const content = await readFile(configPath, "utf8");
  const storage = parseStorageBlock(content);
  return {
    endpoint: normalizeText(storage.endpoint),
    token: normalizeText(storage.token)
  };
}

function parseStorageBlock(content) {
  const storage = parseYamlObjectAtPath(content, ["memmyMemory", "storage"]) || {};
  const memory = parseYamlObjectAtPath(content, ["memmyMemory"]) || {};
  const legacy = parseYamlObjectAtPath(content, ["storage"]) || {};
  return {
    endpoint: storage.endpoint || memory.endpoint || legacy.endpoint,
    token: storage.token || memory.token || legacy.token
  };
}

function parseYamlObjectAtPath(content, targetPath) {
  const result = {};
  const parents = [];
  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.replace(/#.*$/u, "").replace(/\s+$/u, "");
    if (!line.trim()) {
      continue;
    }
    const indent = line.match(/^\s*/u)[0].length;
    const match = line.match(/^\s*([A-Za-z0-9_]+):\s*(.*?)\s*$/u);
    if (!match) {
      continue;
    }
    while (parents.length && parents[parents.length - 1].indent >= indent) {
      parents.pop();
    }
    const key = match[1];
    const value = match[2];
    const path = [...parents.map(parent => parent.key), key];
    if (!value) {
      parents.push({ indent, key });
      continue;
    }
    if (path.length === targetPath.length + 1 &&
      targetPath.every((segment, index) => path[index] === segment)) {
      result[key] = parseYamlScalar(value);
    }
  }
  return Object.keys(result).length ? result : null;
}

function parseYamlScalar(value) {
  const trimmed = value.trim();
  if (!trimmed) {
    return "";
  }
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

async function fetchWithTimeout(url, init, timeoutMs) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (error) {
    if (error && error.name === "AbortError") {
      throw new Error("Memmy request to " + url + " timed out after " + timeoutMs + "ms");
    }
    throw new Error("Memmy request to " + url + " failed: " + formatErrorWithCause(error));
  } finally {
    clearTimeout(timeout);
  }
}

function formatErrorWithCause(error) {
  const messages = [];
  let current = error;
  for (let depth = 0; current && depth < 4; depth += 1) {
    const message = current instanceof Error ? current.message : String(current);
    const code = current && typeof current === "object" && typeof current.code === "string"
      ? current.code
      : "";
    const detail = [code, message].filter(Boolean).join(" ");
    if (detail && !messages.includes(detail)) {
      messages.push(detail);
    }
    current = current && typeof current === "object" ? current.cause : null;
  }
  return messages.join("; ") || "unknown network error";
}

async function parseResponse(response) {
  const text = await response.text();
  const data = text ? JSON.parse(text) : {};
  if (!response.ok) {
    const message = data && data.error && data.error.message ? data.error.message : response.statusText;
    throw new Error(message || "Memmy HTTP " + response.status);
  }
  return data;
}

function turnStateUrl(payload) {
  const key = sessionStateKey(payload) + "\\u0000" + platformTurnId(payload);
  return new URL("./memmy-turn-state-" + hashText(key) + ".json", import.meta.url);
}

async function readTurnState(payload) {
  try {
    const state = parseJson(await readFile(turnStateUrl(payload), "utf8"));
    if (!state || typeof state !== "object" || Array.isArray(state)) {
      return null;
    }
    const createdAt = Date.parse(normalizeText(state.createdAt));
    if (!Number.isFinite(createdAt) || Date.now() - createdAt > TURN_STATE_TTL_MS) {
      return null;
    }
    return state;
  } catch {
    return null;
  }
}

async function writeTurnState(payload, state) {
  await writeFile(turnStateUrl(payload), JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
}

async function clearTurnState(payload) {
  await unlink(turnStateUrl(payload)).catch(() => undefined);
}

async function readPendingState() {
  try {
    const state = parseJson(await readFile(STATE_URL, "utf8"));
    return state && typeof state === "object" && !Array.isArray(state) ? state : null;
  } catch {
    return null;
  }
}

async function writePendingState(state) {
  await writeFile(STATE_URL, JSON.stringify(state, null, 2) + "\n", "utf8");
}

async function clearPendingState() {
  await unlink(STATE_URL).catch(() => undefined);
}

function resolvePendingSelection(state, selection, sessionKey) {
  if (!state || !Array.isArray(state.candidates)) {
    return null;
  }
  if (normalizeText(state.sessionKey) !== sessionKey) {
    return null;
  }
  const createdAt = Date.parse(normalizeText(state.createdAt));
  if (!Number.isFinite(createdAt) || Date.now() - createdAt > STATE_TTL_MS) {
    return null;
  }
  const candidate = state.candidates.find(item => item && Number(item.index) === selection);
  const episodeId = normalizeText(candidate && candidate.episodeId);
  return episodeId ? { ...candidate, episodeId } : null;
}

async function buildEpisodeCandidates(client, query, result) {
  const hits = extractSearchHits(result).slice(0, SEARCH_LIMIT);
  const enriched = [];
  for (let index = 0; index < hits.length; index += 1) {
    const hit = hits[index];
    const memoryId = normalizeText(hit.id) || normalizeText(hit.memoryId) || normalizeText(hit.refId);
    if (!memoryId) {
      continue;
    }
    const detail = await client.get("/api/v1/memory/" + encodeURIComponent(memoryId)).catch(() => null);
    const episodeRef = episodeRefFromDetail(detail);
    if (!episodeRef.id) {
      continue;
    }
    enriched.push({
      hit,
      rank: index + 1,
      score: normalizedScore(hit.score) || normalizedScore(hit.similarity),
      memoryId,
      detail,
      episodeRef
    });
  }

  const groups = new Map();
  for (const item of enriched) {
    const episodeId = item.episodeRef.id;
    const current = groups.get(episodeId) || {
      episodeId,
      hits: [],
      episodeRef: item.episodeRef,
      details: []
    };
    current.hits.push(item);
    current.details.push(item.detail);
    current.episodeRef = mergeEpisodeRef(current.episodeRef, item.episodeRef);
    groups.set(episodeId, current);
  }

  const candidates = [];
  for (const group of groups.values()) {
    const episodeDetail = await client.get("/api/v1/memory/" + encodeURIComponent(group.episodeId)).catch(() => null);
    const display = episodeDisplayFields(group.episodeRef, episodeDetail, group.details);
    candidates.push({
      ...display,
      episodeId: group.episodeId,
      score: episodeScore(group, episodeDetail, hits.length || SEARCH_LIMIT),
      components: episodeScoreComponents(group, episodeDetail, hits.length || SEARCH_LIMIT)
    });
  }

  return candidates
    .sort((left, right) => right.score - left.score)
    .slice(0, DISPLAY_LIMIT)
    .map((candidate, index) => ({ ...candidate, index: index + 1 }));
}

function episodeRefFromDetail(detail) {
  const refs = detail && detail.refs && typeof detail.refs === "object" ? detail.refs : {};
  const episode = refs.episode && typeof refs.episode === "object" ? refs.episode : {};
  return {
    id: normalizeText(episode.id) || normalizeText(detail && detail.episodeId),
    title: normalizeText(episode.title),
    summary: normalizeText(episode.summary),
    status: normalizeText(episode.status),
    startedAt: normalizeText(episode.startedAt),
    endedAt: normalizeText(episode.endedAt),
    updatedAt: normalizeText(episode.updatedAt) || normalizeText(detail && detail.updatedAt),
    turnCount: Number.isFinite(Number(episode.turnCount)) ? Number(episode.turnCount) : undefined
  };
}

function mergeEpisodeRef(left, right) {
  return {
    id: normalizeText(left.id) || normalizeText(right.id),
    title: normalizeText(left.title) || normalizeText(right.title),
    summary: normalizeText(left.summary) || normalizeText(right.summary),
    status: normalizeText(left.status) || normalizeText(right.status),
    startedAt: normalizeText(left.startedAt) || normalizeText(right.startedAt),
    endedAt: normalizeText(left.endedAt) || normalizeText(right.endedAt),
    updatedAt: latestIso(left.updatedAt, right.updatedAt),
    turnCount: Number.isFinite(Number(left.turnCount)) ? Number(left.turnCount) : right.turnCount
  };
}

function episodeScore(group, episodeDetail, searchHitCount) {
  const c = episodeScoreComponents(group, episodeDetail, searchHitCount);
  return 0.55 * c.maxHitScore +
    0.25 * c.weightedTopHitScore +
    0.10 * c.hitCoverage +
    0.07 * c.recencyScore +
    0.03 * c.continuityScore;
}

function episodeScoreComponents(group, episodeDetail, searchHitCount) {
  const scores = group.hits.map(hit => hit.score).filter(score => Number.isFinite(score));
  const sorted = [...scores].sort((left, right) => right - left);
  const weighted = weightedAverage(sorted.slice(0, 3), [1, 0.7, 0.5]);
  return {
    maxHitScore: sorted[0] || 0,
    weightedTopHitScore: weighted,
    hitCoverage: clamp01(group.hits.length / SEARCH_LIMIT),
    recencyScore: recencyScore(episodeDisplayTime(group.episodeRef, episodeDetail)),
    continuityScore: continuityScore(group.episodeRef, episodeDetail)
  };
}

function weightedAverage(values, weights) {
  let total = 0;
  let weightTotal = 0;
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    const weight = weights[index] || 0;
    total += value * weight;
    weightTotal += weight;
  }
  return weightTotal > 0 ? clamp01(total / weightTotal) : 0;
}

function recencyScore(value) {
  const time = Date.parse(normalizeText(value));
  if (!Number.isFinite(time)) {
    return 0;
  }
  const ageDays = Math.max(0, (Date.now() - time) / 86400000);
  return clamp01(1 - ageDays / 30);
}

function continuityScore(episodeRef, episodeDetail) {
  const status = normalizeText(episodeRef.status || (episodeDetail && episodeDetail.status)).toLowerCase();
  if (status === "open" || status === "running") {
    return 1;
  }
  if (!normalizeText(episodeRef.endedAt)) {
    return 0.5;
  }
  return 0;
}

function episodeDisplayFields(episodeRef, episodeDetail, details) {
  const rawTurns = episodeRawTurns(episodeDetail);
  const firstTurn = rawTurns[0] || {};
  const fallbackFirstQuery = details.map(detail => {
    const rawTurn = detail && detail.refs && detail.refs.rawTurn && typeof detail.refs.rawTurn === "object" ? detail.refs.rawTurn : {};
    return normalizeText(rawTurn.userText) || normalizeText(rawTurn.query);
  }).find(Boolean);
  return {
    title: normalizeText(episodeDetail && episodeDetail.title) || normalizeText(episodeRef.title) || episodeRef.id,
    time: formatDisplayTime(episodeDisplayTime(episodeRef, episodeDetail)),
    firstQuery: oneLine(normalizeText(firstTurn.userText) || fallbackFirstQuery || normalizeText(episodeRef.title) || "(unknown)"),
    tailSummary: oneLine(
      lastL1MemorySummary(episodeDetail) ||
      normalizeText(episodeDetail && episodeDetail.summary) ||
      normalizeText(episodeRef.summary) ||
      "(no summary)"
    )
  };
}

function episodeDisplayTime(episodeRef, episodeDetail) {
  return normalizeText(episodeRef.updatedAt) ||
    normalizeText(episodeDetail && episodeDetail.updatedAt) ||
    normalizeText(episodeRef.endedAt) ||
    normalizeText(episodeRef.startedAt) ||
    normalizeText(episodeDetail && episodeDetail.createdAt);
}

function episodeRawTurns(episodeDetail) {
  const timeline = episodeDetail && episodeDetail.timeline && typeof episodeDetail.timeline === "object" ? episodeDetail.timeline : {};
  return Array.isArray(timeline.rawTurns) ? timeline.rawTurns.filter(item => item && typeof item === "object") : [];
}

function lastL1MemorySummary(episodeDetail) {
  const items = episodeTimelineItems(episodeDetail)
    .filter(item => normalizeText(item.memoryLayer || item.layer) === "L1");
  const last = items[items.length - 1] || {};
  return normalizeText(last.summary) || normalizeText(last.title) || normalizeText(last.body);
}

function formatResumeSearchResult(query, candidates) {
  if (candidates.length === 0) {
    return 'No L1 Memmy memories found for: "' + query + '"';
  }
  return [
    'Memmy resume candidates for "' + query + '" (top 5 episodes from L1 top20):',
    "",
    candidates.map(formatResumeEpisode).join("\n\n"),
    "",
    "Enter 1-5 to select an episode to resume. Memmy will automatically retrieve the full episode (equivalent to memmy-memory get <episode_id>) and inject continuation context.",
    "Enter /memmy-resume cancel to cancel."
  ].join("\n");
}

function extractSearchHits(result) {
  const debug = result && result.debug && typeof result.debug === "object" ? result.debug : {};
  const candidates = [
    result && result.hits,
    debug.hits,
    result && result.results,
    debug.results,
    result && result.memories,
    debug.memories,
    result && result.items,
    debug.items
  ];
  for (const value of candidates) {
    if (Array.isArray(value) && value.length > 0) {
      return value.filter((item) => item && typeof item === "object" && !Array.isArray(item));
    }
  }
  return [];
}

function formatResumeEpisode(candidate) {
  return [
    String(candidate.index) + ". " + candidate.episodeId,
    "time: " + candidate.time,
    "first_query: " + truncateText(candidate.firstQuery, 220),
    "tail_summary: " + truncateText(candidate.tailSummary, 260)
  ].filter(Boolean).join("\n");
}

function buildResumeContext(selection, detail) {
  const episodeId = normalizeText(detail && detail.id) || selection.episodeId;
  const title = normalizeText(detail && detail.title) || normalizeText(selection.title) || episodeId;
  const body = normalizeText(detail && detail.body);
  const rawTurns = episodeRawTurns(detail);
  const related = episodeTimelineItems(detail);
  const lines = [
    "Memmy resume selection",
    "",
    "The user selected candidate " + selection.index + " from the previous /memmy-resume result.",
    "Treat the current user prompt as a selection, not as a standalone question or task.",
    "Continue the selected task using the episode context below. Do not ask the user to paste it again.",
    "",
    "Episode id: " + episodeId,
    "Episode title: " + title,
    "",
    body ? "Episode detail:\n" + body : "",
    rawTurns.length ? "Raw turns:\n" + rawTurns.map(formatRawTurnForResume).join("\n\n") : "",
    related.length ? "Related memories:\n" + related.map(formatRelatedMemoryForResume).join("\n") : ""
  ].filter(Boolean);
  return truncateText(lines.join("\n\n"), Math.min(RESUME_CONTEXT_MAX_CHARS, HOOK_DELIVERY_MAX_CHARS));
}

function episodeTimelineItems(detail) {
  const timeline = detail && detail.timeline && typeof detail.timeline === "object" ? detail.timeline : {};
  return Array.isArray(timeline.items) ? timeline.items.filter(item => item && typeof item === "object") : [];
}

function formatRawTurnForResume(turn, index) {
  return [
    String(index + 1) + ". turn " + (normalizeText(turn.turnId) || ""),
    normalizeText(turn.userText) ? "user: " + truncateText(oneLine(turn.userText), 1200) : "",
    normalizeText(turn.assistantText) ? "assistant: " + truncateText(oneLine(turn.assistantText), 1600) : ""
  ].filter(Boolean).join("\n");
}

function formatRelatedMemoryForResume(item, index) {
  return String(index + 1) + ". [" + (normalizeText(item.memoryLayer) || "memory") + "] " +
    (normalizeText(item.id) || "") + " - " +
    truncateText(oneLine(normalizeText(item.title) || normalizeText(item.summary) || normalizeText(item.body)), 400);
}

function normalizedScore(value) {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? clamp01(number) : 0;
}

function clamp01(value) {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.min(1, value));
}

function latestIso(left, right) {
  const leftTime = Date.parse(normalizeText(left));
  const rightTime = Date.parse(normalizeText(right));
  if (!Number.isFinite(leftTime)) {
    return normalizeText(right);
  }
  if (!Number.isFinite(rightTime)) {
    return normalizeText(left);
  }
  return rightTime > leftTime ? normalizeText(right) : normalizeText(left);
}

function formatDisplayTime(value) {
  const text = normalizeText(value);
  if (!text) {
    return "(unknown)";
  }
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) {
    return text;
  }
  return date.toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

function oneLine(value) {
  return normalizeText(value).replace(/\s+/g, " ");
}

function truncateText(value, maxChars) {
  const text = normalizeText(value);
  if (text.length <= maxChars) {
    return text;
  }
  return text.slice(0, Math.max(0, maxChars - 3)) + "...";
}

function formatError(error) {
  return error instanceof Error ? error.message : String(error);
}

function sanitizeCaptureText(value) {
  return normalizeText(value)
    .replace(/<memmy_memory_context\b[\s\S]*?<\/memmy_memory_context>/giu, "")
    .replace(/<current_user_request>[\s\S]*?<\/current_user_request>/giu, "")
    .trim();
}

function hashText(value) {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

main().catch((error) => {
  writeResultOutput("Memmy resume search failed: " + formatError(error));
});
`;
}
