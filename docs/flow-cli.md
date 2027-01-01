# Flow CLI 使用指南

在 PowerShell、Flow 内置终端和本机智能体中，`flow` 连接同一个本地服务。桌面端能直接看到 CLI 新建的会话、待发消息和工具进度。首次尝试建议在测试仓库中选择 `mock`，它在本机生成模拟回复。选择其他智能体会使用本机登录和计费配置。

## 一分钟试用

Windows 需要 Node.js 24，操作 Git 项目还需要 Git。安装新版 Flow 后，在「设置 → 终端 → Flow CLI」中加入用户 PATH，再打开新的 PowerShell。也可以从 Flow 内置终端直接开始。用 `flow cli path` 查找启动器，`flow cli status` 检查 PATH。源码开发先在仓库根目录执行 `npm ci` 和 `npm run build`，通过 `node bin/flow.mjs --help` 查看帮助。

在一个已导入的项目目录中执行以下命令。如果尚未导入，先运行 `flow repo add .`。

```powershell
flow status
flow worktree current
flow agent installed
$chat = (flow agent launch --agent mock --surface chat --prompt '检查入口文件' --json | ConvertFrom-Json).result
flow agent wait $chat.requestId --stream
flow agent send $chat.sessionId '列出接下来的步骤' --wait
flow agent read $chat.sessionId
```

CLI 的管道和 JSON 使用 UTF-8。Windows PowerShell 5.1 通过管道发送中文前，可在当前窗口执行 `$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8`。也可直接使用 UTF-8 文件和 `--prompt-file`。

桌面端正在运行时，可用 `flow agent activate $chat.sessionId` 打开这个会话。要在命令行管理 PATH，先用 `flow cli install --dry-run` 检查变更，再用 `flow cli install --yes` 加入目录。`flow cli uninstall --yes` 只移除当前 CLI 目录。安装包的启动器位于 `resources\bin\flow.exe`。

## 选择实例和工作区

- `flow open` 启动桌面端并等待就绪，`flow open .` 还会等待该目录对应的工作区被选中，成功后返回 `worktreeId`。`--no-wait` 在启动进程后立即返回。用 `flow status` 确认服务和桌面端是否就绪，`flow doctor` 检查开发环境。
- 需要独立窗口和数据时，指定空闲端口和单独的数据目录，例如 `flow open . --port 5418 --data-dir "$env:TEMP\flow-window"`。CLI 会用这个目录下的 `desktop-profile` 隔离桌面配置和单实例锁，后续命令传入相同的 `--data-dir` 即可。
- 只需要后台能力时，在一个窗口运行 `flow serve --port 5417 --data-dir "$env:TEMP\flow-demo"`，在另一个窗口使用 `flow status --data-dir "$env:TEMP\flow-demo"`。也可以在第二个窗口设置 `$env:FLOW_DATA_DIR = "$env:TEMP\flow-demo"` 后再执行项目和会话命令。按 Ctrl+C 停止前台服务。桌面激活、分屏和内置浏览器需要连接桌面窗口。
- 默认数据目录为 `~/.flow-ade`。每个目录只允许一个服务进程。运行时文件记录端口和实例标识。显式地址可用 `--port 5417` 或 `--server http://127.0.0.1:5417`。只允许本机回环地址，附带 `--data-dir` 会校验目标目录。
- `--timeout` 按秒计，`--timeout-ms` 按毫秒计。普通命令对每次服务请求应用超时，等待和流式命令对等待阶段应用超时。写操作超时后先查询实际状态，避免重复提交。
- 新建的 Flow 终端会继承服务地址和工作区、终端标识。`current` 按当前目录匹配最深的已导入工作区，`active` 优先采用桌面端当前选择。可用 `id:`、`path:`、`branch:` 或 `name:` 精确定位，遇到同名项目先列出 ID。
- `repo` 是 `project` 的别名，`workspace` 对应 `worktree`，`chat` 对应 `agent`。`--worktree` 选择工作区，`--project` 或 `--repo` 选择项目。

```powershell
flow repo list
flow repo search-refs --query main
flow worktree ps
flow worktree show active
flow worktree create --name fix-login --base-branch main --no-parent
flow worktree set name:fix-login --stage in-progress --comment '准备回归'
flow worktree activate name:fix-login
flow worktree diff --worktree name:fix-login
```

创建工作树时，`--base-branch` 或 `--base-ref` 指定 Git 起点，`--parent-worktree` 指定看板父级。可组合 `--agent mock --surface chat --prompt '检查入口' --activate` 创建并打开会话。`flow repo rm <项目ID> --yes` 仅从 Flow 移除项目。`flow worktree rm <工作树ID> --yes` 会操作磁盘上的工作树，先确认改动，`--force` 可能丢弃未提交的文件。

## 聊天、等待和审批

```powershell
flow agent models codex
flow agent list --state working
flow agent list --state blocked
flow agent launch --agent codex --surface chat --prompt-file .\question.txt --stream
flow agent launch --agent antigravity --surface chat --prompt '检查页面布局' --image .\capture.png --wait
flow approval list --json
flow search '入口'
```

- 输入可用 `--prompt`、`--prompt-file` 或 `--stdin`。支持图片的聊天可用 `--image` 或 `--images '["a.png","b.webp"]'`，最多 4 张 PNG、JPEG、WebP，合计 6 MB。
- `sessionId` 标识会话，`requestId` 用于跟踪一次发送，`replyId` 标识实际处理它的助手回复。默认发送后立即返回，忙碌时自动排队。`--wait` 等到该轮结束、需要输入或超时。`--stream` 持续显示已收到的阶段、工具和回复。`flow agent wait <requestId> --timeout-ms 120000 --json` 可继续等待原请求。`--timeout` 的单位为秒。
- `flow agent receipt <requestId> --json` 查看原始发送回执。如果发送时断线，可使用错误信息中的 `token` 查询。`flow agent send <sessionId> '原消息' --retry-request <requestId或token>` 仅核对原消息和图片并读取回执。内容不同或回执丢失时会报错。排队请求还可能返回 `paused`、`removed`、`unconfirmed` 或 `replaced`，对应暂停、已被移除、需要核对送达状态和原回复已被移除。
- `result.outcome` 的取值有 `success`、`failed`、`aborted`、`needs_input`、`timed_out`。超时只结束这次等待。网络中断时先用 `flow agent read <sessionId>` 检查，避免重复发送。
- 用 `flow approval list --session <sessionId> --json` 查看提问或审批。根据用户明确选择和返回的选项 ID 执行 `flow approval respond <审批ID> <选项ID>`。问题按顺序回答，例如 `flow approval answer <提问ID> '[["登录"],["桌面","移动"]]'`。处理完后用原 `requestId` 继续等待。在 Windows PowerShell 5.1 中，内联 JSON 的引号可能被移除，可选择 PowerShell 7 或 `flow rpc` 的 `--input-file`。
- `flow agent send <sessionId> '继续' --queue` 追加待发消息，`flow agent queue <sessionId>` 查看队列。通过 `flow agent show <sessionId> --json` 检查 `session.turn`。支持补充时用 `--now --turn-id <当前回合ID>`，需要打断重发时用 `--interrupt --turn-id <当前回合ID> --yes`。停止指定回复用 `flow agent stop <sessionId> --request-id <requestId>`。
- 切换到原生界面可用 `flow agent switch <sessionId> terminal`，返回用 `flow agent switch <sessionId> chat`。可恢复性由智能体协议决定。直接启动原生 CLI 可用 `flow agent launch --agent codex --surface terminal --prompt '检查入口文件'`，用返回的 `terminal.id` 读取屏幕。
- 切回聊天时请检查 `session.surface`。若返回 `terminalWarning`，原终端仍然保留。先核对终端中运行的任务。只有确定可关闭且返回了令牌，才使用 `flow agent switch <sessionId> chat --confirm-terminal-close <token>`。如果任务已变化或确认过期，请重新检查终端，原令牌不可复用。

## 终端、文件和页面

```powershell
$t = (flow terminal create --title '检查' --json | ConvertFrom-Json).result.terminal.id
flow terminal send $t --text 'git status --short' --enter
flow terminal wait $t --for idle --idle-ms 1500 --timeout 10
flow terminal read $t --screen
flow terminal split $t --direction vertical
flow ports --fresh
```

`terminal read` 默认返回最近一段原始日志。持续读取时，把结果的 `nextCursor` 原样传给下一次 `--cursor`。游标按 UTF-16 代码单元计数。终端只保留有限历史，`--screen` 用保存的输出还原可见文本。`terminal wait --for output --text '完成'` 等待指定文本，`idle` 等待输出静默，`tui-idle` 等待屏幕稳定，`exit` 等待进程退出。静默和屏幕稳定都不能保证命令成功。`terminal send --ctrl-c` 向终端发送中断，`terminal close <ID> --yes` 关闭终端。

```powershell
flow file search 'TODO'
flow file open README.md --line 1 --column 2 --focus
flow file open-changed --mode both
flow file diff README.md --staged
flow review add README.md '请补充启动依赖' --line 1
flow review list
flow worktree status
flow browser open http://127.0.0.1:5173
flow browser list
flow browser wait --timeout 10
```

- 路径相对所选工作区。先用 `flow file read README.md --json` 获取 `result.file.version`，再用 `flow file write README.md --text-file .\updated.txt --file-version <原版本>` 保存。版本冲突后先重读。`review edit` 和 `review rm` 同样需要最新的 `--revision`。
- `file open` 和 `file open-changed` 默认在后台打开标签，加 `--focus` 会切换到新标签。批量打开支持 `edit`、`diff` 和 `both`，默认处理前 50 个文件，可用 `--limit` 指定 1 至 200。`file diff <路径> --focus` 在工作台打开该文件的改动。
- 浏览器命令使用 `browser list` 返回的标签 ID。`flow browser switch <标签ID>` 切换到指定标签页。省略 ID 时使用当前打开的浏览器标签。`flow browser screenshot <标签ID> --output .\page.png` 保存截图，目标文件必须尚未存在。`back`、`forward`、`reload` 和 `close` 使用同一个 ID。

## 插件

`flow plugin list --json` 查看插件、站点与连接状态。用 `flow plugin tools meshy --json` 查看当前可用工具，再运行 `flow plugin call meshy get_balance --json` 验证余额查询。API Key 只在桌面设置中填写。

文件操作支持 `--worktree`。生成、文件传输和外部工具请求需在已连接的 Flow 桌面端逐次确认。调用超时先用 `flow plugin logs meshy --json` 和 `list_tasks` 核查已有任务。安装、更新和权限控制见[插件指南](plugins.md)。

## 任务和协作

`flow ticket list`、`flow plan list`、`flow workflow list`、`flow bot list`、`flow room list`、`flow pipeline list` 和 `flow gate list` 可查看工作台中的记录。使用 `flow <命令组> --help` 查看创建、更新和执行选项。

`flow rpc workflow.catalog.list --json` 可以查看可视化节点和图模板。`opencv-workspace` 读取项目截图，`opencv-acceptance` 使用内置样图。参见 [OpenCV 自动验收的 CLI 示例](opencv-acceptance.md#cli-与-agent)，其中演示了预演、执行、读取本次判定和归档报告。

在已经有提交的 Git 测试仓库中，将以下内容保存为 `tasks.json`。`requestId` 用于避免重复分派，开始另一批任务时换一个新值。

```json
{
  "requestId": "review-demo-01",
  "title": "检查入口",
  "goal": "列出入口依赖",
  "tasks": [
    {
      "id": "entry",
      "title": "检查入口",
      "prompt": "检查入口文件和直接依赖",
      "providerId": "mock",
      "policy": "plan_readonly",
      "dependsOn": []
    }
  ]
}
```

```powershell
$run = (flow orchestration dispatch --plan-file .\tasks.json --json | ConvertFrom-Json).result.run
flow orchestration show $run.id
flow orchestration wait $run.id --timeout 90
```

`pause` 和 `resume` 控制后续派发，`stop`、`retry` 可以指定单个任务。多人操作时，传入读取到的 `--control-version` 和当前的 `--attempt-id`，避免操作已经变化的任务。取消整批任务用 `flow orchestration cancel <runId> --yes`。

## 让智能体发现 Flow CLI

`flow skills get flow-cli` 可离线阅读随当前版本打包的 [技能说明](../apps/cli/skills/flow-cli/SKILL.md)。在希望启用技能的项目根目录运行以下命令。先查看目标路径，再确认写入。

```powershell
flow skills install flow-cli --local --dry-run
flow skills install flow-cli --local --yes
flow skills installed --agent codex
flow skills installed --agent antigravity
```

默认目标是共享目录 `.agents/skills/flow-cli/SKILL.md`。带 `--local` 时写到当前目录下，省略时写到当前用户的主目录下。用 `--agent codex,claude` 等选项可以改用指定智能体的技能目录。目录根据 Flow 输入框使用的同一份目录表选择，命令只写 Markdown 文件。已打开的会话可能需要重新加载才能看到新技能。

升级 Flow 后可以运行 `flow skills update flow-cli --local --dry-run`，确认后将 `--dry-run` 换成 `--yes`。移除用 `flow skills uninstall flow-cli --local --yes`。更新和移除时保持与安装时相同的 `--local` 和 `--agent` 选项。遇到手工编辑过的文件、目录链接或同名外来技能时，Flow 会保留原内容并报告冲突。

## 脚本调用和排错

```powershell
flow --help
flow agent send --help
flow skills get flow-cli
flow skills installed --agent codex
flow diagnostics memory
flow agent-context --json
flow schema files.read --json
flow rpc files.read --worktree current --path README.md --json
flow events --follow --since 0 --timeout 10 --json
flow completion powershell | Out-String | Invoke-Expression
```

- `agent-context` 包含命令、别名和 RPC 参数契约，和 `schema`、`skills get`、`completion` 一样可离线使用。补全脚本支持 PowerShell、Bash 和 Zsh，上面的命令只对当前 PowerShell 生效。
- `skills installed` 从指定智能体的工作区目录和会话目录中只读查找可用技能，不执行技能内容。`diagnostics memory` 列出 Flow 服务的内存用量和各终端缓存的 UTF-8 字节数，不包含终端正文。
- RPC 也可用 `--input-json`、`--input-file payload.json` 或 `--input-file -`。文件中使用 API 原始字段名，例如 `{"worktreeId":"实际ID","path":"README.md"}`。CLI 会补充方法名 `type` 并校验参数。移除、关闭终端和取消分派等操作需要 `--yes`，直接调用 RPC 也会校验。
- 普通 `--json` 成功返回 `{"ok":true,"result":...}`，失败返回 `{"ok":false,"error":{"code":"...","message":"..."}}`。退出码 0 表示命令执行成功，等待命令还应检查 `result.outcome`。用法错误退出码为 2，运行错误为 1。
- `--stream --json` 和 `events --follow --json` 每行输出一个 JSON 对象。聊天帧可能包含 `queued`、`accepted`、`progress`、`summary`、`tool`、`delta`、`replace`。按 `requestId` 归并，`delta` 追加正文，`replace` 替换正文。最后读取带 `ok` 的结果。
- `events` 默认读取最近 50 条。`--since <seq>` 从下一条开始按序号递增读取，`--limit` 限制每页数量。`more` 为真时，传入 `--since <nextSince>` 继续。`--follow` 自动追完尚未读取的记录并持续订阅。中断后可从已处理的 `seq` 继续。
- 如果旧服务不支持新接口，先保存工作并退出旧版，再打开同一版本的桌面端。若提示实例不匹配，用 `flow status --port <端口> --data-dir <目录>` 核对，避免向另一个工作区发送命令。

## 实现和验证

命令注册和参数解析位于 [apps/cli/src](../apps/cli/src)，[共享 RPC 定义](../packages/shared/src/rpc.ts) 在构建时生成 CLI 参数契约。`npm run test:cli` 在临时目录中验证启动器、服务发现、Git、终端、审批、聊天流和 Electron 桌面联动。

交互参考了 [Orca v1.4.322 CLI 源码](https://github.com/stablyai/orca/tree/v1.4.322/src/cli)、[对话状态组件](https://github.com/stablyai/orca/blob/v1.4.322/src/renderer/src/components/native-chat/conversation/turns/NativeChatWorkingStatus.tsx) 及本机 Orca 1.4.326 的命令帮助。支持范围以 `flow agent-context --json` 列出的 Flow 本机接口为准。
