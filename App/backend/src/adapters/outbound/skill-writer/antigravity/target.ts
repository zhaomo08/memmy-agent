/*
 * Copyright (C) 2025 saymeevetime.cn
 *
 * @author Chester
 * @date 2026-11-19
 * @description Google Antigravity Skill Target for Memmy
 */

import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { resolveAntigravityConfigDirectory } from "../../agent-paths.js";
import { createNodeHookCommand } from "../hook-command.js";
import { readMemmyMemoryServiceConfig } from "../memmy-runtime-config.js";
import { manageAntigravityFiles } from "./managed-files.js";
import { renderMemmyPluginSkillManifest } from "../templates/memmy-plugin.js";
import { renderMemmyResumeHookScript } from "../templates/memmy-resume-hook.js";
import { renderMemmyResumeSkillFile, renderMemmySkillDirectoryFiles, renderMemmySkillBootstrapManifest } from "../templates/memmy-skill-directory.js";
import type { SkillManifest, SkillTarget } from "../types.js";

const ANTIGRAVITY_TARGET_ID = "antigravity";
const ANTIGRAVITY_DISPLAY_NAME = "Antigravity";
const TARGET_FILE_NAME = "GEMINI.md";
const HOOKS_FILE_NAME = "hooks.json";
const HOOK_DIRECTORY_NAME = "hooks";
const HOOK_SCRIPT_FILE_NAME = "memmy-resume-hook.mjs";
const HOOK_CONFIG_FILE_NAME = "memmy-memory-config.json";
const HOOK_TIMEOUT_SECONDS = 60;
const START_MARKER = "<!-- memmy:start v=1 -->";
const END_MARKER = "<!-- memmy:end v=1 -->";

export interface CreateAntigravitySkillTargetDeps {
  /** Root directory. */
  rootDirectory?: string;
  /** Memmy config path. */
  memmyConfigPath?: string;
}

/** Creates Antigravity skill target. */
export function createAntigravitySkillTarget(deps: CreateAntigravitySkillTargetDeps = {}): SkillTarget {
  const rootDirectory = deps.rootDirectory ?? resolveAntigravityConfigDirectory();
  const memmyConfigPath = deps.memmyConfigPath ?? join(homedir(), ".memmy", "config.yaml");

  return {
    targetId: ANTIGRAVITY_TARGET_ID,
    displayName: ANTIGRAVITY_DISPLAY_NAME,
    agentInstructionsFileName: TARGET_FILE_NAME,

    async resolveRootDirectory() {
      return resolveExistingDirectory(rootDirectory);
    },

    async install(manifest) {
      const root = await this.resolveRootDirectory();
      if (!root) {
        throw new Error("Antigravity is not installed or its directory is unavailable");
      }

      const filePath = join(root, TARGET_FILE_NAME);
      const existing = await readTextFile(filePath);
      await manageAntigravityFiles(root, skillFiles(manifest), "install");
      await writeFileAtomically(filePath, upsertMarkerBlock(existing, renderMemmySkillBootstrapManifest(manifest)));
    },

    async uninstall(_targetId) {
      const root = await this.resolveRootDirectory();
      if (!root) {
        return;
      }

      const filePath = join(root, TARGET_FILE_NAME);
      const existing = await readTextFile(filePath);
      await writeFileAtomically(filePath, removeMarkerBlock(existing));
      await manageAntigravityFiles(root, skillFiles(renderMemmyPluginSkillManifest(ANTIGRAVITY_TARGET_ID)), "remove");
    },

    async isInstalled(_targetId) {
      const root = await this.resolveRootDirectory();
      if (!root) {
        return false;
      }

      return (await readTextFile(join(root, TARGET_FILE_NAME))).includes(START_MARKER);
    },

    async installPlugin(_targetId) {
      const root = await this.resolveRootDirectory();
      if (!root) {
        throw new Error("Antigravity is not installed or its directory is unavailable");
      }

      const hookScriptPath = join(root, HOOK_DIRECTORY_NAME, HOOK_SCRIPT_FILE_NAME);
      // Validate hook configuration before changing any generated files.
      const hookCommand = createNodeHookCommand(hookScriptPath);
      assertManagedHooks(await readJsonConfig(join(root, HOOKS_FILE_NAME)), hookCommand);
      await manageAntigravityFiles(root, {
        ...skillFiles(renderMemmyPluginSkillManifest(_targetId)),
        [`${HOOK_DIRECTORY_NAME}/${HOOK_CONFIG_FILE_NAME}`]: `${JSON.stringify({ memmy_config_path: memmyConfigPath, ...(await readMemmyMemoryServiceConfig(memmyConfigPath)) }, null, 2)}\n`,
        [`${HOOK_DIRECTORY_NAME}/${HOOK_SCRIPT_FILE_NAME}`]: renderMemmyResumeHookScript({ source: ANTIGRAVITY_TARGET_ID, mode: "antigravity" })
      }, "install", LEGACY_HOOK_HASHES, true);
      const hooksFilePath = join(root, HOOKS_FILE_NAME);
      await upsertAntigravityHookConfig(hooksFilePath, hookCommand);

      const manifest = renderMemmyPluginSkillManifest(_targetId);
      const filePath = join(root, TARGET_FILE_NAME);
      await writeFileAtomically(
        filePath,
        upsertMarkerBlock(await readTextFile(filePath), renderMemmySkillBootstrapManifest(manifest))
      );
    },

    async uninstallPlugin(_targetId) {
      const root = await this.resolveRootDirectory();
      if (!root) {
        return;
      }

      const removed = await removeAntigravityHookConfig(join(root, HOOKS_FILE_NAME), createNodeHookCommand(join(root, HOOK_DIRECTORY_NAME, HOOK_SCRIPT_FILE_NAME)));
      if (!removed) return;
      await manageAntigravityFiles(root, {
        [`${HOOK_DIRECTORY_NAME}/${HOOK_SCRIPT_FILE_NAME}`]: renderMemmyResumeHookScript({ source: ANTIGRAVITY_TARGET_ID, mode: "antigravity" }),
        [`${HOOK_DIRECTORY_NAME}/${HOOK_CONFIG_FILE_NAME}`]: `${JSON.stringify({ memmy_config_path: memmyConfigPath, ...(await readMemmyMemoryServiceConfig(memmyConfigPath)) }, null, 2)}\n`
      }, "remove", LEGACY_HOOK_HASHES);
      // Standalone skills and their GEMINI.md bootstrap survive plugin-only rollback.
    }
  };
}

// Exact hash of the hook shipped by the original AGY integration (de83271f).
const LEGACY_HOOK_HASHES = { "hooks/memmy-resume-hook.mjs": "da185fab37316cc80349eaec6d000fd9050539cfa38f94c894695ed8a10f4be7" };

function skillFiles(manifest: SkillManifest): Record<string, string> {
  return {
    ...Object.fromEntries(renderMemmySkillDirectoryFiles(manifest).map(file => [`skills/memmy-memory/${file.relativePath}`, file.content])),
    "skills/memmy-resume/SKILL.md": renderMemmyResumeSkillFile(ANTIGRAVITY_TARGET_ID)
  };
}

async function readTextFile(filePath: string): Promise<string> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return "";
    }

    throw error;
  }
}

async function readJsonConfig(filePath: string): Promise<Record<string, unknown>> {
  const content = await readTextFile(filePath);
  if (!content.trim()) {
    return {};
  }

  const parsed = JSON.parse(content) as unknown;
  if (!isRecord(parsed)) throw new Error("Antigravity hooks.json must contain an object");
  return { ...parsed };
}

async function resolveExistingDirectory(directory: string): Promise<string | null> {
  try {
    const stats = await stat(directory);
    return stats.isDirectory() ? directory : null;
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return null;
    }

    throw error;
  }
}

function upsertMarkerBlock(existing: string, manifest: SkillManifest): string {
  const block = renderMarkerBlock(manifest);
  const pattern = createMarkerBlockPattern(manifest.marker);
  if (pattern.test(existing)) {
    return existing.replace(pattern, block);
  }

  const separator = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
  return `${existing}${separator}${block}`;
}

function removeMarkerBlock(existing: string): string {
  return existing.replace(createMarkerBlockPattern(START_MARKER), "");
}

function assertManagedHooks(config: Record<string, unknown>, hookCommand: string): void {
  if (config.memmy === undefined) return;
  const hooks = config.memmy;
  if (!isRecord(hooks) || Object.keys(hooks).some(key => !["PreInvocation", "Stop"].includes(key)) ||
      !["PreInvocation", "Stop"].every(event => Array.isArray(hooks[event]) && hooks[event].length === 1 &&
        isRecord(hooks[event][0]) && hooks[event][0].command === hookCommand && hooks[event][0].type === "command" &&
        hooks[event][0].timeout === HOOK_TIMEOUT_SECONDS)) {
    throw new Error("Preserving edited or unmanaged Antigravity hooks: memmy");
  }
}

async function upsertAntigravityHookConfig(filePath: string, hookCommand: string): Promise<void> {
  const config = await readJsonConfig(filePath);
  config.memmy = {
    PreInvocation: [
      {
        type: "command",
        command: hookCommand,
        timeout: HOOK_TIMEOUT_SECONDS
      }
    ],
    Stop: [
      {
        type: "command",
        command: hookCommand,
        timeout: HOOK_TIMEOUT_SECONDS
      }
    ]
  };
  await writeFileAtomically(filePath, `${JSON.stringify(config, null, 2)}\n`);
}

async function removeAntigravityHookConfig(filePath: string, hookCommand: string): Promise<boolean> {
  const existing = await readTextFile(filePath);
  if (!existing.trim()) return true;

  const config = await readJsonConfig(filePath);
  try { assertManagedHooks(config, hookCommand); } catch { return false; }
  delete config.memmy;

  if (Object.keys(config).length > 0) {
    await writeFileAtomically(filePath, `${JSON.stringify(config, null, 2)}\n`);
  } else {
    await rm(filePath, { force: true });
  }
  return true;
}

function renderMarkerBlock(manifest: SkillManifest): string {
  return `${manifest.marker}\n${manifest.content.trimEnd()}\n${END_MARKER}\n`;
}

function createMarkerBlockPattern(startMarker: string, endMarker = END_MARKER): RegExp {
  return new RegExp(`${escapeRegExp(startMarker)}\\n[\\s\\S]*?${escapeRegExp(endMarker)}\\n?`, "m");
}

async function writeFileAtomically(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tempPath = join(dirname(filePath), `.${basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  await writeFile(tempPath, content, { encoding: "utf8", mode: 0o600 });
  await rename(tempPath, filePath);
}

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
