import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const STATE = ".memmy-antigravity-files.json";
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/** Track only generated files. External skill links and files edited by the user stay owned by them. */
export async function manageAntigravityFiles(
  root: string,
  files: Record<string, string>,
  mode: "install" | "remove",
  legacyHashes: Record<string, string> = {},
  preserveExistingSkills = false
): Promise<void> {
  const statePath = join(root, STATE);
  const stateInfo = await info(statePath);
  if (stateInfo && !stateInfo.isFile()) throw new Error("Antigravity ownership ledger is not a regular file");
  const state: Record<string, string> = stateInfo ? JSON.parse(await readFile(statePath, "utf8")) : {};
  const changes: Array<{ path: string; before?: string; after?: string }> = [];
  for (const [relative, content] of Object.entries(files)) {
    const parts = relative.split("/");
    let external = false;
    for (let index = 1; index <= parts.length; index++) {
      const entry = await info(join(root, ...parts.slice(0, index)));
      if (entry?.isSymbolicLink()) { external = true; break; }
      if (entry && index < parts.length && !entry.isDirectory()) throw new Error(`Antigravity path is not a directory: ${relative}`);
    }
    if (external) {
      if (parts[0] === "skills") continue;
      throw new Error(`Antigravity managed path is a symbolic link: ${relative}`);
    }
    const path = join(root, relative);
    const entry = await info(path);
    if (entry && !entry.isFile()) throw new Error(`Antigravity managed path is not a file: ${relative}`);
    if (preserveExistingSkills && parts[0] === "skills" && entry) continue;
    const before = entry ? await readFile(path, "utf8") : undefined;
    const hash = before === undefined ? undefined : digest(before);
    const owned = hash !== undefined && (state[relative] === hash || hash === digest(content) || hash === legacyHashes[relative]);
    if (before !== undefined && !owned) {
      if (mode === "remove") continue;
      throw new Error(`Preserving edited or unmanaged Antigravity file: ${relative}`);
    }
    if (mode === "install") {
      changes.push({ path, before, after: content });
      state[relative] = digest(content);
    } else {
      if (owned) changes.push({ path, before });
      delete state[relative];
    }
  }
  const applied: typeof changes = [];
  try {
    for (const change of changes) {
      if (change.after !== undefined) await atomicWrite(change.path, change.after);
      else await rm(change.path, { force: true });
      applied.push(change);
    }
    await atomicWrite(statePath, JSON.stringify(state, null, 2) + "\n");
  } catch (error) {
    for (const change of applied.reverse()) {
      if (change.before !== undefined) await atomicWrite(change.path, change.before);
      else await rm(change.path, { force: true });
    }
    throw error;
  }
  if (mode === "remove") {
    for (const directory of new Set(changes.map(change => dirname(change.path)))) {
      // Never recursively delete a skill directory: it may contain user assets.
      await rmdir(directory).catch((error: NodeJS.ErrnoException) => {
        if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code ?? "")) throw error;
      });
    }
  }
}

async function info(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
}
async function atomicWrite(path: string, content: string) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}
