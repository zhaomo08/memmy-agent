# Fork 开发与上游同步

本 Fork 默认分支为 `develop`，采用以下分工：

| 分支 | 用途 |
|---|---|
| `develop` | 日常开发与个人定制集成 |
| `main` | 稳定发布线；验证后合入，从这里打 `v<版本>-fork.<n>` 标签 |
| `upstream-main` | MemTensor `main` 的只读镜像，不提交个人定制 |
| `feature/*`、`agent/*` | 独立功能开发 |
| `sync/*` | 上游行为移植、验证与应用安装 |

## 远程与只读检查

```bash
git remote -v
git worktree list
git status --short
git fetch upstream
git fetch origin
```

`origin` 是 `zhaomo08/memmy-agent`，`upstream` 是 `MemTensor/memmy-agent`。同步检查使用 `memmy-upstream-monitor` 技能及审查水位；选择性移植时，不用 ahead/behind 数量衡量漏同步程度。

确认需要更新上游镜像后：

```bash
git push origin upstream/main:upstream-main
```

不要再使用旧的 `scripts/sync-upstream.sh` 更新稳定 `main`：该脚本仍按早期“main 是上游镜像”的策略工作。

## 功能与上游移植

```bash
git switch develop
git switch -c feature/<功能名>
```

上游移植使用 `sync/<版本或主题>`。只取 Codex、Claude Code、Antigravity 接入及全局记忆、BYOK、macOS、安全修复，不整体合并上游新增的平台和内置聊天 Agent。AGY 当前采用本地 Hook 架构，未接入上游 AgentSourceCore；文件保护等修复按行为移植。

每次移植在提交说明记录 `Ported from upstream <完整 SHA>`，明确只移植部分行为时的范围。验证共享记忆、文件归属、软链保护、关闭的功能和安装包内容。

## 合并与发布

通过测试、构建和适用的本机应用验收后，按用户指定的目标分支合并。若目标分支是同步分支的祖先，使用快进，避免额外合并提交：

```bash
git switch main
git merge --ff-only sync/<版本或主题>
```

存在分叉时先检查差异，不重置或强推。推送远程、更新 `develop`、发布标签和 GitHub Release 分别按授权执行，不由本地合并自动触发。

macOS 打包、备份和验收命令见根目录 README 及 `memmy-upstream-monitor` 技能。安装包、构建缓存、截图和密钥不提交到 Git。
