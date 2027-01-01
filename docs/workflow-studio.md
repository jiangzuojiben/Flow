# Flow 节点工作台

在项目里打开 **自动化 · 工作流**。第一次可点「打开变更验收示例」，也可以点「新建节点图」从空白开始。已进入节点图时，左上角的「工作流列表」可以切换工作流或点「验收示例」新建一份示例。旧版 JSON DAG 和 TypeScript 工作流继续使用原有编辑器。

## 先跑一次离线验收

示例会在当前项目中新建工作流。它只用本地文本和人工复核，不调用模型。首次打开时，双屏显示两个输入节点的参数。运行前可核对文本或修改草稿。

1. 点「运行整图」。预演列出将执行的节点、需要的权限和复用来源。点「确认运行」才会开始。
2. 选「逐项检查」。右屏的报告应显示 **已覆盖 3 / 3 项**。在检查器切换输出端口，查看缺失条目的空列表。点「查看证据与决定」，核对报告后选择「接受」。
3. 点「Agent 提案」，选择离线示例「收紧规则，检查时区分大小写」。审阅 `ignoreCase` 的新旧值，点「采用修改」。此时只产生新修订，原来的运行结果仍可查看。
4. 点「运行更新」。预演中「逐项检查」「生成报告」「人工复核」需要重跑，其余 5 个节点可以复用。确认后，`导出 JSON` 与 `导出 json` 大小写不同，报告变为 **已覆盖 2 / 3 项**。复核可以选择「要求修改」。
5. 回到「逐项检查」，在底部选第一次结果，按 `1` 固定到左屏，再点第二次结果。两屏现在绑定不同的执行记录。查看旧记录时可以点「审阅并恢复参数」，核对后保存为下一版。恢复参数后需另行运行。

```mermaid
flowchart LR
  changes[变更说明] --> extract[提取条目]
  criteria[验收清单] --> requirements[拆分清单]
  extract -->|actual| check[逐项检查]
  requirements -->|required| check
  extract --> stats[字数统计]
  check -->|report| report[生成报告] --> review[人工复核]
```

**执行状态、检查判定和人工决定分别记录。** 一次执行可以正常完成，检查报告显示未达标，复核人也可以要求修改。如果某步只能在验收通过后执行，请显式增加「验收通过」控制条件。示例故意允许未达标的报告进入复核。

## 编辑与查看

| 想做的事 | 操作 |
| --- | --- |
| 了解节点 | 悬停查看简述，选中后在检查器看用途、输入来源、参数、输出和权限。「本次输入」可跳到提供该输入的具体执行。 |
| 添加节点 | `Shift+Space` 或「查找 / 添加」。可用名称、用途和类型 ID 搜索。按 `Enter` 添加首个匹配项，或从下方列表定位已有节点。 |
| 连接数据 | 从右侧方形输出拖到左侧三角形输入，也可在「输入与参数」选择上游。类型及主版本必须匹配。多值输入按顺序传入，可上移调整。 |
| 连接控制条件 | 拖动下方圆形端口，在「前置条件」中选择执行成功、验收通过或人工接受。所有前置条件都需满足，否则该节点及依赖它的节点跳过。 |
| 修改布局 | 拖动节点，「整理」自动分层，`F` 适应画布。拖动双屏下方的分隔线调整高度，双击复位。 |
| 修改草稿 | `Ctrl+Z` 撤销，`Ctrl+Shift+Z` 重做，`Ctrl+S` 保存。未完成的图可以保存。缺失输入、类型不符、循环依赖或未安装的节点会阻止执行。 |
| 对比输出 | `1`、`2` 将当前执行的指定端口固定到对应屏幕，`X` 交换双屏。点图钉解除固定。两屏都是图片时点「对比」，可并排、滑动或翻转，支持联动缩放。 |
| 追溯记录 | 底部切换同一节点的历次执行，检查器「记录」可以加载更早的记录。顶部下拉框可切换整次运行的冻结图或结果分支。 |

### 只运行必要的部分

- **仅此节点**重新执行选中节点。所需上游必须已经有兼容结果。
- **运行到这里**覆盖选中节点及其上游。补齐缺失输入并重新执行选中节点。
- **更新下游**重新执行选中节点及依赖它的下游。缺少范围外的输入时预演会说明原因，不会擅自扩大范围。
- **重新运行**发起全新运行。**运行更新**从已有运行复用符合条件的结果。预演会列出具体范围，以预演为准。

### 回退与分支

| 操作 | 作用 |
| --- | --- |
| 查看旧输出 | 读取旧产物，无执行、无写入。 |
| 审阅并恢复参数 | 把选定执行当时的参数差异提交为提案。适用于当前图仍有相同 ID 和类型的节点。采用后保存新版本，其他节点的配置不变。 |
| 回到执行前 | 预演新分支，选中节点及受影响的下游待重算。适用于失败、取消和希望更换参数的情况。 |
| 从此结果继续 | 请求保留这次节点的兼容结果，重新计算必要的下游。参数、上游或实现版本已变化时，预演可能拒绝复用。 |
| 继续 | 重试已暂停运行的未完成步骤，仍使用这次运行的冻结定义。 |

创建分支只记录来源和可复用的执行 ID。点击「运行分支」并确认后才会执行。旧运行保留，**不回滚 Git、工作区文件或外部操作**。工作区读取和模型输出只有在显式选择兼容结果时才允许复用。人工复核必须重新作出决定。等待复核期间如果保存了新版本，「查看证据与决定」会打开当时的冻结图，决定只归属于原运行。

## 节点目录

首版的节点和端口均为主版本 1。数据边传递完整产物，节点卡片只显示摘要。

| 类型 ID | 输入 → 输出 | 用途 |
| --- | --- | --- |
| `flow.text` | 无 → 文本 | 提供随定义保存的文本。 |
| `flow.lines` | 文本 → 条目 | 拆行、去空行，可去除列表前缀。 |
| `flow.join` | 多段文本 → 文本 | 按顺序和自定义分隔符合并。 |
| `flow.count` | 条目 → 报告 | 统计条目与字符数。 |
| `flow.check` | 实际条目、验收清单 → 报告、缺失条目 | 可选择忽略大小写与整行匹配，另有通过或未通过判定。 |
| `flow.report` | 报告 → 文本 | 将结构化报告排成可读文本。 |
| `flow.review` | 文本 → 人工决定 | 通过 Flow 的待决事项等待人工复核。 |
| `flow.agent` | 文本 → 文本 | 默认 `mock`。可选 Codex 或 Claude，按 `plan_readonly` 策略执行。 |
| `flow.workspace-image` | 工作区相对路径 → 图片 | 读取并归档 PNG、JPEG 或 WebP。 |
| `flow.image-info` | 图片 → 报告 | 读取归档的文件名、格式和字节数。 |
| `flow.sample-image` | 样图名称 → 图片 | 读取 Flow 随附的基准或候选截图。 |
| `flow.opencv-measure` | 基准图、候选图 → 测量数据、差异图、掩码 | 按原始尺寸比较，可调整容差和忽略区域。尺寸不同时仅输出测量数据。 |
| `flow.visual-check` | 测量数据 → 报告 | 应用变化占比和像素数上限，生成独立的 `pass` 或 `fail` 判定。 |

**自动验收截图**　在「工作流列表」中点击「OpenCV 自动验收」，选择内置样图或工作区截图。默认将两个输入连到「OpenCV 测量」「视觉判定」「验收报告」。选中测量节点可查看差异、掩码和数据，也可点「对比原图」。详细步骤、阈值含义和环境配置见 [OpenCV 自动验收指南](opencv-acceptance.md)。

**人工比较截图**　添加两个「读取图片」节点，分别填写当前工作区内的相对路径，如 `screenshots/before.png` 和 `screenshots/after.png`。保存、预演、确认，选中第一张后按 `1`，再选中第二张，点右屏「对比」。图片对比器中的 `1`、`2`、`3` 切换并排、滑动和翻转。

## 可导入的示例

把选中的 `.flowgraph` 文件复制到目标项目的 `.flow/workflows/`，从项目菜单点「重新扫描 .flow 配置」。核对图、权限和文件来源，勾选对应工作流并确认导入。导入完成后到节点工作台手动运行。

- [Agent 整理与人工放行](examples/agent-review.flowgraph) 演示两份文本按顺序合并，Agent 输出交给人工复核。选「要求修改」会跳过最后的条目提取。默认 Mock 回显输入，切换到真实模型才会生成摘要。
- [截图对比与人工复核](examples/image-review.flowgraph) 使用本仓库 `apps/server/assets/ui-review/` 下的两张搜索界面截图。导入到其他项目时请调整两个图片节点的路径。文件信息汇总后进入复核，人可以固定两张图并滑动比较。
- [OpenCV 内置样图验收](examples/opencv-acceptance.flowgraph) 默认应判为未达标。支持离线调整规则、复判和回退。
- [OpenCV 工作区截图验收](examples/opencv-workspace.flowgraph) 默认读取 `screenshots/baseline.png` 和 `screenshots/candidate.png`。可在两个图片节点中修改路径。

## 三种 Agent 协作方式

1. **请求提案**。在已保存的图中打开「Agent 提案」，选择 Codex 或 Claude，描述需求并点「请求提案」。本机适配器收到节点目录、图中参数、连接、选中节点和指令。Flow 按只读策略请求结构化结果。返回的修改必须通过宿主校验。也可以使用示例图里的离线建议练习审阅。
2. **授权聊天会话**。在同一面板选择同工作区支持 MCP 的普通聊天会话，启用授权。需开启插件总开关。下一轮起，该会话可查看指定版本的图并试算变更。每个会话一次只绑定一张图，重新授权会替换旧绑定。授权最长 30 分钟，更新图、关闭插件总开关或重启服务后失效，可手动撤销。
3. **在图中调用 Agent**。添加「Agent 分析」节点，并连接文本输入。执行时把上游文本及参数里的指令交给所选适配器。其答复是下游可读的文本产物。真实模型使用本机登录配置，可能产生费用。

聊天授权只暴露下表中的工作流工具。不要将访问令牌或密钥写入图、参数或输出。已有会话的其他工具、终端权限和用户主动执行的 CLI 命令仍由各自策略管理。

| MCP 工具 | 能力 |
| --- | --- |
| `workflow_catalog` | 查看节点、端口、参数及权限。 |
| `workflow_graph` | 查看已授权的图和版本。 |
| `workflow_history` | 查看同工作区、本版本节点的最近执行摘要。 |
| `workflow_preview` | 对整组提案做校验，返回受影响节点。 |
| `workflow_propose` | 提交待审阅提案。只读会话没有这个工具。 |

提案允许 `add`、`remove`、`set`、`connect`、`disconnect`。画布标出受影响的节点和增删连线。采用修改会保存新版本。MCP 工具没有直接应用、执行和批准人工复核的入口。

## 用 CLI 验证同一条路径

在已导入项目的工作区目录中，使用 PowerShell 7.3 或更高版本和运行中的本地 Flow。以下示例会新建一份工作流并运行到「逐项检查」。可用 [Flow CLI 指南](flow-cli.md) 查阅实例选择和 `--input-file` 用法。源码开发时可将 `flow` 替换为 `node bin/flow.mjs`。

```powershell
$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$tree = (flow worktree current --json | ConvertFrom-Json).result.worktree
$catalog = (flow rpc workflow.catalog.list --json | ConvertFrom-Json).result
$newGraph = @{
    name = "CLI 变更验收"
    projectId = $tree.projectId
    kind = "graph_v2"
    graph = $catalog.example
}
$body = $newGraph | ConvertTo-Json -Depth 20 -Compress
$wf = (flow rpc workflow.save --input-json $body --json | ConvertFrom-Json).result.workflow
$request = @{
    workflowId = $wf.id
    worktreeId = $tree.id
    expectedVersion = $wf.version
    plan = @{ range = @{ scope = "through"; nodeId = "check" } }
}
$body = $request | ConvertTo-Json -Depth 20 -Compress
$plan = (flow rpc workflow.run.plan --input-json $body --json | ConvertFrom-Json).result.plan
$plan | Format-List
```

核对 `execute`、`reuse`、`excluded`、`effects` 和 `blocked` 后再执行下一段。预演凭据 `digest` 在本服务内最多有效 15 分钟。修改范围、修订或复用来源后要重新预演。

```powershell
$request.digest = $plan.digest
$body = $request | ConvertTo-Json -Depth 20 -Compress
$run = (flow rpc workflow.run.start --input-json $body --json | ConvertFrom-Json).result.run
$run.id
```

执行是异步的。节点完成后读取本次产物。若返回的 `$attempt` 为空，请确认运行状态后再次查询。

```powershell
$history = (flow rpc workflow.history.list $wf.id check --json | ConvertFrom-Json).result
$attempt = $history.attempts | Where-Object { $_.runId -eq $run.id -and $_.status -eq "completed" } | Select-Object -First 1
if ($attempt) {
    flow rpc workflow.attempt.get $wf.id $attempt.id --json
    $report = $attempt.outputs | Where-Object { $_.port -eq "report" }
    flow rpc workflow.artifact.read $wf.id $report.id --json
}
```

查看图用 `workflow.graph.get`。分支预演使用 `plan.range.scope = "all"` 和 `plan.fork = { "attemptId": "…", "mode": "before" }` 或 `"after"`。把同一请求加上 `digest` 发给 `workflow.branch.create`，不会自动启动运行。再用 `plan.branchId` 预演并确认。`workflow.graph.assist`、`workflow.graph.access`、`workflow.graph.decide` 需要 CLI 的 `--yes`。可用 `flow schema <方法名>` 查看字段。

## 给扩展开发者

### 数据与代码边界

| 位置 | 负责的事情 |
| --- | --- |
| [共享类型](../packages/shared/src/workflow/types.ts) 和 [目录](../packages/shared/src/workflow/catalog.ts) | 节点类型与主版本、精确实现修订、用途、端口、参数、权限和复用策略。 |
| [图编译器](../packages/shared/src/workflow/graph.ts) | 校验、默认值、拓扑依赖、变更影响和提案操作。图的执行顺序由连线决定。 |
| [宿主注册表](../apps/server/src/workflow/graph/registry.ts) 和 [运行时](../apps/server/src/workflow/graph/runtime.ts) | 解析冻结实现、注入能力、读取完整输入、超时、输出校验和归档。 |
| [计划器](../apps/server/src/workflow/graph/planner.ts) 和 [工作流引擎](../apps/server/src/workflow/workflowEngine.ts) | 计算范围与复用、确认时复验、调度、复核等待和中断恢复。 |
| [工作流服务](../apps/server/src/workflow/graph/service.ts)、[MCP 工具](../apps/server/src/workflow/graph/agentTools.ts) 和 [RPC](../packages/shared/src/workflow/commands.ts) | 读取、提案、授权和审阅。 |
| [SQLite 归档](../apps/server/src/db/workflowGraphStore.ts) | 节点执行记录、产物、二进制去重、分支与提案。 |
| [桌面端](../apps/desktop/src/components/workflow/graph/GraphStudio.tsx) | 布局、编辑、预演、历史选择与双屏绑定。新产物有需要时在 [Viewers.tsx](../apps/desktop/src/components/workflow/graph/Viewers.tsx) 添加专用预览。 |

图定义 `kind: "graph_v2"` 使用 `schemaVersion: 2`。`nodes` 保存 `id`、`type: { id, major }` 和 `params`。`edges` 区分数据端口与控制条件。`presentation` 只保存坐标、标签与备注。移动节点、修改标签不影响计算结果。缺失实现时定义仍可读取，执行前需修复。

仓库镜像为 `.flow/workflows/*.flowgraph`，JSON 顶层由 `name`、`description`、`version` 和图的各字段组成。导入需走项目配置预览与执行授权。文件通过敏感值、路径和尺寸检查后才允许写回。检查失败时以界面显示的本机状态为准。镜像不含授权、运行记录和产物。插件总开关、聊天授权和模型凭据由宿主管理。

当前单图最多 128 个节点和 512 条边，每份提案最多 64 项操作。文本类单项输出的 JSON 上限为 256 KiB，单张图片最多 6 MiB。每节点输入的普通载荷合计最多 1 MiB，二进制合计最多 12 MiB。节点执行超时为 5 分钟，等待人工复核另计。取消可以阻止迟到结果进入归档。宿主扩展仍需遵循 `AbortSignal` 并清理自己的资源。

### 添加一个使用已有端口的节点

以「统一大小写」为例，首版通过编译期注册扩展。下列片段是开发示例，没有预装到目录。

1. 在 `catalog.ts` 的 `WORKFLOW_CATALOG` 添加声明。复用已有的 `text` 端口。检查器根据字段生成表单，目录和 Agent 使用相同的用途说明。

```ts
spec("example.case", "处理", "统一大小写", "把输入文本统一为大写或小写。", [text], [text], {
  upper: { type: "boolean", title: "转为大写", default: true },
})
```

2. 在 `registry.ts` 的 `executors` 增加对应宿主实现。每个输入键的值都是列表。执行器返回与端口对应的结构化值，宿主验证类型并生成产物引用。

```ts
"example.case@1": ({ inputs, signal }, params) => {
  signal.throwIfAborted();
  const value = asText(inputs.text[0]);
  return { outputs: { text: params.upper ? value.toUpperCase() : value.toLowerCase() } };
},
```

3. 更新实现语义时递增 `revision`。不兼容的端口变更使用新主版本。纯计算节点可以自动复用。读取工作区、调用模型或需要人工处理的节点必须声明对应能力，选择 `explicit` 或 `never`。仅仅读取工作区的无输入源节点可以声明 `snapshot`，默认重读，显式选择归档时复用。新执行器属于受信任的宿主代码，项目文件不能上传执行器。
4. 为新产物注册校验器和摘要。已有文本、条目、报告、图片和人工决定可以直接复用。新 JSON 类型默认显示转义后的 JSON。新增独立工具进程时，需另外约束它的路径、资源、超时和取消方式。
5. 在[共享测试](../packages/shared/src/workflow/graph.test.ts)和[宿主集成测试](../apps/server/src/workflow/graph/integration.test.ts)覆盖成功、无效输入、未声明输出、取消、复用和缺失实现。宿主测试包含额外节点注册的例子。

[OpenCV 节点声明](../packages/shared/src/workflow/opencv.ts)和[宿主实现](../apps/server/src/workflow/graph/opencv.ts)提供了带本机依赖的扩展示例。`previewPort` 指定优先预览的产物。`probe` 在预演时只对实际要执行的类型运行一次，版本信息随运行冻结。执行器接收 `environment` 并核对实测版本。`flow.visual-metrics@1` 与 `flow.report@1` 分离，修改验收规则可以沿用测量证据。

### 回归检查

在仓库根目录运行。`npm run test:workflow` 会先构建，再使用独立用户目录和临时工作区启动 Electron。离线示例不需要模型账号。截图保存在 `output/playwright/studio-*.png`。

```powershell
npm run typecheck
npm run typecheck:electron
npm run test:workflow
node node_modules/vitest/vitest.mjs run apps/server/src/workflow/graph packages/shared/src/workflow
node scripts/flow-cli-check.mjs
```

更多设计背景见[设计基线](agent-native-workflows.md)。
