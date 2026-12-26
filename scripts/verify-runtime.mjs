// 只读核对已安装应用与三端脚本，不修改宿主配置。
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const { extractFile, listPackage } = createRequire(import.meta.url)("@electron/asar");
const file = join(process.argv[2] || "/Applications/Memmy.app", "Contents/Resources/app.asar");
const info = JSON.parse(extractFile(file, "dist/runtime/build-info.json"));
console.log(info);
assert.equal(info.commit, execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim());
assert.equal(info.dirty, false, "构建时存在未提交的跟踪文件变更");
assert.equal(info.version, JSON.parse(readFileSync(join(root, "package.json"))).version);
assert.equal(listPackage(file).filter(p => p.includes("dist/runtime/memmy-agent/dist/skills")).length, 27);
const rel = "dist/src/adapters/outbound/skill-writer/templates/memmy-resume-hook.js";
const template = join(root, "App/backend", rel);
assert(extractFile(file, "node_modules/@memmy/backend/" + rel).equals(readFileSync(template)), "本地编译模板与安装包不一致");
const { renderMemmyResumeHookScript } = await import(template);
for (const [dir, source, mode] of [[".codex", "codex", "codex"], [".claude", "claude_code", "claude-code"], [".gemini/config", "antigravity", "antigravity"]]) {
  const installed = readFileSync(join(homedir(), dir, "hooks/memmy-resume-hook.mjs"), "utf8");
  assert(installed === renderMemmyResumeHookScript({ source, mode }), source + " Hook 不匹配");
  console.log(source, "OK");
}
