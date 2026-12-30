# Flow 插件与 Meshy 3D

## 首次使用

1. 在桌面端打开「设置 → 插件」。也可以按 `Ctrl+K` 搜索 Meshy。插件总开关默认开启，内置 Meshy 默认停用。
2. 启用 Meshy 3D。选择与账号或密钥匹配的国际站 `mcp.meshy.ai` 或中国站 `mcp.meshy.cn`。切换站点会清除旧站点的本机凭据和工具缓存。
3. 点「登录 Meshy」在系统浏览器里授权，或选择「使用 API Key」。Flow 只在验证并发现可用工具后保存凭据。登录链接五分钟内有效，可以取消。
4. 点「打开工具台」，展开 `get_balance` 并运行。可在返回数据中核对余额、价格和下载额度。工具台根据当前服务的工具清单生成表单，可以单独关闭工具。
5. 保持「允许智能体调用」开启，在已选工作区点击「在对话中试用」。检查查询额度的草稿后手动发送。没有兼容的智能体时，可先在「设置 → 智能体」配置聊天程序。

Flow 使用 [Meshy 官方远程 MCP](https://docs.meshy.ai/zh/api/remote-mcp) 的两个站点。无需复制 Codex 或 Antigravity 的配置。参考了 [Meshy for Codex](https://docs.meshy.ai/en/webapp/plugins/codex/introduction) 和 [Antigravity 插件](https://github.com/meshy-dev/meshy-antigravity-plugin) 的工具组织、报价、文件传输和任务恢复方式。

## 在聊天里建模

可以先发一条只读请求。

> 用 Flow 的 Meshy 插件查余额、剩余下载次数和可用模型。先不要生成或下载。

确认账号无误后，再说明用途、面数、输出格式和预算。

> 为俯视角游戏做一把木剑，目标 1500 面。先给我白模方案和实际能查到的报价。等我确认后再创建，完成时告诉我任务 ID，并询问是否把 GLB 保存到 assets/props/sword.glb。

Flow 会显示服务域名、发起方、工具、工作区和本次参数。付费任务先实时读取 `get_balance`。只有明确列出的报价才会显示数字。费用未知时仍可选择拒绝。停用余额查询后，付费创建会被阻止。

| 操作 | 工具 | Flow 的处理 |
| --- | --- | --- |
| 账户与任务 | `get_balance`、`get_account`、`get_task`、`list_tasks`、`list_animations` | 只读会话可用。单独关闭任意一项后，下一轮将不再提供它 |
| 建模与细化 | `text_to_3d_preview`、`text_to_3d_refine`、`image_to_3d`、`multi_image_to_3d` | 每次调用先核对参数和费用，白模与细化分别确认 |
| 贴图、拓扑与尺寸 | `texture_model`、`remesh_model`、`resize_model` | 核对模型、分辨率或目标面数后单次确认 |
| 参考图与浮雕 | `text_to_image`、`image_to_image`、`image_to_relief` | 按单个任务确认 |
| 骨骼与动作 | `check_rigging`、`rig_model`、`animate_model`、`text_to_motion`、`video_to_motion` | 按单个任务确认 |
| 输入和交付 | `create_upload`、`download_model` | 需要工作区，单独确认上传与下载 |

表中 22 项是 Flow 支持的上限。服务实际返回、账号权限和本地禁用名单共同决定可调用项。选择「测试连接」可重新发现工具。API Key 缺少某项授权时，该调用会失败。请根据[官方工具权限表](https://docs.meshy.ai/zh/api/remote-mcp)核对权限。

### 文件和异步任务

- `create_upload` 在 Flow 中只接收 `path`。给出工作区相对路径，Flow 根据文件扩展名和实际字节数申请上传，用户确认后只向指定的受支持存储地址执行一次 PUT。可以传 PNG、JPG、JPEG、WebP 图片（最多 20 MB）或 GLB、glTF、OBJ、FBX、STL 模型（最多 100 MiB）。返回 `upload_id` 后可填入图片建模或贴图工具。
- 生成任务第一次省略 `request_id`，由 Flow 分配 UUID v4。保留 `requestId` 与 `taskId`，两者用途不同。遇到超时或中断，先核对 `list_tasks` 和「调用记录」。只有重试同一请求时才复用原 `request_id`。退出或停止等待不会撤回远端已接受的任务。
- 如果需要先确定外观，可用 `text_to_image` 生成参考图。`get_task` 返回可用的图片地址后，工具台能预览最多四张受支持的图片（每张最多 8 MiB）。选择「用此图建模」会填入 `image_to_3d` 参数，需另行确认。智能体可将 `images` 中类型为 `image` 的 `reference` 传给 `image_url`。引用在内存中最多保留十分钟，源链接可能更早过期。失效时重新查询任务。缩略图仅供预览。
- 「查询进度」发起一次只读查询。任务处于等待或处理中时，可以点「跟踪至完成」。每次查询结束后间隔 5 秒，支持 `wait_seconds` 的服务还会在服务端等待。终态、失败、手动停止和离开工具均会结束跟踪。也可以从「调用记录」再次查询同站点任务。
- `download_model` 接收任务 ID、格式和可选的 `path`，默认写入 `assets/meshy/<任务ID>.<格式>`。目标必须在工作区内，不能覆盖已有文件。单个下载上限为 512 MiB。ZIP 内容保留为 `.zip`，不自动解压。可直接预览 Flow 支持的模型，例如 GLB。下载可能消耗套餐次数。

## 权限与存储

- 插件采用当前 Flow 数据目录的设置，同一实例中的项目共用。文件操作限定在本次选择或聊天绑定的工作区。插件总开关、单插件开关、智能体授权、工具开关各自生效。
- 仅为 Flow 直接聊天的兼容程序提供 `flow_plugins`。Codex 使用临时启动参数，Claude Code 使用临时 MCP 配置，Antigravity 等 ACP 程序使用 `session/new`、`session/load` 或 `session/resume` 的 `mcpServers`。具体可用性取决于客户端对 MCP 的实现。原生终端、后台 Bot 和编排任务不自动获得这组权限。
- 每轮聊天只获得当轮的工具清单和临时访问票据。工具名为 `插件ID__工具名`，例如 `meshy__get_balance`。会话结束、插件关闭、清单变化或权限撤回会使原授权失效。重新开启后从下一轮生效。访问票据与 Meshy 凭据分开保管。
- Flow 只向收到确认请求的桌面连接接受该次答复。拒绝、断连、取消、等待超过两分钟或没有连接桌面端时，不提交需要确认的操作。CLI 的 `--yes` 只适用于管理操作，不能替用户确认一次工具调用。
- Meshy 登录采用 PKCE 和本机回调。Windows 下凭据由当前用户的 [DPAPI](https://learn.microsoft.com/en-us/windows/win32/api/dpapi/nf-dpapi-cryptprotectdata) 保护，并绑定插件指纹和服务地址。其他平台仅在进程内保留凭据。停用保留已保存的连接，断开会清除本机凭据，远端授权管理仍在服务商账户中。
- 每个插件保留最近 100 次调用的工具名、结果状态、时间、时长及适用的工作区、会话、站点、任务和请求标识。插件日志不保存提示内容、文件正文、密钥或签名链接。聊天程序仍可能保留用户消息和工具结果。Flow 的本机服务和常规终端沿用系统用户权限，请只在可信环境运行。
- 已安装的第三方插件默认不向智能体开放。其远程工具不论名称都按外部调用处理，必须逐次确认。远端工具返回的数据和插件文本均应按外部输入处理。

## 开发和安装

Flow 参考 [Orca 1.4.327 插件清单](https://github.com/stablyai/orca/blob/v1.4.327/docs/reference/plugin-manifest.md)、[授权状态](https://github.com/stablyai/orca/blob/v1.4.327/src/shared/plugins/approval/plugin-consent-state.ts) 及本机 Orca 同版本的插件管理流程。当前提供 Flow 自己的声明式清单、来源快照、本地模板、HTTPS MCP、按指纹审批、开关和调用记录。Orca 的可执行 Worker、JavaScript、编辑器面板和任意生命周期脚本不在本版范围内。

### 本地清单

在桌面点「从目录安装」，选择 [游戏道具简报](../examples/plugins/prop-brief/flow-plugin.json) 所在文件夹。核对清单和工具后点「确认安装」。本地模板只在内存替换 `{{变量}}`，不会启动外部程序。

```json
{
  "manifestVersion": 1,
  "execution": "declarative",
  "id": "prop-brief",
  "name": "游戏道具简报",
  "description": "生成一份建模需求。",
  "version": "1.0.0",
  "contributes": {
    "prompts": [
      {
        "name": "draft",
        "description": "准备道具简报",
        "template": "用{{style}}风格设计一件{{subject}}。"
      }
    ]
  }
}
```

`flow-plugin.json` 为 UTF-8 常规文件，最大 64 KiB。标识用小写字母开头，最多 22 个小写字母、数字或连字符。`flow` 与 `meshy` 及其连字符前缀保留。工具名以字母开头，最长 36 个字符，不区分大小写去重。模板变量名以小写字母开头，可含小写字母、数字或下划线。每个模板最多 16 个变量，每个变量最多 2,000 字符。

### 第三方 MCP

在 `contributes` 中可以加入 `mcp`。下面使用示意域名，开发时改成自己提供的公共 HTTPS 地址和实际工具名。

```json
{
  "mcp": {
    "url": "https://tools.example.org/mcp",
    "auth": "bearer",
    "tools": ["search_materials", "read_asset"]
  }
}
```

认证可选 `none` 或 `bearer`。不要把凭据放进清单或 URL。用户在 Flow 中单独配置密钥。服务应支持 [MCP Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)，通过 JSON 或 SSE 返回结果。只开放明确列出的工具，单个清单最多 32 个远程工具与 32 个模板。远程清单不能扩展宿主文件权限。第三方连接按公共地址检查，拒绝自定义端口、凭据、查询参数和重定向。

### 插件源与更新

「插件源」可选择含 `flow-plugin-catalog.json` 的目录或输入公开 HTTPS 清单地址。[示例插件源](../examples/plugins/flow-plugin-catalog.json) 使用 `catalogVersion: 1`、`name` 和内联 `plugins` 数组。单个来源最多 512 KiB、64 个清单。最多保存 16 个来源和 32 个非内置插件。

添加来源只保存快照。浏览后逐项检查并安装。更新来源时先「检查来源」再「更新快照」，随后单独检查插件更新。安装或更新时再次核对指纹。内容发生变化时需要重新授权智能体和连接服务，已禁用的同名工具保持关闭。移除来源会保留已安装插件。卸载插件会移除其凭据、设置和调用记录，保留源目录与下载文件。

## CLI

使用和服务同版本的 `flow`。从源码构建后也可用 `node apps/cli/dist/flow.mjs` 代替。创建和校验可离线运行，其余命令指向当前 Flow 实例。先检查 `flow status --json`，必要时指定 `--port` 和 `--data-dir`。

```powershell
flow plugin list --json
flow plugin enable meshy
flow plugin tools meshy --json
flow plugin call meshy get_balance --json
flow plugin call meshy get_task --args '{"task_id":"替换为任务ID"}' --json
flow plugin logs meshy --json
```

切换站点用 `flow plugin settings meshy --region cn --yes` 或 `--region global --yes`。在桌面重新连接，或用 `flow plugin login meshy --json` 获取一次性登录地址。`flow plugin refresh meshy` 测试连接。`--allow-agents=false` 关闭智能体授权，`--blocked-tools` 接收完整 JSON 数组。总开关使用 `flow plugin system --enabled=false` 和 `--enabled=true`。

```powershell
flow plugin create ./my-brief --name 建模简报
flow plugin validate ./my-brief --json
flow plugin inspect ./my-brief --json
```

检查上述清单、来源与指纹后，将下面的占位符替换为本次预览的 `result.fingerprint`。命令中的 JSON 参数适用于 PowerShell 7。

```powershell
flow plugin install ./my-brief --approve <已核对的指纹>
flow plugin call my-brief brief --args '{"subject":"木剑","style":"低多边形"}' --json
flow plugin update my-brief --json
flow plugin update my-brief --approve <新指纹>
flow plugin uninstall my-brief --yes
```

`flow plugin catalog inspect ./examples/plugins --json` 可预览本机示例源。使用 `flow plugin catalog add ./examples/plugins --approve <来源指纹>` 添加，然后运行 `flow plugin catalog list --json`。用指定条目的 `path`（形如 `catalog:<来源ID>/<插件ID>`）执行 `plugin inspect` 和 `plugin install`。`flow plugin catalog rm <来源ID> --yes` 移除快照。

## 验证

`npm run test:plugins` 编译应用，运行插件与审批测试，并在临时项目中启动 Electron、CLI 和离线服务。可在 `output/playwright/` 查看连接、生成确认、进度、调用记录、插件源和模型预览截图。测试凭据、费用与模型为本地样例，不代表真实云端结果。

已安装相应客户端时，构建后还可在独立的临时配置中运行以下检查。前四条以本地模拟服务代替模型和 Meshy，最后一条仅做原生 ACP 握手。

```powershell
node scripts/plugin-cli-check.mjs
node scripts/plugin-cli-check.mjs --readonly
node scripts/plugin-cli-check.mjs --exec
node scripts/plugin-cli-check.mjs --claude
node scripts/acp-local-check.mjs antigravity
```

执行 `npm run dist:win:nsis` 后，可为上述 `plugin-cli-check.mjs` 命令增加 `--packaged`，用打包目录中的服务与 MCP 进程复测。例如 `node scripts/plugin-cli-check.mjs --packaged --claude`。

真实账号验收可以从 `get_balance` 开始。使用专用测试工作区，先拒绝一次生成并核对远端任务没有增加。只在愿意支付当前报价时才允许生成。下载前检查目标与套餐剩余次数。
