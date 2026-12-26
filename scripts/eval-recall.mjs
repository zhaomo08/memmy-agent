// 默认使用隔离夹具。显式传入 Heimdall 仓库可同时验证实际 CLI 与跨仓库评测。
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== "--heimdall")) {
  throw Error("用法 node scripts/eval-recall.mjs [--heimdall <本地工作区>]");
}
const env = { ...process.env };
delete env.TEST_HEIMDALL_BIN;
delete env.TEST_HEIMDALL_ROOT;
const heim = args.length ? realpathSync(resolve(args[1])) : null;
if (heim) {
  if (JSON.parse(readFileSync(join(heim, "package.json"))).name !== "@zhaomo08/heimdall") throw Error("仓库不匹配");
  env.TEST_HEIMDALL_BIN = join(heim, "bin/heimdall.js");
  env.TEST_HEIMDALL_ROOT = heim;
}
const run = (cwd, argv) => execFileSync(process.execPath, argv, { cwd, env, stdio: "inherit" });
run(root, ["--test", "scripts/context-stats.test.mjs"]);
const vitest = join(root, "node_modules/vitest/vitest.mjs");
run(join(root, "Memory"), [vitest, "run", "--dir", "tests"]);
run(join(root, "App/backend"), [vitest, "run", "src/adapters/outbound/skill-writer"]);
if (heim) {
  run(heim, ["--test", "tests/identifier-search.test.mjs", "tests/local-maintenance.test.mjs"]);
  run(heim, ["scripts/eval-context.mjs"]);
}
