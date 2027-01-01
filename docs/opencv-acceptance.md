# OpenCV 自动验收

在 **自动化 · 工作流 → OpenCV 自动验收** 中，从内置样图或工作区截图创建一张可编辑的节点图。确认运行后，Flow 在本机对比两张已生成的截图，归档原图、测量数据、差异图、掩码和报告。整个模板无需模型账号。截图采集由项目自己的测试或渲染工具完成。

```mermaid
flowchart LR
  A[基准截图] -->|baseline| M[OpenCV 测量]
  B[候选截图] -->|candidate| M
  M -->|metrics| C[视觉判定]
  C -->|report| R[验收报告]
  R -. 可选 .-> H[人工复核]
```

## 第一次运行

1. 在空白页点「使用 OpenCV 自动验收模板」。已有工作流时，打开左上角「工作流列表」，点「OpenCV 自动验收」。
2. 保留「内置样图」、变化占比上限 `0.1` 和通道容差 `12`，点「创建节点图」。上方双屏显示输入，图中有 5 个节点。此时尚未执行。
3. 点「运行整图」，在预演中核对 OpenCV 和 NumPy 版本、通道容差和验收上限，再点「确认运行」。若运行环境缺失，参见下文的环境配置。
4. 选中「OpenCV 测量」，右屏默认显示差异图。点「数据」可看原始计数与变化范围，点「掩码」可核实具体变化像素，点「对比原图」可并排、滑动或翻转查看两张原图。
5. 底部的「视觉判定 · 未达标」可直接打开判定依据。「验收报告」是可复制的文本。「已完成」表示工作流执行结束，业务结论由「视觉判定」给出。

**预期结果**　两张 800 × 560 的搜索界面截图中，有 7,170 / 448,000 个像素超过通道容差。变化占比约 1.6004%，超过 0.1%。变化外接矩形为 `214,234,365,93`。这是特意保留的差异，方便第一次运行就看到证据。

试一次复判。在「视觉判定 → 输入与参数」把占比上限改为 `2`，按 `Ctrl+S`，选择「运行更新」。预演应沿用两张样图和测量记录，只执行判定和报告。确认后本版通过，上一版仍保留未达标的结论。也可把「候选截图」改为 `search-before.png`，重新测量后应为 0 个变化像素。

## 换成项目截图

在创建窗口选「工作区截图」，输入相对路径，如 `screenshots/baseline.png` 和 `screenshots/candidate.png`。可用文件建议列表和方向键选图。被项目忽略、未进入索引的文件可以手填路径。已有项目截图工作流可在两个「读取图片」节点中直接修改路径。两张图使用相同视口、像素密度、字体、渲染环境与稳定的应用状态，能减少无关差异。

| 目标 | 操作 |
| --- | --- |
| 验收刚生成的新截图 | 选「重新运行」。即使路径不变，也会从工作区重新读取并归档。 |
| 同一对历史截图改阈值 | 修改「视觉判定」并保存，点「运行更新」，勾选「复用归档截图」。核对来源和沿用的三个节点。此次结果仅适用于那对归档截图。 |
| 调整通道容差或忽略区域 | 修改「OpenCV 测量」并保存。需要重测，勾选归档时可沿用历史输入。 |
| 从历史测量继续 | 在测量节点底部选中一次记录，点「从此结果继续」，创建分支后单独确认运行。兼容的上游截图和测量结果随分支保留。 |
| 阻止未通过的后续操作 | 连接「视觉判定」到目标节点的控制口，选择「验收通过」。保留报告的数据边，便于在未达标时阅读原因。 |
| 人工再确认 | 创建时勾选「报告后追加人工复核」。无论自动判定是否通过，报告完成后都会等待人工决定。两份结论分别保存。 |

要让人工只复核自动验收通过的结果，在保留「验收报告 → 人工复核」数据线的同时，追加「视觉判定 → 人工复核」控制线，条件选「验收通过」。可用内置样图验证两条路径。默认上限下仍会生成未达标报告，人工复核会被跳过。把上限调至 `2%` 后复判，运行会停在「待复核」。人工要求修改时，原始自动判定仍可追溯。

输入路径、上游类型或实现发生不兼容变化时，Flow 会拒绝使用不完整的归档做复判。结果栏的「沿用归档截图」标出复用数量。报告显示两份输入的文件名和各自 SHA-256 的前 12 位，测量数据中的 `sources` 保留完整摘要。回退和分支只影响图参数及结果来源，不覆盖工作区截图。

## 怎样读懂规则

| 参数 | 默认值 | 解释 |
| --- | --- | --- |
| `tolerance` | `12` | 整数 0–254。单个像素各通道绝对差的最大值 **大于** 容差时才计为变化。差值恰好等于容差时不计。 |
| `ignoreRegions` | 空 | 最多 32 个矩形，每行 `x,y,宽,高`，原点在左上角，单位为原图像素。重叠区域只排除一次。 |
| `maxChangedPercent` | `0.1` | 0–100，单位为百分数。`0.1` 表示 0.1%。以 `变化像素 × 100 ÷ 有效像素` 和上限直接比较，显示舍入不参与判定。 |
| `maxChangedPixels` | `0` | 整数，0 表示关闭额外的数量上限。要严格要求零变化，将占比上限设为 0。 |

尺寸相同且满足全部已启用上限时通过，等于上限也通过。**尺寸不同直接判为未达标**，报告显示两组原始尺寸，此时没有变化计数、差异图或掩码。图片解码失败、区域越界或无有效像素属于执行错误，会暂停运行，不会产生通过结论。

**忽略时间戳等动态内容**　在「OpenCV 测量 → 输入与参数」点「框选忽略区域」，在候选图上拖出矩形。边栏显示原图坐标，底部列出将排除的像素数。点「应用到参数」后检查草稿并保存。工作区图片需要先执行候选截图节点获得归档。也可手动输入 `0,0,120,32`，忽略左上角宽 120、高 32 的区域。不要用忽略区域遮住待验收的功能。

**差异图**使用灰度候选图作底，红色表示变化，黄色轮廓便于定位，蓝色表示忽略。背景过大时会简化为纯色。**掩码**保留原始尺寸，白色表示变化，黑色表示未变，灰色表示忽略。轮廓不计入变化像素数。

## 本机环境

只有重新测量才需要 Python。打开图、读取已归档的产物、基于原测量复判都可在没有 OpenCV 的机器上进行。环境预演会用独立进程检查导入和 PNG 编解码，不会读取项目截图或自动安装软件。

Flow 优先使用 `FLOW_OPENCV_PYTHON` 指向的 Python 解释器绝对路径，否则在宿主的 `PATH` 中查找。Windows 会避开 Microsoft Store 占位程序。以下 PowerShell 示例为 Flow 创建专用虚拟环境，已能通过预演时可跳过。

```powershell
$venv = Join-Path $env:LOCALAPPDATA 'Flow\opencv-venv'
python -m venv $venv
$env:FLOW_OPENCV_PYTHON = Join-Path $venv 'Scripts\python.exe'
& $env:FLOW_OPENCV_PYTHON -m pip install opencv-python-headless numpy
& $env:FLOW_OPENCV_PYTHON -I -B -c "import cv2, numpy; print(cv2.__version__, numpy.__version__)"
```

在同一终端中启动 Flow，或将 `FLOW_OPENCV_PYTHON` 配置为用户环境变量并重启 Flow 及其本地服务。请使用受信任的解释器。子进程使用 `-I -B`，只在用户级 `site-packages` 中安装的包可能不可见。预演后环境版本变化时需要重新预演。

支持静态 PNG、JPEG 和 WebP，每张 ≤ 6 MiB，宽高均 ≤ 8,192，总像素 ≤ 9,437,184。保留原始像素网格，不自动缩放、对齐或旋转。灰度、三通道、四通道输入统一为 8 位 BGRA，16 位输入按 257 折算。颜色通道按透明度预乘，同时比较透明度，避免完全透明的隐藏颜色造成误报。该算法适用于像素级回归，语义正确性和可用性仍需单独评估。

## CLI 与 Agent

可把对应的文件复制到 `.flow/workflows/` 中，通过项目的「重新扫描 .flow 配置」审阅并导入。`workflow.catalog.list` 通过 `templates` 提供相同的图，同时保留原有的 `example` 文本示例。

| 可导入文件 | 模板 ID | 输入来源 |
| --- | --- | --- |
| [工作区截图验收](examples/opencv-workspace.flowgraph) | `opencv-workspace` | 两个可编辑的工作区相对路径 |
| [内置样图验收](examples/opencv-acceptance.flowgraph) | `opencv-acceptance` | Flow 随附的示例，适合验证运行环境 |

聊天 Agent 获得节点图授权后，可查阅节点、提交容差或阈值的修改提案。修改和运行仍分别确认。

以下 PowerShell 7.3+ 示例假设已在 Flow 中打开项目，当前终端位于其工作区，`flow` 已连接到同一实例。示例会新建一份工作流，使用项目中已有的两张图片。先按需修改相对路径。

```powershell
$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
function Invoke-FlowGraphRpc([string]$Method, [hashtable]$Body) {
    $bodyJson = $Body | ConvertTo-Json -Depth 25 -Compress
    $reply = flow rpc $Method --input-json $bodyJson --json | ConvertFrom-Json
    if ($LASTEXITCODE -ne 0 -or !$reply.ok) { throw "Flow 调用失败 $Method $($reply.error.message)" }
    $reply.result
}

$tree = (flow worktree current --json | ConvertFrom-Json).result.worktree
$catalog = Invoke-FlowGraphRpc 'workflow.catalog.list' @{}
$graph = ($catalog.templates | Where-Object id -eq 'opencv-workspace').graph
$files = @{ baseline = 'screenshots/baseline.png'; candidate = 'screenshots/candidate.png' }
foreach ($inputNode in $graph.nodes | Where-Object { $files.ContainsKey($_.id) }) {
    $inputNode.params.path = $files[$inputNode.id]
}
$wf = (Invoke-FlowGraphRpc 'workflow.save' @{
    projectId = $tree.projectId
    name = '项目截图验收'
    kind = 'graph_v2'
    graph = $graph
}).workflow
$request = @{
    workflowId = $wf.id
    expectedVersion = $wf.version
    worktreeId = $tree.id
    plan = @{ range = @{ scope = 'all' } }
}
$plan = (Invoke-FlowGraphRpc 'workflow.run.plan' $request).plan
$plan | Format-List
```

核对将执行的节点、读取权限、环境版本、复用来源与阻塞项。确定要运行后再执行下一段。检查的是本次运行的 `check.verdict`，不能只查最近一次成功记录。未完成、超时或缺少判定时按错误处理。

```powershell
if ($plan.blocked.Count) { throw ($plan.blocked -join ' ') }
$request.digest = $plan.digest
$started = (Invoke-FlowGraphRpc 'workflow.run.start' $request).run
$deadline = (Get-Date).AddMinutes(3)
do {
    Start-Sleep -Milliseconds 500
    $record = (Invoke-FlowGraphRpc 'workflow.graph.get' @{
        workflowId = $wf.id
        runId = $started.id
    }).run
} while ($record.status -eq 'running' -and (Get-Date) -lt $deadline)
if ($record.status -ne 'completed') { throw "验收执行未完成 $($record.status) $($record.error)" }
$check = $record.nodes | Where-Object nodeId -eq 'check'
$report = ($check.artifacts | Where-Object port -eq 'report').id
(Invoke-FlowGraphRpc 'workflow.artifact.read' @{ workflowId = $wf.id; artifactId = $report }).value
if ($check.verdict -ne 'pass') { throw '截图未通过自动验收' }
```

再次验收时可沿用 `workflowId` 和 `worktreeId`，核对最新定义版本，重新预演并使用新的 `digest`。默认不指定 `sourceRunId`，每次读取最新文件。明确需要历史复判时才同时指定 `plan.sourceRunId` 和 `plan.useArchivedInputs = $true`。`measure` 的 `metrics`、`diff`、`mask` 以及 `report` 的 `text` 都能通过 `workflow.artifact.read` 读取。

## 开发与回归检查

- [节点和模板](../packages/shared/src/workflow/opencv.ts)声明端口、参数、默认预览、区域校验和布局。
- [宿主执行器](../apps/server/src/workflow/graph/opencv.ts)负责结果校验、判定与报告。[子进程适配器](../apps/server/src/workflow/graph/opencvWorker.ts)仅启动随 Flow 发布的 [Python 测量脚本](../apps/server/assets/workflow/opencv_measure.py)。它通过标准输入接收两张归档图和参数，不接收工作区路径或任意命令。预演超时 15 秒，测量超时 60 秒。取消会终止该进程。
- [节点工作台](workflow-studio.md)说明如何接入其他图像来源、报告和复核节点。

在仓库根目录执行以下命令。默认测试不要求系统有 Python。`FLOW_OPENCV_TEST=1` 会启用真实测量用例。桌面检查始终需要 OpenCV，使用临时项目、独立配置和本机测试服务，截图输出到 `output/playwright/opencv-*.png`。

```powershell
$env:FLOW_OPENCV_TEST = '1'
npm test -- apps/server/src/workflow/graph packages/shared/src/workflow
npm run test:opencv
node scripts/flow-cli-check.mjs
```
