import { afterEach, describe, expect, it } from "vitest";
import {
  resolveAntigravityBrainDirectory,
  resolveAntigravityConfigDirectory,
  resolveAntigravityHomeDirectory,
  resolveClaudeCodeHomeDirectory,
  resolveClaudeCodeProjectsDirectory,
  resolveCodexHomeDirectory,
  resolveCodexSessionsDirectory
} from "../../agent-paths.js";

const ENVIRONMENT_VARIABLES = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "ANTIGRAVITY_CONFIG_DIR", "ANTIGRAVITY_HOME"] as const;
const originalEnvironment = new Map(ENVIRONMENT_VARIABLES.map((key) => [key, process.env[key]]));

afterEach(() => {
  for (const [key, value] of originalEnvironment) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("agent paths", () => {
  it("honors Claude Code, Codex, and Antigravity configured home directories", () => {
    process.env.CLAUDE_CONFIG_DIR = "/tmp/claude-home";
    process.env.CODEX_HOME = "/tmp/codex-home";
    process.env.ANTIGRAVITY_CONFIG_DIR = "/tmp/antigravity-config";
    process.env.ANTIGRAVITY_HOME = "/tmp/antigravity-home";

    expect(resolveClaudeCodeHomeDirectory()).toBe("/tmp/claude-home");
    expect(resolveCodexHomeDirectory()).toBe("/tmp/codex-home");
    expect(resolveAntigravityConfigDirectory()).toBe("/tmp/antigravity-config");
    expect(resolveAntigravityHomeDirectory()).toBe("/tmp/antigravity-home");
  });

  it.each([
    {
      platform: "darwin" as const,
      homeDirectory: "/Users/alice",
      claudeCode: "/Users/alice/.claude/projects",
      codex: "/Users/alice/.codex/sessions",
      antigravityConfig: "/Users/alice/.gemini/config",
      antigravityBrain: "/Users/alice/.gemini/antigravity-cli/brain"
    },
    {
      platform: "win32" as const,
      homeDirectory: "C:\\Users\\alice",
      claudeCode: "C:\\Users\\alice\\.claude\\projects",
      codex: "C:\\Users\\alice\\.codex\\sessions",
      antigravityConfig: "C:\\Users\\alice\\.gemini\\config",
      antigravityBrain: "C:\\Users\\alice\\.gemini\\antigravity-cli\\brain"
    }
  ])("resolves the supported Agent source paths on $platform", ({ platform, homeDirectory, claudeCode, codex, antigravityConfig, antigravityBrain }) => {
    const options = { platform, homeDirectory, environment: {} };
    expect(resolveClaudeCodeProjectsDirectory(options)).toBe(claudeCode);
    expect(resolveCodexSessionsDirectory(options)).toBe(codex);
    expect(resolveAntigravityConfigDirectory(options)).toBe(antigravityConfig);
    expect(resolveAntigravityBrainDirectory(options)).toBe(antigravityBrain);
  });
});
