---
name: flow-cli
description: 在用户要求操作 Flow 桌面工作台、Flow CLI、受管终端或智能体会话时使用。用于定位项目和工作树、跟踪回复与审批、打开文件、检查终端和管理 Flow 任务。
---

# Flow CLI

## 先定位实例与工作区

运行 `flow status --json`，核对 `result.runtime.dataDir`、当前目录与桌面选择。在 Flow 启动的进程中可用 `FLOW_CLI_COMMAND` 获取启动器的绝对路径。若服务未启动，按任务需要选择 `flow open` 或前台的 `flow serve`。带路径的 `flow open .` 可能导入项目并切换焦点。

`flow worktree current` 按当前目录定位，`active` 优先采用桌面选择。用 `flow worktree ps --json` 查看工作区及会话数量。同名条目用 `--worktree id:<ID>` 或 `--project id:<ID>` 消歧。创建工作树时，`--base-branch` 指定 Git 起点，`--parent-worktree` 设置看板层级。

## 与会话交互

- 先用 `flow agent list --json` 和 `flow agent read <sessionId> --json` 检查已有会话。新建前可用 `flow agent installed --json` 检查可用智能体。真实模型可能产生费用。
- 需要新建聊天时可用 `flow agent launch --agent codex --surface chat --prompt-file question.txt --json`，按任务替换智能体。需要原生终端时指定 `--surface terminal`，用返回的 `terminal.id` 跟踪输出。
- `flow agent send <sessionId> --stdin --json` 接收标准输入，忙碌会话会自动排队。保留返回的 `requestId`，使用 `flow agent wait <requestId> --timeout 60 --json` 等待这一条消息。需要过程时加 `--stream`。
- 检查 `result.outcome`。遇到 `timed_out` 时任务可能仍在运行。遇到 `needs_input` 时用 `flow approval list --session <sessionId> --json` 查看原问题和选项。只有在用户明确作出选择时才提交对应回答，然后继续等待原请求。
- 发送中断时用 `flow agent receipt <requestId或token> --json` 核对是否已经送达。回执不明时先查看会话和待发队列，避免重复执行。

## 文件、终端和任务

`flow file open <文件> --line 12` 和 `flow file open-changed --mode diff` 可在后台打开标签。仅当需要把用户带到目标时加 `--focus`。更新文件时沿用 `flow file read <文件> --json` 返回的版本。

`flow terminal list --json` 查找终端。用 `flow terminal read <ID> --screen` 查看当前可见文本，或用 `--cursor` 配合上次返回的 `nextCursor` 读取增量。发送命令时明确指定目标并用 `--enter` 提交。屏幕稳定或一段时间内没有输出都不能证明命令成功，应另行检查退出状态或预期结果。

`flow orchestration list --json` 查看多智能体分派，`flow orchestration show <runId> --json` 查看状态。涉及已有任务时核对当前控制版本和尝试 ID。审批、更改权限、发布、删除和中断操作都应遵守用户授权范围。

## 查阅本机版本支持的操作

`flow <命令> --help` 查看选项，`flow agent-context --json` 提供完整命令表。调用底层方法前可用 `flow schema <method> --json` 检查参数，再通过 `flow rpc <method> --input-file <JSON文件> --json` 执行。

读取 JSON 时检查 `ok` 以及 `result` 或 `error`。`--stream --json` 每行一个对象，以 `requestId` 区分请求。遇到 `delta` 追加文本，遇到 `replace` 替换正文，最后读取带 `ok` 的结果。
