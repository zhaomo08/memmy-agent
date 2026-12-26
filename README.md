# Memmy：Codex、Claude Code 与 Antigravity 共享记忆

这是基于 [MemTensor/memmy-agent](https://github.com/MemTensor/memmy-agent) 的本地优先分支，目标是让 **Codex**、**Claude Code** 与 **Antigravity（AGY）** 共享一套可审计、可纠正的开发记忆。

## 当前范围

- 扫描 Codex 与 Claude Code 的本地历史会话并整理为记忆；AGY 通过 Hook 采集与召回，尚未接入上游的完整历史扫描器。
- 为三者安装 `memmy-memory` Skill 与自动采集 Hook。
- 在 macOS 菜单栏应用中启动本地服务、配置模型 API Key、查看和管理记忆。
- 内置对话 Agent 已关闭（`CHAT_ENABLED` / `CHAT_AGENT_ENABLED`），应用只保留记忆采集、技能沉淀与 Codex/Claude/AGY 同步账本；夜间记忆维护由 launchd 任务 `com.memmy.nightly-memory-maintenance` 运行。
- 支持 DeepSeek 等兼容模型作为 BYOK 推理供应商；DeepSeek 不是需要同步历史的 Agent。
- 不包含 ChatWise、OpenCode、OpenClaw、Hermes、WorkBuddy、Telegram 或其他消息渠道的适配代码。

内部 WebSocket 只用于桌面界面与本地 Agent Runtime 通信，不属于第三方消息渠道。

## 开发任务的前置召回

Codex、Claude Code 与 AGY 由同一份 [Hook 模板](App/backend/src/adapters/outbound/skill-writer/templates/memmy-resume-hook.ts) 生成。安装新版应用后，从「跨 Agent 接入」刷新各客户端原有 Hook 即可。无需新增 Hook 或 MCP。

- 单独说“继续”“继续下一阶段”“做第一条改进”“就按第二个”“好的”时，仍开启本轮并在 Stop 时归档，给检索服务传空层。带新内容的请求走正常检索。
- 普通请求走本地召回。跳过前置模型抽词、改写与复筛，保留索引和向量候选，按用户原文筛选去重，最多取两项，可不注入。具体代码任务沿用代码筛选，明确回忆、时间线和手动检索保留深度路径。深度前置在复筛失败时也会执行本地相关性检查。两项指候选，合并候选可能包含多个来源 ID。
- 编程请求使用仓库名称辅助召回，保留索引和向量查询，通过本地规则筛选，跳过模型抽词、改写和复筛。主仓库与 Git worktree 共享仓库标识，各自保留独立工作区与会话。过滤失效的本机只读技能，在自动注入时去除重复、低相关和超预算的代码任务记忆。
- 若已安装支持 `heimdall context` 的本地 CLI，Hook 会并行查询，最多补两个经核实的代码位置。向量默认关闭，检索失败或超时仍可使用 Memmy。定位信息计入同一轮预算，默认预留最多 240 个字符。Stop 只记录本轮输入、输出和 Memmy 来源，不把代码位置当作记忆 ID。

| 环境变量 | 默认行为 |
|---|---|
| `MEMMY_HEIMDALL` | 设为 `0` 关闭代码联动 |
| `MEMMY_HEIMDALL_BIN` | `~/.local/bin/heimdall`，覆盖时提供可信的绝对路径 |
| `MEMMY_HEIMDALL_MAX_PATHS` | 默认最多两条，设为 `1` 可在该端试用单路径，移除变量即恢复 |
| `MEMMY_HEIMDALL_TIMEOUT_MS` | 500 毫秒 |
| `MEMMY_START_TIMEOUT_MS` | 普通请求默认 1500 毫秒，代码和承接请求 3500 毫秒，深度路径 6500 毫秒。超时保留代码定位和 Stop 所需的输入 |
| `MEMMY_FAST_RECALL` | 设为 `0` 可让普通请求恢复原深度检索，服务端的前置降级筛选仍生效 |
| `MEMMY_CONTEXT_METRICS` | 设为 `1` 在 Hook 目录写入 `memmy-context-metrics.jsonl`，记录类型、耗时和数量，默认关闭 |

统计中的 `referenced` 表示回答包含注入路径的完整字符串，不能据此认定助手实际打开或使用了该文件。统计文件不含对话、源码、路径或会话 ID。

### 前置记忆有效性

普通和代码请求在候选排序、会话聚合、同轮合并前执行检查。手动检索、明确回忆历史和时间线沿用原路径，不修改、归档或删除存量记忆。

- 仅对带明确运行状态、已安装版本或服务地址等特征的旧 L1 记录使用 30 天窗口，优先读取观测时间。显式到期和已替代标记单独处理。时效判断是本地规则，不代表已连接目标服务验证状态。
- 对候选中同用户、同项目、同范围和同一事实键的单项已验证观测，采用较新的观测。同一最新时间给出不同值，或时间不可靠时，不自动注入该组。用户偏好尊重显式替换关系，另识别“我的默认编辑器是 X”一类单值自述，覆盖编辑器、浏览器、编程助手、终端、包管理器、回复语言。多条件和自由表达仍需人工判断。
- 相同范围的同问同答只留一份。跨助手只读技能按同一技能 ID 及来源内容哈希去重。不同项目和不同内容版本分别保留。
- 仅在 **Memmy 服务进程** 中设置 `MEMMY_RECALL_VALIDITY=0` 并重启可停用新规则。用 `MEMMY_RUNTIME_MAX_AGE_DAYS` 设置 1–365 天，非法值按 30 天处理。无新增定时任务、推理请求或数据库迁移。

用 Node 22.13 或更新版运行 `node scripts/recall-validity.mjs 7` 查看最近 7 天的自动召回。支持追加只读 SQLite 文件路径。仅统计启用本规则并已记录的请求，输出不含正文、查询和 ID。过期、已替代、冲突、重复、失效均按候选出现次数计数，不能等同于错误注入次数。“重新注入已排除项”按请求计数，应为 0，非零时脚本退出码为 1。

### 回归与安装核对

在仓库根目录执行 `npm ci` 和 `npm run build -w @memmy/local-api-contracts` 后，可运行以下检查。测试使用本机 Node 的 SQLite 原生模块，打包后若 ABI 不符，先运行 `npm rebuild better-sqlite3`。

```bash
node scripts/eval-recall.mjs
node scripts/eval-recall.mjs --heimdall /path/to/heimdall-worktree
node scripts/verify-runtime.mjs
```

第一条使用模拟数据检查记忆和三端 Hook。第二条额外调用指定的 Heimdall 和本机项目路径评测，工作区与主目录应属于同一个受监听仓库。第三条在打包安装并刷新三端 Hook 后执行，核对应用内构建提交、模板及三个已安装脚本。macOS 打包将提交和跟踪文件修改标志写入 `dist/runtime/build-info.json`。开发集成使用 develop，普通推送运行回归，正式发布仍使用原有 fork 标签流程。

### 观察召回效果和摘要队列

在本机创建空文件 `~/.memmy/context-metrics.enabled` 可让已有三端 Hook 记录匿名计数，移走该文件即可停用。环境变量优先，显式设置 `MEMMY_CONTEXT_METRICS=0` 始终关闭。通过 `node scripts/context-stats.mjs` 汇总本机记录，也可传入日志路径。

用 `node scripts/context-stats.mjs --days 7` 按端分析含今天在内的七个 UTC 自然日。旧日志没有日期，仅参与不指定天数的汇总。日志新增 UTC 日期、位置序号和计数，不保存工具参数、工具输出、记忆 ID 或路径。完成统计仅覆盖成功归档且带有代码位置或记忆来源的轮次。

- 代码位置按本轮的工具调用和成功回执配对，支持结构化 Read、read_file、view_file 以及独立的 cat、head、tail、sed -n 等常用形式。同一路径每轮记一次。引用只表示回答中出现完整路径。复杂 shell、无法配对的回执和缺少转录可能导致漏计。
- 记忆来源按本轮去重后的来源 ID 统计。回答提及 ID、显式执行 `memmy-memory get ID` 成功分开统计。助手可能直接使用已注入的摘要，只有打开详情才有读取回执。未观察到可识别的该类回执时记为未知，不能当作未使用。工具成功也不能证明答案正确。
- 比较两个位置时，仅统计同时注入两条路径、能识别至少一次文件工具回执的完成轮次。读取百分比的分母为这些可核对轮次。覆盖率的分母为新版记录中所有双路径完成轮次。单路径和旧版无位置序号的记录不参与比较。
- 试用建议采用保守的经验阈值。单端至少有 30 个可核对双路径轮次，回执覆盖率至少 80%，至少一半轮次确认读取第一条且从未确认读取第二条时，才建议试用单路径。统计脚本只读，不自动调权或改配置。

摘要请求遇到 HTTP 429 时跳过 HTTP 层快速重试，保留已有模型回退机制。最终仍被限流时通过队列 runAfter 等待，默认前两次间隔至少 60 秒和 300 秒。服务端 Retry-After 较长时延长等待，上限一天。冷却只约束摘要队列，重启保留计划时间。已达到尝试上限的任务保留失败状态，可在服务恢复后使用原有重试功能。

## AGY 接入

在「跨 Agent 接入」启用 Antigravity，配置根目录为 `~/.gemini/config`（可通过 `ANTIGRAVITY_CONFIG_DIR` 覆盖；`~/.gemini/antigravity-cli` 是会话目录）。使用 `hooks.json` 中独立的 `memmy` 节点处理 `PreInvocation` 与 `Stop`，不引入上游的 AgentSourceCore、项目插件或 L3 协议。

- 每轮只在首次调用时召回，工具循环的中间 Stop 不写入记忆；保留旧版 Hook 事件兼容。
- `skills/memmy-memory`、`skills/memmy-resume` 若为共享库软链，安装、刷新和卸载均保留软链与目标内容。
- 生成文件的摘要记在配置根目录 `.memmy-antigravity-files.json`，刷新遇到手工修改会停止，卸载只删除仍匹配的生成文件，不递归删除用户目录。
- 仅回滚 Hook 时保留独立安装的 Skill；要完整移除，继续执行 Skill 卸载。
- 更新应用后，在接入页重新安装/刷新 AGY Hook，使已有配置使用新版脚本。

## 安装

从 [Releases](https://github.com/zhaomo08/memmy-agent/releases) 下载 `Memmy-*-arm64-unsigned.dmg`（仅 Apple Silicon），拖入「应用程序」。应用未签名，首次打开前执行：

```bash
xattr -dr com.apple.quarantine /Applications/Memmy.app
```

应用不会自动更新，新版本需手动下载替换。

## 开发

```bash
npm install
npm run build          # 先构建 Memory，再构建各 workspace
npm test               # 发布流程、Memory、各 workspace 与 Agent TUI 测试
npm run dev:desktop    # 本地启动桌面端（renderer :19000 + Electron）
```

- 打包过桌面应用后，`better-sqlite3` 会被重编为 Electron ABI；跑测试前先 `npm rebuild better-sqlite3`。
- 本地打包：`npm run package:mac:unsigned`，产物在 `App/shell/desktop/release/`。打包前清掉各 `dist/`，否则已删除的源码会残留在安装包里：

  ```bash
  rm -rf App/memmy-agent/dist Memory/dist App/backend/dist App/shell/desktop/dist App/frontend/desktop/dist
  ```

- 发布：推送 `v<package.json 版本>-fork.<n>` 形式的 tag（如 `v1.0.9-fork.1`），GitHub Actions（`.github/workflows/release-macos.yml`）会构建 DMG 并发布 Release。不用纯 `vX.Y.Z`，那是上游的 tag。

主要目录：

- `Memory`：记忆核心服务（采集、检索、L1/L2/L3 演化、存储）与 `memmy-memory` CLI。
- `Migrations`：本地数据与配置迁移。
- `App/backend`：本地 API、历史扫描、记忆读写、Skill 与 Hook 安装、Agent 规则同步。
- `App/frontend/desktop`：桌面管理界面。
- `App/memmy-agent`：本地 Agent Runtime 与内部 WebSocket。
- `App/shell/desktop`：macOS Electron 壳与菜单栏入口。

## 分支

| 分支 | 用途 |
|---|---|
| `develop` | 日常开发，默认分支 |
| `main` | 稳定发布线，从这里打 `v<版本>-fork.<n>` tag 发版 |
| `upstream-main` | MemTensor `main` 的只读镜像，只用来对照上游，不在上面提交 |

上游同步在临时分支 `sync/<上游版本>` 上做，从 `develop` 拉出，验证后合回 `develop` 并删除。更新镜像：

```bash
git fetch upstream && git push origin upstream/main:upstream-main
```

旧分支以 `archive/*` tag 保存。

## 上游同步策略

上游仓库保留为 `upstream` remote。同步时只移植以下内容：

- Codex、Claude Code、Antigravity 的兼容性修复和功能改进。
- 记忆正确性、数据库迁移、本地 API、BYOK、macOS 生命周期、安全和性能等全局修复。

上游新增的其他 Agent、消息渠道或社交平台代码不会合入；若某个全局修复夹带这些改动，只抽取核心修复。

## 隐私

记忆与配置默认保存在本机。API Key 不应提交到 Git；请通过桌面设置或本地环境变量配置。

## License

沿用上游项目许可证，详见 [LICENSE](LICENSE)。
