# Flow 团队开发、验证与发版指南

Flow 公开可读，代码协作仅限受邀成员。请在本仓库创建开发分支。外部 PR 和 Fork 提交不进入团队流程。所有改动，包括文档、修复、版本递增、回滚和负责人自己的提交，均通过 PR 进入 `main`。

## 从任务到合并

1. 在 Issue 上认领任务，说明目标、影响范围和验收方式。小修复可以直接写在 PR 中。不要在公开仓库发布私有数据。
2. 从最新的 `origin/main` 创建一个短期分支，例如 `git fetch origin` 后执行 `git switch -c feat/42-terminal origin/main`。修复可用 `fix/57-startup`。一个分支聚焦一个任务。
3. 在 Windows 上使用 Git、Node.js 24 和 npm。执行下方检查后，推送自己的分支，按模板创建面向 `main` 的 PR。未完成时可用 Draft。
4. **PR 标题必须遵循 Conventional Commits 规范**：`<type>(<可选scope>): <简明描述>`（例如 `feat(desktop): UX-26 统一主题与字体偏好`、`fix(server): 修复启动端口竞争`、`chore(release): v0.2.0`）。
   - 允许类型：`feat`、`fix`、`perf`、`refactor`、`docs`、`test`、`ci`、`build`、`chore`、`revert`。
   - 常用 scope：`desktop`、`server`、`shared`、`teamwork`、`chat`、`terminal`、`release`。
   - [PR title & labels](.github/workflows/pr-title.yml) 会在 PR 打开与标题编辑时即时校验，并自动同步 `type:*` 标签（驱动中文分类 Release Notes）。
5. 作者处理检查失败和评审意见。若其他 PR 先合并，可在 GitHub PR 页面直接点击 **Update branch**，或在本地执行 `git fetch origin && git merge origin/main && git push`，等待最新合并版本重新通过检查。
6. 协作者与负责人审核最新差异、测试证据和未解决的讨论。涉及工作流、测试入口、打包脚本或依赖时，额外检查令牌权限、执行代码和日志内容。仓库已锁定 **Squash and merge**（使用 PR 标题作为单行提交标题，不拼接冗长提交正文），具有 `Write`/`Admin` 权限的团队成员提的非 Draft PR 会由 [PR auto-merge](.github/workflows/pr-auto-merge.yml) 自动开启 **Auto-merge**（全部必需检查通过且同步最新 `main` 后自动合入；如需暂缓合并，请保持 Draft 或添加 `no-auto-merge` 标签）。所有成员（含负责人）的 PR 均须通过必需检查。
7. 每次合并会自动删除源分支，并触发该次提交的完整回归。

> 注：因仓库当前归属个人账号（`User`），GitHub 平台暂不支持原生 Merge Queue，因此采用 **Squash-only + Update branch + Auto-merge**。所有 PR 必需检查工作流已提前兼容 `merge_group` 事件，未来若迁移至 GitHub Organization 可直接开启 Merge Queue。

## Windows 必需检查

在仓库根目录依次执行以下命令。任何一步失败都要先排查。最后两条直接复用构建产物。

```powershell
npm ci
npm run version:check
npm run typecheck
npm run typecheck:electron
npm test
npm run build
node scripts/start-check.mjs
node scripts/desktop-check.mjs --suite=smoke
```

若改动涉及 Electron 主进程、打包配置（`electron-builder.yml`、`scripts/prepare-package.mjs`）、依赖（`package.json` / `package-lock.json`）或首次引导流程，请额外执行：

```powershell
npm run test:onboarding
npm run dist:win:nsis
npm run test:package
```

PR 合并绑定两项必需检查：
- **`Flow PR Title`**（[pr-title.yml](.github/workflows/pr-title.yml)）：在 Ubuntu 上秒级校验 PR 标题格式并自动同步 `type:*` 标签；仅编辑 PR 标题即可重检，不会取消或重跑 Windows 检查。
- **`Flow PR Windows`**（[pr-ci.yml](.github/workflows/pr-ci.yml)）：先由 `detect_changes` 识别改动范围，再按需在 Windows 2025 上并行运行：
  - **纯文档改动**（仅 `.md`、PR 模板、`.github/release.yml`、`LICENSE`）：跳过重量级 Windows 构建与测试，快速通过 `Flow PR Windows`。
  - **严格纯版本递增 PR**（仅修改 4 个 workspace `package.json` 与 `package-lock.json` 中的 `version` 字段，经 `deepStrictEqual` 深层 JSON 校验确认零代码/脚本/依赖改动）：走 ~20 秒快速通道，校验全部 9 处版本一致后即通过 `Flow PR Windows`（任何非版本改动会自动回退全量 CI）。
  - **常规代码改动**：并行运行「版本同步 + 构建 + 类型检查 + 启停与首屏 UI 冒烟」、「常规单测 2 分片并行（`--shard=1/2` 与 `2/2`，CI 开启 `--retry=1` 吸收 Windows 负载抖动）」与「Windows ConPTY 测试（`npm run test:conpty`）」。
  - **触及 Electron / 打包 / 依赖 / 首次引导 / CI 发版工作流**：额外并行加跑 `package_and_onboarding`（首次引导向导检查 + `dist:win:nsis` + 打包后 `Flow.exe` 冒烟、`app-update.yml` 与缺 Node 引导页校验）。

冲突、落后于主分支、未解决的评审讨论或任一必需检查未通过都会阻止合并。不要通过跳过测试来消除失败。

## 完整回归

[Windows regression](.github/workflows/regression.yml) 在独立环境中并行运行 Electron 启停、3 个桌面交互切片（`core`、`editor-git`、`collab-workspaces`）和智能体交互回归。后两类使用临时工作区和离线测试数据。真实 CLI、模型账号和 Orca 不属于自动回归。可在上面构建成功后用以下命令本地复现（支持按切片单跑）。

```powershell
node scripts/desktop-check.mjs                     # 依次运行全部 3 个桌面切片
node scripts/desktop-check.mjs --suite=core        # 可选：core / editor-git / collab-workspaces
node scripts/agent-check.mjs
```

界面布局基准使用 1460 × 920 的初始内容区域。Windows 运行器使用标准临时目录，避免 Git 和 Electron 以不同形式表示同一路径。临时的 `codex.cmd` 仅用于稳定默认智能体布局，一旦被调用就会返回失败。实际会话使用离线测试程序。

CI 使用 `node scripts/agent-check.mjs --require-first-setup` 验证 [Antigravity 首次配置](https://github.com/jiangzuojiben/Flow/issues/9)。初始状态必须为“可安装”。保存离线命令后，测试核对服务端识别的路径、列表归属、聊天和 CLI 按钮、启用开关，并实际切换模式。全程无需刷新或重开设置。若环境已安装 Antigravity，严格检查会失败。普通本地命令仍可验证覆盖已有配置的场景。

在 GitHub 的 **Actions → Windows regression → Run workflow** 中选择 `main`。PR 编号留空时验证此次选中的主分支提交，填写纯数字时验证本仓库仍打开且目标为 `main` 的 PR 源提交。以摘要中的 SHA 为准。手动测试不替代合并版本的必需检查。

各桌面切片和智能体回归在首次失败时会自动重试 1 次：若重试通过，运行摘要会显式标示 `⚠️ flaky (passed on retry)` 并保留首轮截图（不自动创建回归失败单）；连续两次失败才判定为回归失败并自动建单。工作流仅尝试保存临时测试环境生成的失败截图（`failure.png`、`agents-failure.png` 及首轮副本），保留 7 天。公开产物可能被其他人查看。不要在测试夹具、日志或截图中放入密钥、真实对话或私人配置。

## 发版流程与版本策略（Release SOP）

### 版本号与通道约定

- 统一遵循 SemVer：`X.Y.Z`（正式版）或 `X.Y.Z-rc.N` / `-beta.N` / `-alpha.N`（预发布通道）。
- 根 `package.json`、`apps/desktop/package.json`、`apps/server/package.json`、`packages/shared/package.json` 与 `package-lock.json` 必须保持完全一致，由 `npm run version:check` 强制校验。
- 带 `-rc.N` 等预发布后缀的标签会自动标记为 GitHub **Pre-release**，并产出对应的 `rc.yml` 更新清单；已安装正式版客户端的 `electron-updater` 不会自动拉取 Pre-release。

### 标准发版步骤（端到端约 4–5 分钟）

1. **推荐主路径 —— 本地一键发版 CLI（支持脏工作区自动隔离）**：
   ```powershell
   npm run release:ship -- patch              # 补丁版，产出 Draft Release 待核验
   npm run release:ship -- minor --publish    # 次版本，构建验证通过后直接 Publish 公开
   npm run release:ship -- rc                 # 预发布通道，如 0.1.1 -> 0.2.0-rc.1 -> 0.2.0-rc.2
   npm run release:ship -- stable --publish   # 预发布转正，如 0.2.0-rc.2 -> 0.2.0
   ```
   `release:ship` 会自动：
   - 预检 `origin/main` 最新提交的 `Windows regression` 状态（若已失败则直接拦停，避免空跑）；
   - 在隔离临时克隆中切出 `release/vX.Y.Z`、原位更新 5 个版本清单并提 `chore(release): vX.Y.Z` PR（**不触碰当前本地工作区的任何未提交代码**）；
   - 等待 ~20 秒纯版本 PR 快速通道与 `pr-auto-merge` 自动 Squash 合并至 `main`；
   - 跟踪云端 [Auto-ship Release PR](.github/workflows/release-auto-ship.yml) → [Release Desktop Build](.github/workflows/release.yml)（继承父提交主干回归绿灯 → 构建 NSIS 与便携 ZIP → `test:package` 冒烟 → 校验通过后自动创建附注 Tag → 幂等生成 Draft Release）；
   - 输出中文分类 Release Notes 与资产清单；若显式传入 `--publish` 则立即公开生效。
2. **全云端 Web UI 发版**：
   - 在 **Actions → Prepare Release PR → Run workflow** 选择 `bump`（如 `patch` / `minor` / `rc`）创建 Release PR；合入 `main` 后由 `release-auto-ship.yml` 通过 `workflow_call` 自动接力完成打包、先验包后打标与生成 Draft Release。
   - 若在仓库 Secrets 配置了仅限本仓 `Contents + Pull requests` 权限的可选 Fine-Grained PAT `RELEASE_BOT_TOKEN`，Web UI 可实现 0 额外点击全云端直达 Draft Release；未配置时仅需将新建的 Release PR Close 再 Reopen 一次即可触发后续全自动链路。
   - 也可在 **Actions → Release Desktop Build → Run workflow** 选择 `mode=ship-from-main` 直接针对 `main` 现有版本构建与发布，或选择 `mode=dry-run` 仅预演打包与冒烟。
3. **手工分步备选**：
   - 仍保留 `npm run release:prepare -- <bump> --pr`（脏工作区自动隔离）与 `npm run release:tag -- --wait`（支持纯版本提交继承父提交回归）作为分步控制入口。

### 热修与回滚策略

- **严禁覆盖或删除已公开发布的 `v*` 标签与 Release 资产**（`release.yml` 与 Tag Ruleset 双重阻止）。
- 若已发布版本发现严重缺陷：
  1. 立即通过正常 PR 修复或 `git revert` 合入 `main`，等待 `Windows regression` 通过；
  2. 执行 `npm run release:prepare -- patch --pr` 与 `npm run release:tag` 发布新补丁版 `vX.Y.(Z+1)`；
  3. 必要时在 GitHub Releases 页面为问题版本补充已知问题警示说明。

## 失败归属与恢复

| 情况 | 动作 |
| --- | --- |
| PR 必需检查失败 | 作者在原分支修复并推送（仅标题不规范时直接改 PR 标题即可重检）。该检查本身不自动建单。 |
| 完整回归失败 | 自动创建 Issue，关联提交、原 PR、失败项和运行记录，尽量指派原作者。手动 PR 的报告与主分支回归分开标明。 |
| 同一 SHA 的同一项再失败 | 更新同一条 Issue。可直接重跑对应的工作流。取消和输入校验失败不建单。 |
| 无法定位原作者或自动建单失败 | 负责人检查运行摘要，核对已有 Issue，手动分派或补建。 |
| 多个改动相关、疑似环境故障 | 原作者提供复现结果，负责人协调排查并决定是否暂停其他合并。 |
| 确认回归 | 作者提交修复或回滚 PR，用 `Refs #编号` 关联原 Issue。经相同检查和合并后，附上新 SHA 的回归结果，由负责人确认关闭及恢复合并。 |

单次失败不会自动冻结或回滚主分支。重跑同一版本通过时保留复测证据，避免把偶发失败直接当成已修复。

## 维护仓库设置

- 保持 Pull requests 为 Collaborators only，项目内受邀 Contributors 统一授予 `Write` 权限。公开阅读及评论仍可用。
- 合并策略锁定 **Squash and merge**（`PR_TITLE` + `BLANK`），开启 **Automatically delete head branches**、**Always suggest updating pull request branches** 与 **Allow auto-merge**。
- **仓库自动化令牌 `FLOW_BOT_TOKEN`**：配置为仅限 `jiangzuojiben/Flow` 单仓库的 Fine-Grained PAT（`Contents: R/W` + `Pull requests: R/W`），用于以下 3 条工作流以突破默认 `GITHUB_TOKEN` 防递归限制：
  - [PR auto-merge](.github/workflows/pr-auto-merge.yml)：对 `Write`/`Admin` 成员提交的非 Draft 同仓 PR 自动开启 Squash Auto-merge，且合入后原生触发 `Windows regression` 与 `Auto-ship Release PR`（添加 `no-auto-merge` 标签可显式阻止/关闭自动合并）。
  - [PR auto-update queue](.github/workflows/pr-auto-update.yml)：轻量 FIFO 合并队列——每当 `main` 有新提交合入，自动为队头 1 个处于 `BEHIND` 且无冲突的自动合并 PR 执行 `update-branch`，避免多 PR 并发互相卡死或同时雪崩重跑。
  - [Prepare Release PR](.github/workflows/release-prepare.yml)：支持在 GitHub Web UI 零点击直达纯版本快速通道、自动合并与云端 Draft Release 构建。
- `Flow · PR and Windows checks` 不设豁免，禁止直推、强推与删除 `main`，要求 PR、Squash 合并、解决讨论、同步最新主分支，并绑定 GitHub Actions 的 `Flow PR Windows` 与 `Flow PR Title`。
- `Flow · Protect release tags` 保护所有 `refs/tags/v*` 标签的不可变性（禁止更新、删除与强推），仅仓库管理员角色可绕过。
- `Flow · Create release tags` 保护 `refs/tags/v*` 标签的创建，仅允许仓库管理员与 GitHub Actions（`Integration: 15368`，用于在构建与冒烟全部通过后自动打标）绕过。
- 若必需任务更名，先让新旧任务并行成功，再切换规则，最后移除旧任务。规则异常时暂停普通合并，核对触发事件、检查名和来源，恢复最近可用的配置后复测。
- 默认令牌只读。报告任务在独立运行器上写入 Issues，不检出被测代码。仅使用固定完整提交 SHA 的 Action，更新前核对官方发布版本。
