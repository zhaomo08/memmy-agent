/*
 * Copyright (C) 2025 saymeevetime.cn
 *
 * @author Chester
 * @date 2026-11-19
 * @description Antigravity Target Tests
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync, lstatSync } from "node:fs";
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAntigravitySkillTarget } from "../index.js";
import type { SkillManifest } from "../../types.js";

let tempDir: string | undefined;

afterEach(() => {
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  }
});

describe("antigravity skill target", () => {
  it("installs Memmy bootstrap into GEMINI.md and full content into the Skill directory", async () => {
    const { rootDirectory, manifest } = createFixture();
    const target = createAntigravitySkillTarget({ rootDirectory });

    await target.install(manifest);

    expect(readTargetFile(rootDirectory)).toContain("The `memmy-memory` skill is installed at `skills/memmy-memory/SKILL.md`.");
    const skillFile = readFileSync(join(rootDirectory, "skills", "memmy-memory", "SKILL.md"), "utf8");
    expect(skillFile).toContain("# Memmy");
    const resumeSkillFile = readFileSync(join(rootDirectory, "skills", "memmy-resume", "SKILL.md"), "utf8");
    expect(resumeSkillFile).toContain("name: memmy-resume");
    expect(resumeSkillFile).toContain("--source antigravity");
    await expect(target.isInstalled("antigravity")).resolves.toBe(true);
  });

  it("replaces only the marker block and uninstalls it with the Skill directory", async () => {
    const { rootDirectory, manifest } = createFixture();
    const filePath = join(rootDirectory, "GEMINI.md");
    const target = createAntigravitySkillTarget({ rootDirectory });
    writeFileSync(
      filePath,
      [
        "manual prefix",
        "<!-- memmy:start v=1 -->",
        "old",
        "<!-- memmy:end v=1 -->",
        "manual suffix",
        ""
      ].join("\n"),
      "utf8"
    );

    await target.install(manifest);
    expect(readTargetFile(rootDirectory)).toBe(
      [
        "manual prefix",
        "<!-- memmy:start v=1 -->",
        "# Memmy Memory",
        "",
        "The `memmy-memory` skill is installed at `skills/memmy-memory/SKILL.md`.",
        "Use that skill when prior memory may be relevant to the current request.",
        "<!-- memmy:end v=1 -->",
        "manual suffix",
        ""
      ].join("\n")
    );

    await target.uninstall("antigravity");
    expect(readTargetFile(rootDirectory)).toBe(["manual prefix", "manual suffix", ""].join("\n"));
    expect(existsSync(join(rootDirectory, "skills", "memmy-memory"))).toBe(false);
    expect(existsSync(join(rootDirectory, "skills", "memmy-resume"))).toBe(false);
  });

  it("does not create Antigravity directory when Antigravity is not installed", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-antigravity-missing-"));
    const rootDirectory = join(tempDir, ".gemini", "config");
    const target = createAntigravitySkillTarget({ rootDirectory });
    const manifest = createManifest("antigravity");

    await expect(target.resolveRootDirectory()).resolves.toBeNull();
    await expect(target.isInstalled("antigravity")).resolves.toBe(false);
    await expect(target.install(manifest)).rejects.toThrow("Antigravity is not installed");
    expect(existsSync(rootDirectory)).toBe(false);
  });

  it("installs and uninstalls hooks under memmy key in hooks.json without affecting other hooks", async () => {
    const { rootDirectory, memmyConfigPath } = createFixture();
    const target = createAntigravitySkillTarget({ rootDirectory, memmyConfigPath });
    const unrelatedHook = { type: "command", command: "./lint.sh", timeout: 10 };
    writeFileSync(
      join(rootDirectory, "hooks.json"),
      JSON.stringify({
        otherHook: {
          PreToolUse: [unrelatedHook]
        }
      }, null, 2)
    );

    await target.installPlugin?.("antigravity");

    const config = JSON.parse(readFileSync(join(rootDirectory, "hooks.json"), "utf8")) as {
      otherHook: { PreToolUse: unknown[] };
      memmy: { PreInvocation: Array<{ command: string }>; Stop: Array<{ command: string }> };
    };

    expect(config.otherHook.PreToolUse).toEqual([unrelatedHook]);
    expect(config.memmy.PreInvocation).toHaveLength(1);
    expect(config.memmy.PreInvocation[0]?.command).toContain("memmy-resume-hook.mjs");
    expect(config.memmy.Stop).toHaveLength(1);
    expect(config.memmy.Stop[0]?.command).toContain("memmy-resume-hook.mjs");

    await target.uninstallPlugin?.("antigravity");

    const uninstalledConfig = JSON.parse(readFileSync(join(rootDirectory, "hooks.json"), "utf8")) as Record<string, unknown>;
    expect(uninstalledConfig.otherHook).toBeDefined();
    expect(uninstalledConfig.memmy).toBeUndefined();
  });

  it("preserves shared skill symlinks across install, refresh and disconnect", async () => {
    const { rootDirectory, manifest } = createFixture();
    const shared = join(rootDirectory, "shared-memory");
    mkdirSync(shared);
    writeFileSync(join(shared, "SKILL.md"), "shared skill managed outside Memmy");
    mkdirSync(join(rootDirectory, "skills"));
    symlinkSync(shared, join(rootDirectory, "skills", "memmy-memory"));
    const target = createAntigravitySkillTarget({ rootDirectory });
    await target.install(manifest);
    await target.installPlugin?.("antigravity");
    await target.uninstallPlugin?.("antigravity");
    await target.uninstall("antigravity");
    expect(lstatSync(join(rootDirectory, "skills", "memmy-memory")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(shared, "SKILL.md"), "utf8")).toBe("shared skill managed outside Memmy");
  });

  it("preserves edited skills and sibling assets during refresh and removal", async () => {
    const { rootDirectory, manifest } = createFixture();
    const target = createAntigravitySkillTarget({ rootDirectory });
    await target.install(manifest);
    const path = join(rootDirectory, "skills", "memmy-memory", "SKILL.md");
    writeFileSync(path, "my edited skill");
    writeFileSync(join(rootDirectory, "skills", "memmy-memory", "notes.md"), "my notes");
    await expect(target.install(manifest)).rejects.toThrow("Preserving edited or unmanaged");
    await target.uninstall("antigravity");
    expect(readFileSync(path, "utf8")).toBe("my edited skill");
    expect(readFileSync(join(rootDirectory, "skills", "memmy-memory", "notes.md"), "utf8")).toBe("my notes");
  });

  it("keeps standalone skills byte for byte on plugin-only rollback", async () => {
    const { rootDirectory, manifest } = createFixture();
    const target = createAntigravitySkillTarget({ rootDirectory });
    await target.install(manifest);
    const before = readFileSync(join(rootDirectory, "skills", "memmy-memory", "SKILL.md"), "utf8");
    await target.installPlugin?.("antigravity");
    await target.uninstallPlugin?.("antigravity");
    expect(readFileSync(join(rootDirectory, "skills", "memmy-memory", "SKILL.md"), "utf8")).toBe(before);
    await expect(target.isInstalled("antigravity")).resolves.toBe(true);
  });

  it("rejects invalid hook config before writing hook files", async () => {
    const { rootDirectory } = createFixture();
    writeFileSync(join(rootDirectory, "hooks.json"), "[]");
    const target = createAntigravitySkillTarget({ rootDirectory });
    await expect(target.installPlugin?.("antigravity")).rejects.toThrow("must contain an object");
    expect(existsSync(join(rootDirectory, "hooks"))).toBe(false);
  });

  it("refuses a symlinked hook directory without partially installing skills", async () => {
    const { rootDirectory } = createFixture();
    mkdirSync(join(rootDirectory, "external-hooks"));
    symlinkSync(join(rootDirectory, "external-hooks"), join(rootDirectory, "hooks"));
    const target = createAntigravitySkillTarget({ rootDirectory });
    await expect(target.installPlugin?.("antigravity")).rejects.toThrow("symbolic link");
    expect(existsSync(join(rootDirectory, "skills"))).toBe(false);
    expect(existsSync(join(rootDirectory, "hooks.json"))).toBe(false);
  });

  it("preserves an edited memmy hook entry on refresh and disconnect", async () => {
    const { rootDirectory } = createFixture();
    const target = createAntigravitySkillTarget({ rootDirectory });
    await target.installPlugin?.("antigravity");
    const path = join(rootDirectory, "hooks.json");
    const hooks = JSON.parse(readFileSync(path, "utf8"));
    hooks.memmy.Stop[0].command = "my-custom-hook";
    writeFileSync(path, JSON.stringify(hooks));
    await expect(target.installPlugin?.("antigravity")).rejects.toThrow("Preserving edited or unmanaged Antigravity hooks");
    await target.uninstallPlugin?.("antigravity");
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(hooks);
    expect(existsSync(join(rootDirectory, "hooks", "memmy-resume-hook.mjs"))).toBe(true);
  });

  it("executes PreInvocation and Stop hooks against Memmy service", async () => {
    const { rootDirectory, memmyConfigPath } = createFixture();
    const requests: Array<{ method: string; path: string; body: unknown }> = [];
    const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      }
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      requests.push({
        method: request.method ?? "",
        path: url.pathname,
        body: rawBody ? JSON.parse(rawBody) : {}
      });

      if (request.method === "POST" && url.pathname === "/api/v1/sessions/open") {
        writeJsonResponse(response, 200, { sessionId: "memmy-session-agy-1" });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/v1/turns/start") {
        writeJsonResponse(response, 200, {
          turnId: "turn-agy-1",
          injectedContext: { markdown: "AGY Historical Memory Injected" }
        });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/v1/turns/turn-agy-1/complete") {
        writeJsonResponse(response, 200, { turnId: "turn-agy-1", l1MemoryId: "trace_agy_1" });
        return;
      }
      writeJsonResponse(response, 404, {});
    });
    await listen(server);
    const address = server.address() as AddressInfo;
    writeFileSync(
      memmyConfigPath,
      ["storage:", `  endpoint: "http://127.0.0.1:${address.port}"`, '  token: "test-token"', ""].join("\n"),
      "utf8"
    );
    const target = createAntigravitySkillTarget({ rootDirectory, memmyConfigPath });

    try {
      await target.installPlugin?.("antigravity");
      const hookScriptPath = join(rootDirectory, "hooks", "memmy-resume-hook.mjs");

      // 1. Test PreInvocation
      const start = await runNodeHook(
        hookScriptPath,
        JSON.stringify({
          hookEventName: "PreInvocation",
          conversationId: "agy-conversation-1",
          turnId: "turn-agy-1",
          lastUserInput: "帮我实现一个新功能",
          cwd: "/tmp/agy-workspace"
        })
      );
      expect(start.status).toBe(0);
      const parsedStart = JSON.parse(start.stdout);
      expect(parsedStart).toMatchObject({
        injectSteps: [
          {
            systemMessage: {
              systemMessage: expect.stringContaining("AGY Historical Memory Injected")
            }
          }
        ]
      });

      const repeated = await runNodeHook(hookScriptPath, JSON.stringify({
        hookEventName: "PreInvocation", conversationId: "agy-conversation-1",
        turnId: "turn-agy-1", invocationNum: 1, lastUserInput: "帮我实现一个新功能"
      }));
      expect(JSON.parse(repeated.stdout)).toEqual({});
      const intermediate = await runNodeHook(hookScriptPath, JSON.stringify({
        hookEventName: "Stop", conversationId: "agy-conversation-1",
        turnId: "turn-agy-1", fullyIdle: false, terminationReason: "TOOL_CALL",
        lastAssistantMessage: "working"
      }));
      expect(JSON.parse(intermediate.stdout)).toEqual({});
      expect(requests).toHaveLength(2);

      // 2. Test Stop
      const stop = await runNodeHook(
        hookScriptPath,
        JSON.stringify({
          hookEventName: "Stop",
          conversationId: "agy-conversation-1",
          turnId: "turn-agy-1",
          cwd: "/tmp/agy-workspace",
          terminationReason: "NO_TOOL_CALL",
          lastAssistantMessage: "已经完成该功能实现"
        })
      );
      expect(stop.status).toBe(0);
      expect(JSON.parse(stop.stdout)).toEqual({});

      expect(requests.map((item) => item.path)).toEqual([
        "/api/v1/sessions/open",
        "/api/v1/turns/start",
        "/api/v1/sessions/open",
        "/api/v1/turns/turn-agy-1/complete"
      ]);
      expect(requests[0]?.body).toMatchObject({
        sessionId: "antigravity-memory-agy-conversation-1",
        source: "antigravity",
        workspacePath: "/tmp/agy-workspace"
      });
      expect(requests[1]?.body).toMatchObject({
        adapterId: "memmy-antigravity-hook",
        sessionId: "memmy-session-agy-1",
        turnId: "turn-agy-1",
        query: "帮我实现一个新功能"
      });
      expect(requests[3]?.body).toMatchObject({
        adapterId: "memmy-antigravity-hook",
        sessionId: "memmy-session-agy-1",
        query: "帮我实现一个新功能",
        answer: "已经完成该功能实现",
        status: "succeeded",
        source: "antigravity"
      });
    } finally {
      await close(server);
    }
  });

  it("handles /memmy-resume in PreInvocation with terminationBehavior terminate", async () => {
    const { rootDirectory, memmyConfigPath } = createFixture();
    writeFileSync(
      memmyConfigPath,
      ["storage:", '  endpoint: "http://127.0.0.1:18960"', '  token: "test-token"', ""].join("\n"),
      "utf8"
    );
    const target = createAntigravitySkillTarget({ rootDirectory, memmyConfigPath });
    await target.installPlugin?.("antigravity");
    const hookScriptPath = join(rootDirectory, "hooks", "memmy-resume-hook.mjs");

    const resumeUsage = await runNodeHook(
      hookScriptPath,
      JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "agy-conversation-1",
        lastUserInput: "/memmy-resume",
        cwd: "/tmp/agy-workspace"
      })
    );
    expect(resumeUsage.status).toBe(0);
    const parsedUsage = JSON.parse(resumeUsage.stdout);
    expect(parsedUsage).toMatchObject({
      injectSteps: [
        {
          systemMessage: {
            metadata: {
              user_markdown: "Usage: /memmy-resume <query>"
            }
          }
        }
      ],
      terminationBehavior: "terminate"
    });
  });
});

function createFixture(): { rootDirectory: string; memmyConfigPath: string; manifest: SkillManifest } {
  tempDir = mkdtempSync(join(tmpdir(), "memmy-antigravity-skill-"));
  const memmyConfigPath = join(tempDir, "memmy-config.yaml");
  return {
    rootDirectory: tempDir,
    memmyConfigPath,
    manifest: createManifest("antigravity")
  };
}

function createManifest(targetId: string): SkillManifest {
  return {
    targetId,
    marker: "<!-- memmy:start v=1 -->",
    content: ["# Memmy", "", "Call memmy-memory search when context is needed."].join("\n")
  };
}

function readTargetFile(rootDirectory: string): string {
  return readFileSync(join(rootDirectory, "GEMINI.md"), "utf8");
}

function writeJsonResponse(response: ServerResponse, statusCode: number, payload: unknown): void {
  response.writeHead(statusCode, { "content-type": "application/json" });
  response.end(JSON.stringify(payload));
}

function listen(server: ReturnType<typeof createServer>): Promise<void> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
}

function close(server: ReturnType<typeof createServer>): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function runNodeHook(hookScriptPath: string, stdin: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hookScriptPath], {
      env: {
        ...process.env,
        NODE_NO_WARNINGS: "1"
      }
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (status) => {
      resolve({ status, stdout, stderr });
    });
    child.stdin.end(stdin, "utf8");
  });
}
