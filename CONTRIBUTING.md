# Flow 团队开发与验证

Flow 公开可读，代码协作仅限受邀成员。请在本仓库创建开发分支。外部 PR 和 Fork 提交不进入团队流程。所有改动，包括文档、修复、回滚和负责人自己的提交，均通过 PR 进入 `main`。

## 从任务到合并

1. 在 Issue 上认领任务，说明目标、影响范围和验收方式。小修复可以直接写在 PR 中。不要在公开仓库发布私有数据。
2. 从最新的 `origin/main` 创建一个短期分支，例如 `git fetch origin` 后执行 `git switch -c feat/42-terminal origin/main`。修复可用 `fix/57-startup`。一个分支聚焦一个任务。
3. 在 Windows 上使用 Git、Node.js 24 和 npm。执行下方检查后，推送自己的分支，按模板创建面向 `main` 的 PR。未完成时可用 Draft。
4. 作者处理检查失败和评审意见。若其他 PR 先合并，在自己的分支上执行 `git fetch origin`、`git merge origin/main`，解决冲突并提交，再执行 `git push`。等待最新合并版本重新通过检查。
5. 负责人审核最新差异、测试证据和未解决的讨论。涉及工作流、测试入口或依赖时，额外检查令牌权限、执行代码和日志内容。仅负责人可以合并，建议使用 Squash and merge。负责人自己的 PR 也必须通过检查，无需第二人批准。
6. 每次合并触发该次提交的完整回归。确认无需继续使用分支后，由作者清理自己的分支。

## Windows 必需检查

在仓库根目录依次执行以下命令。任何一步失败都要先排查。最后两条直接复用构建产物。

```powershell
npm ci
npm run typecheck
npm run typecheck:electron
npm test
npm run build
node scripts/start-check.mjs
node scripts/desktop-check.mjs --suite=smoke
```

[PR 工作流](.github/workflows/pr-ci.yml) 在 Windows 2025 上并行运行「构建 + 类型检查 + 启停与首屏 UI 冒烟」、「常规单测（`npm run test:unit`）」和「Windows ConPTY 测试（`npm run test:conpty`）」，再由必需检查任务 `Flow PR Windows` 统一汇聚结果。运行摘要会标明源提交、合并版本与各并行项状态。只有同一 PR 的旧运行可被新运行取代（仅编辑 PR 标题或正文不会重跑）。冲突、落后于主分支、未解决的评审讨论或必需检查未通过都会阻止合并。不要通过跳过测试来消除失败。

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

## 失败归属与恢复

| 情况 | 动作 |
| --- | --- |
| PR 必需检查失败 | 作者在原分支修复并推送。该检查本身不自动建单。 |
| 完整回归失败 | 自动创建 Issue，关联提交、原 PR、失败项和运行记录，尽量指派原作者。手动 PR 的报告与主分支回归分开标明。 |
| 同一 SHA 的同一项再失败 | 更新同一条 Issue。可直接重跑对应的工作流。取消和输入校验失败不建单。 |
| 无法定位原作者或自动建单失败 | 负责人检查运行摘要，核对已有 Issue，手动分派或补建。 |
| 多个改动相关、疑似环境故障 | 原作者提供复现结果，负责人协调排查并决定是否暂停其他合并。 |
| 确认回归 | 作者提交修复或回滚 PR，用 `Refs #编号` 关联原 Issue。经相同检查和合并后，附上新 SHA 的回归结果，由负责人确认关闭及恢复合并。 |

单次失败不会自动冻结或回滚主分支。重跑同一版本通过时保留复测证据，避免把偶发失败直接当成已修复。

## 维护仓库设置

- 保持 Pull requests 为 Collaborators only，自动合并关闭，受邀协作者仅限团队成员。公开阅读及评论仍可用。
- `Flow · Owner merges only` 仅给管理员角色通过 PR 更新 `main` 的权限。增加管理员前必须重新核对唯一负责人的约束。
- `Flow · PR and Windows checks` 不设豁免，禁止强推与删除，要求 PR、解决讨论、同步最新主分支，并绑定 GitHub Actions 的 `Flow PR Windows`。所需批准数为 0，由唯一合并者履行审核职责。
- 若必需任务更名，先让新旧任务并行成功，再切换规则，最后移除旧任务。规则异常时暂停普通合并，核对触发事件、检查名和来源，恢复最近可用的配置后复测。
- 默认令牌只读。报告任务在独立运行器上写入 Issues，不检出被测代码。仅使用固定完整提交 SHA 的 Action，更新前核对官方发布版本。
