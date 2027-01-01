# Flow 的 Agent 原生可视化工作流

设计基线 · Flow 0.1.8，仓库快照 `62c279f`

> **实现进度**　节点图已经接入桌面端、工作流引擎、SQLite、CLI 和会话 MCP。[OpenCV 自动验收](opencv-acceptance.md) 已作为首个视觉测量扩展交付。本文保留原始设计与后续目标。当前可用节点、命令、限制和扩展步骤见[节点工作台使用与开发指南](workflow-studio.md)。任意项目插件执行、工作区文件恢复仍属后续工作。

**沿用现有工作流入口、React Flow、服务端调度和 SQLite。把节点能力、数据传递、运行历史和预览拆开。** 第一版用一条无需模型密钥、无需 Python 的工作流验证框架。OpenCV 自动验收使用相同的节点契约，后续可接入测试报告、浏览器截图和 3D 工具。

## 1. 用户会得到什么

用户在项目里输入「检查这份变更说明有没有遗漏验收条目，整理成报告交给我复核」。Agent 从节点目录选能力，生成一张可编辑的草图。人能逐项核对输入、权限、输出与预计影响，修改错误的连接，运行到指定节点，或从历史结果新建分支。

```mermaid
flowchart LR
  A[选择变更说明] --> B[提取条目]
  B --> C[逐项检查]
  R[验收清单] --> C
  C --> D[整理报告]
  D --> E[人工复核]
  B --> F[字数统计]
```

字数统计是独立消费者，用于验证分支之间是否错误地互相影响。提取和整理可先用确定性节点，随后可切换为声明相同端口的 Agent。检查成功执行、发现条目缺失、人工要求修改可以同时成立。

| 操作 | 用户看到的结果 | 约束 |
| --- | --- | --- |
| 单击节点 | 右屏跟随，检查器显示用途、实际输入来源、输出和最近状态 | 预览只读，不触发运行 |
| 按 `1` 或 `2` | 指定输出送入左屏或右屏。选择历史版本时保留另一屏 | 绑定具体尝试与端口，不能跟随“最新结果”漂移 |
| 点击节点下方的版本号 | 底部展示该节点的历次尝试、差异、耗时和消耗 | 失败、取消和已清理的结果有明确标记 |
| 点「从这个结果继续」 | 先在图上标出复用、恢复、失效、待确认和冲突，再创建分支 | 不覆盖原分支，不自动重跑，不改本地文件 |
| 对当前节点说「把检查改严格」 | Agent 提出参数差异，标明检查和报告会更新，字数统计保留 | 改验收条件单独授权，不能由受检 Agent 自行放宽 |
| 新增一种检查工具 | 搜索可添加，自动出现参数表单、端口、说明和预览 | 普通扩展通过注册实现，无需修改画布或调度算法 |

### 工作台

沿用 [Fusion 的双查看器](https://www.blackmagicdesign.com/products/davinciresolve/fusion) 和 [Color 的版本对比](https://www.blackmagicdesign.com/products/davinciresolve/color) 思路。上方双屏，下方横向节点图，右侧检查器，底部节点版本条。支持拖拽分隔线，`Shift + Space` 查找，`F` 适应画布，`X` 交换双屏。首版仅图像支持划像。对比器按两份输出类型选择，类型不同仍可独立查看。

- 节点常驻短标题、类型、缩略图或图标、状态符号、结果摘要、输出版本和双屏指示点。悬停看一句话用途，选中后检查器首行固定用途，不随运行被日志替换。
- 检查器优先展示「输出」，其后是「输入与参数」「运行记录」。输入可直接跳到生产它的具体节点版本。多输出节点可按端口选择，单次输出的多个候选与多次执行的历史分别展示。
- 提案审阅时画布叠加新增、删除和受影响连接。上方仍显示现有结果，预测结果单独标为估计。状态同时用文字与图形表达。大图按缩放级别收起摘要，缩略图按可见范围加载。
- 草稿撤销、历史预览、运行分叉、文件恢复是四类不同操作。每个节点都有历史入口。没有产出时提供「回到执行前」，不能伪造一份历史结果。

## 2. 框架结构

```mermaid
flowchart TB
  UI[桌面画布与检查器] --> API[工作流应用服务]
  CLI[CLI] --> API
  MCP[会话内 Agent 工具] --> API
  API --> Plan[校验与变更规划]
  Catalog[节点目录与类型契约] --> Plan
  Plan --> Review[宿主授权与版本复验]
  Review --> Draft[保存定义或创建分支]
  Review -->|明确执行| Engine[现有 WorkflowEngine]
  Engine --> Executor[执行器注册表]
  Executor --> Host[Agent / 命令 / 人工门 / 受控工具]
  Engine --> Store[尝试记录与不可变产物]
  Store -->|只读查询| API
  Store -->|状态增量与产物引用| UI
  UI --> View[预览器与比较器注册表]
```

**核心只负责共同行为。** 解析版本、校验端口、规划执行范围、授权、调度、记录尝试和归档产物。领域算法放在执行器中。桌面通过类型选择渲染器。模型、画布和 CLI 都不直接改 SQLite。

### 扩展边界

| 扩展点 | 注册内容 | 核心提供的默认行为 |
| --- | --- | --- |
| 节点目录 `NodeCatalog` | 稳定类型 ID、版本、用途、搜索词、参数 Schema、端口、风险声明 | 搜索、自动表单、连线提示、Agent 能力发现 |
| 执行器 `ExecutorRegistry` | 宿主审核的实现或受控工具映射，精确版本、能力要求 | 输入校验、取消、超时、进度、日志、输出验收 |
| 产物类型 `ArtifactTypes` | 类型 ID、结构版本、载荷约束、摘要方式、可选迁移 | 不可变引用、按需读取、缩略图、权限、清理 |
| 展示 `ViewerRegistry` | 支持的类型与表示方式、可选比较器 | 通用文本、JSON、文件元数据和下载入口 |
| 模板与子图 | 可复用图、公开端口、版本、参数映射 | 首版只展开模板。后续子图固定调用版本、隔离命名空间 |
| 触发器 | 手动、命令行，后续可扩展项目事件 | 只提交标准运行请求，不绕过授权和调度 |

**把“写一个节点”的成本按能力分级。** 组合已有节点只需模板。接入已有受控工具只需声明输入输出映射、参数和风险。全新算法需要宿主适配器或隔离工作进程。只有通用预览表达不了的交互才增加桌面渲染器。

首版使用编译期注册的宿主模块。现有插件清单 `LocalPluginManifest` 为声明式，贡献项只有 prompts 和 MCP。后续扩展清单协议时，可允许插件贡献节点描述和已授权工具绑定。项目 JSON 不携带可执行 JS、任意模块路径、React 组件、凭据或授予权限的字段。清单声明不能降低宿主判定的风险。禁用或卸载时仍可查看原始图和已保存结果。

## 3. 图、节点、执行器的最小契约

以下是设计草案。建议先放进 `packages/shared/src/workflow/`，执行器保持在服务端，渲染器保持在桌面。用命名空间字符串和版本扩展新类型，不为每种算法改一次全局枚举。

```ts
type TypeRef = { id: string, major: number }
type Port = { key: string, type: TypeRef, optional?: boolean, many?: boolean }
type Effect = "model" | "workspace.read" | "workspace.write" |
  "network" | "billable" | "external.write" | "human"
type Spec = {
  type: TypeRef
  revision: string                 // 精确实现版本
  title: string
  purpose: string                  // 仅界面和目录说明
  paramsSchema: JsonSchema          // 可序列化，限制支持的 Schema 子集
  inputs: Port[]
  outputs: Port[]
  effects: Effect[]
  reuse: "deterministic" | "explicit" | "never"
}
type NodeInstance = { id: string, type: TypeRef, params: JsonObject }
type Endpoint = { node: string, port: string }
type Edge =
  | { kind: "data", from: Endpoint, to: Endpoint, order?: number }
  | { kind: "control", from: string, to: string,
      when: "succeeded" | "passed" | "accepted" }
type GraphV2 = {
  schemaVersion: 2
  nodes: NodeInstance[]
  edges: Edge[]
  presentation?: Record<string, { x: number, y: number, label?: string, note?: string }>
}
```

- `schemaVersion` 描述文件格式，定义修订号用于并发控制，节点主版本决定端口契约，执行器精确版本用于可复现性。运行冻结解析后的版本、参数默认值、端口及权限策略版本。旧实现缺失时仍能读取历史，重新执行必须显式迁移或恢复兼容实现。
- `edges` 是 V2 拓扑唯一来源。调度依赖从数据边与控制边的并集推导并去重。数据边传引用，控制边做条件判断。旧版 `dependsOn` 转成 `succeeded` 控制边，不凭名字猜测数据。旧 Agent 摘要拼接保留在兼容适配器。
- 校验图大小、唯一 ID、参数、不存在的端口、方向、类型、数量、必填输入、重复边、自环与组合环。首版只允许类型和主版本完全匹配，转换通过显式转换节点。多输入按稳定顺序聚合。条件均满足才运行，条件确定不成立标记跳过并传播原因。缺失必需数据或权限则阻塞，不能永久等待。
- `presentation` 与参数分离。旧版 `config.description` 和 `title` 都可能作为提示词回退值。迁移时先固化实际使用的提示词，不能因修改展示名称而改变 Agent 行为。布局变更不参与执行指纹。
- `plan` 只检查结构、版本和影响，不调用模型、运行用户代码或预先执行插件。模板展开也要重新校验。未知节点保留原始定义供查看和修复，运行前拒绝未解析的实现。

### 受控执行上下文

```ts
interface ExecutionContext {
  runId: string
  attemptId: string
  signal: AbortSignal
  inputs: Readonly<Record<string, readonly ArtifactRef[]>>
  read(ref: ArtifactRef, maxBytes: number): Promise<Uint8Array>
  emit(port: string, value: ArtifactDraft): Promise<void>
  progress(message: string, fraction?: number): void
  // 只按授权注入所需能力，受限进程通过宿主代理调用
  tools?: ScopedToolClient
  workspace?: ScopedWorkspace
}
type Outcome =
  | { state: "succeeded", verdict?: "pass" | "fail" }
  | { state: "failed", errorCode: string, message: string }
  | { state: "waiting", question: GateRequest }
interface Executor {
  execute(ctx: ExecutionContext, params: JsonObject): Promise<Outcome>
}
```

`emit` 先暂存，宿主验证输出端口、类型、大小、结构和归属。成功前校验所有必需输出，失败也封存可用的诊断证据。等待人工输入时持久化等待点，释放执行资源。取消由宿主持有，迟到回调不得覆盖已终止尝试。类型接口本身不提供进程隔离，任意第三方代码不能直接装入主进程。


## 4. Agent 如何使用这套框架

**同一份图，三种入口。** 人拖动连接、Agent 提交补丁、CLI 导入定义，最终使用同一套解析、规划和执行服务。坐标属于界面，Agent 引用稳定的节点 ID 和端口 ID。模型能查询目录、试算方案和解释失败，服务端负责判断修改是否合法、谁能批准以及何时执行。

| 建议命令 | 返回值或动作 | 权限 |
| --- | --- | --- |
| `workflow.catalog.list`、`workflow.graph.get` | 当前会话可用的节点定义、示例和图修订 | 项目只读 |
| `workflow.node.history`、`workflow.artifact.read` | 分页尝试、输入来源、摘要、缩略图或受限片段 | 按项目、工作区和产物逐项校验 |
| `workflow.plan.create` | 接收图补丁、局部执行或分支意图，返回差异、失效原因、开销与风险 | 可提案，不会执行节点 |
| `workflow.plan.apply` | 复验已授权计划，保存定义或新建只含结果引用的分支 | 宿主确认或显式策略授权 |
| `workflow.run.start`、`resume`、`cancel` | 兼容现有入口。新运行可带已确认计划和执行范围 | 独立执行权限，续跑也要重查授权 |
| `gate.resolve` | 对当前证据签署人类决定 | 受信任的评审者，不能由被审节点自批 |

命令名与参数为建议，后续由 `FlowCommand` 和 `FlowCommandResultMap` 统一定义。MCP 适配器只暴露会话获准的子集，不能将整个命令总线直接暴露给模型。

### 一次真实的图修改应如何表达

用户要求在提取结果后加一条字数统计支线。下面示例针对尚未添加统计节点的版本。

```json
{
  "workflowId": "change-review",
  "expectedVersion": 12,
  "baseSnapshotId": "s17",
  "intent": {
    "op": "patch",
    "edits": [
      {
        "op": "addNode",
        "node": {
          "id": "count",
          "type": { "id": "example.word-count", "major": 1 },
          "params": {}
        }
      },
      {
        "op": "connect",
        "edge": {
          "kind": "data",
          "from": { "node": "extract", "port": "items" },
          "to": { "node": "count", "port": "items" }
        }
      }
    ]
  }
}
```

1. 服务端按当前会话解析项目与工作区。核对基准修订，完整应用补丁到临时图，验证类型、端口、能力、环和策略。整组修改原子接受或拒绝。
2. 规划器返回 `planId`、有效期、计划摘要、变更前后、按节点列出的动作与原因、资源和费用估计。这个例子仅新增 count，不重做已完成的检查与报告。旧人工意见归档，新分支不能继承放行权。
3. 用户在图上审阅。核对变更与启动执行使用两个动作。服务端在提交时重新检查定义版本、分支头、输入集合、工作区和授权。过期返回冲突和差异，不能静默覆盖其他窗口。
4. `requestId` 保障相同提交只产生一份结果。审批令牌由宿主绑定操作者、计划摘要、证据指纹和有效期。普通补丁不能携带批准状态、任意执行路径、凭据或权限提升。
5. 执行时向 Agent 提供输入摘要和可读取的产物引用。大图、日志、历史对话按需提取。展示调用过的工具、输入摘要、产物、用时和费用。工具返回的文字只作数据。

**Agent 的三种角色。** 搭图助手可查图和提案。执行节点按自身契约读取输入并提交结构化输出，模型输出不符合 Schema 时记录失败。观察助手可读取证据、对比尝试和解释失效原因。角色分别授权。后续可将具名子图作为工具提供给 Agent，限制深度、调用次数、超时和预算，禁止递归自调用。

## 5. 节点输出、历史和分支

### 不可变产物

产物引用至少含 `artifactId, projectId, producerAttemptId, port, type, schemaVersion, digest, byteLength, mediaType, availability`。内部存储键不暴露给模型。一个尝试可以有多个端口，每个端口可输出多份产物。输入清单记录目标端口、来源尝试、来源端口、具体产物、摘要和顺序。

| 首版支持 | 预览 | 比较 |
| --- | --- | --- |
| 文本、Markdown、日志 | 限长、分页、脱敏、错误位置 | 行差异 |
| JSON 和结构化报告 | 树形视图、摘要、表格 | 字段及条目变化 |
| 图片、文件集合 | 缩略图、元数据、按需打开 | 并排、划像、文件列表差异 |
| 代码补丁、测试结果 | 文件清单、变更块、失败用例 | 两版差异、新增失败、已修复 |
| 未识别的自定义类型 | 安全元数据、可用的标准表示、受控下载 | 有兼容表示才启用比较 |

先根据产物类型及版本选择精确查看器，再回退到标准表示和安全元数据。预览器只负责读取，不产生业务副作用。HTML、模型文件和日志不能在桌面主上下文中执行。工作区文件归档时校验归属、真实路径、大小和格式。历史预览不能重新打开可能已变动的同名文件假装原结果。

### 建议的存储增量

保留 `workflow_runs.definition_json` 和 `workflow_step_journal`。前者冻结定义，后者按运行与步骤记录已完成状态。当前快照查询仅保留最近 50 条及未结束运行，节点历史应走单独的分页查询。

| 新增记录 | 关键字段与约束 |
| --- | --- |
| `workflow_node_attempts` | `attempt_id, run_id, node_id, ordinal, executor_revision, fingerprint, input_manifest, execution, verdict, started_at, ended_at`。同一运行节点的序号唯一，终态不可改写。 |
| `workflow_artifacts` | `artifact_id, project_id, attempt_id, port, type, digest, bytes, storage_key, preview_key, availability`。内容存应用数据目录，SQLite 仅存轻量索引。 |
| `workflow_snapshots` 与 `workflow_snapshot_refs` | `snapshot_id, parent_id, source_run_id, frozen_definition, node_id, selected_attempt_id, validity, reason`。记录本次采纳来源，首版小图可存完整引用映射。 |
| `workflow_plans` | `plan_id, actor, base_revision, base_snapshot, digest, expires_at, request_id, applied_result`。提交请求有唯一约束。 |
| `workflow_effect_receipts` | 对有外部副作用的步骤保存请求标识、远端任务 ID、回执状态、费用。超时先核对旧请求。 |

写入顺序为创建尝试、执行并暂存、验证内容、原子安装产物、数据库事务提交终态及清单、事务成功后推送增量。事务失败留下的无引用内容可延迟清理。按项目做配额与保留策略，固定的版本、被分支引用的产物和正在等待审批的证据受保护。已清理的内容保留元数据和原因。

事件至少带 `runId, attemptId, nodeId, sequence`。桌面按尝试去重和排序，重连时先取快照再补事件。并行节点完成时以最新分支头增量合并引用，不能让后完成的节点覆盖兄弟节点。大型二进制文件不进入快照广播。

### 恢复与选择性执行

| 意图 | 规划结果 |
| --- | --- |
| 预览历史尝试 | 只读，不改变活动快照 |
| 回到执行前 | 从所选节点的历史输入状态开分支，目标与受影响下游待更新 |
| 从历史结果继续 | 取回指定尝试及其匹配的输入闭包，保留独立路径，失效受影响的后继 |
| 只运行这个节点 | 必须已有兼容输入。缺少时返回需要补齐的具体列表 |
| 运行到这里 | 仅补齐必要的失效祖先，再执行目标 |
| 从这里更新下游 | 按选定范围更新后继。汇合节点的另一路输入缺失时列为前置需求，不擅自扩大范围 |
| 恢复文件 | 展示单独的文件差异、冲突与目标工作树，独立确认 |

**失效算法**　按节点 ID 比较新旧图，参数、实现版本、输入绑定和条件变化都以消费端为起点。对旧图和新图分别求后继并取并集，处理删除节点、断线和重接。按拓扑顺序复验受影响路径。缓存指纹包含节点类型与精确实现版本、规范化执行参数、有序输入指纹、相关工作区内容、环境与策略依赖。位置、颜色和用途文案不影响指纹。控制条件与人工决定即使数据相同也要重新校验。

- 纯计算可按指纹复用。模型和非确定性工具允许明确选取旧产物，重新运行产生新尝试。命令默认按有副作用处理，除非宿主能证明其约束。人工批准、发布和扣费动作不自动重放。
- 取回历史结果遇到不兼容图、缺失产物、共享上游版本冲突或会改变当前验收条件时，列出冲突。可选择按旧版完整图开分支，或用当前规则重新计算。不能悄悄删掉后来新增的检查。
- 首版新分支保存为快照，用户选择运行后才建立新 `runId`。将采纳结果作为带 `sourceAttemptId` 的只读引用提供给调度器，不伪造一次执行。调度器只枚举计划内的节点，范围外标记为未选中。原运行的日志不清空。
- `resume` 沿用原运行的冻结定义和已完成日志。`fork` 创建新历史分支。崩溃恢复把未确定步骤标为中断，先查询外部回执。不能将「没有成功记录」解释为「没有执行过」。
- 文件恢复优先在隔离工作树中应用明确的补丁或快照。现有 `isolated_child` 从基准提交创建，不能假设它能看到上游未提交的改动。输入文件必须显式传递。共享可写工作树要互斥。普通文件夹首版仅恢复产物与图，不承诺文件级回滚。

**三组状态独立存储。** 执行状态回答「是否算完」，业务判定回答「是否达标」，人工决定回答「是否接受」。`succeeded` 可以携带 `verdict=fail`，诊断节点仍可运行。只有 `passed` 条件允许进入要求达标的步骤。`accepted` 需要与本次证据匹配的有效批准。现有旧图的普通依赖仍保持完成即继续的语义，不把任意选项字符串推断为批准。


## 6. 现有代码如何接入

| 当前入口 | 必要改动 |
| --- | --- |
| [共享领域](../packages/shared/src/domain.ts) 与 [RPC](../packages/shared/src/rpc.ts) | 新建 `workflow/` 子模块并从共享入口导出。V1 保持原类型。V2 由 `schemaVersion` 判别，区分草稿、冻结图、运行尝试与产物。 |
| [工作台](../apps/desktop/src/components/workflow/WorkflowStudio.tsx) | 现有 React Flow 画布拆出 ViewerDock、GraphCanvas、NodeInspector、AttemptStrip、PlanReview。选择态、查看器来源和草稿由桌面保存，执行态来自服务端。 |
| [双图比较](../apps/desktop/src/components/ui-review/UiCompareCanvas.tsx) | 提取并排、滑杆、翻看和同步缩放能力作为通用图片查看器。 |
| [工作流引擎](../apps/server/src/workflow/workflowEngine.ts) | `validateDagNodes` 现检查 ID、依赖、环。增加编译器生成端口绑定和调度依赖。将 `runSingleNode` 的类型分支移入内置适配器，保留取消、等待和唤醒机制。 |
| [SQLite](../apps/server/src/db/sqliteStore.ts) | 追加表与索引。保留 `getRunDefinition`、`upsertJournalEntry` 和恢复行为。新结果以引用传递，`outputPreview` 只作显示摘要。 |
| [导入](../apps/server/src/projectSpace/files.ts) 与 [镜像](../apps/server/src/workflow/workflowFile.ts) | 更新格式识别、字段解析、规范化、内容摘要、信任预览和写回。测试跨版本往返和外部修改保护。 |
| [工作区恢复](../apps/server/src/sessions/workspaceCheckpoint.ts) 与 [Git](../apps/server/src/git/worktreeManager.ts) | 复用冲突校验与隔离能力。大型产物独立归档，避免把会话文件快照当作媒体仓库。 |
| [应用服务入口](../apps/server/src/server.ts)、[Agent 桥](../apps/server/src/plugins/agentBridge.ts)、[CLI](../apps/cli/src/methods.ts) | 增加统一服务的薄适配器，更新 CLI 参数与帮助。新执行路径纳入现有 Git 忙碌检查、工作区互斥和租约失效机制。 |
| [插件契约](../packages/shared/src/plugins.ts) 与 [清单解析](../packages/shared/src/plugin-node.ts) | 保持 v1 只贡献提示词与 MCP 的约束。新版节点贡献项只能绑定宿主认可的能力，版本、信任与工具授权分别检查。 |

### 建议目录

```text
packages/shared/src/workflow/
  graph.ts          catalog.ts        artifacts.ts       commands.ts
apps/server/src/workflow/
  compiler.ts       planner.ts        registry.ts        workflowService.ts
  workflowEngine.ts attemptStore.ts    artifactStore.ts   effectReceipts.ts
  executors/        adapters/         migrations/
apps/desktop/src/components/workflow/
  WorkflowStudio.tsx   canvas/     viewers/     inspector/     history/     proposals/
```

### 兼容与发布

1. **先保护旧行为。** 为 `agent_task`、`shell_verify`、`decision_gate` 建兼容适配器，保持 Agent 提示、命令退出码、日志、审批和断点续跑一致。当前 JSON DAG 中 `team_round` 和 `code_step` 缺少独立执行分支，会进入默认完成路径。旧定义清楚标注旧语义，V2 没有明确执行器的节点拒绝运行。不能把一次占位完成当成真实工具成功。
2. **引入独立的 V2 格式。** 建议使用 `.flow/workflows/<name>.flowgraph`，内容为 JSON，以免旧客户端按 V1 解析后丢弃新字段。增加文件扫描、数据库存储和导入预览支持。旧 `.dag.json` 默认保留，用户明确升级生成新副本。只有语义可完全表示时才导出 V1。旧数据库缺少完整证据的历史只能预览实际已有内容。
3. **分阶段启用。** 控制「新画布」「V2 图编辑」「分支执行」「Agent 提交提案」四项能力。先只读投影，再开放写操作。关闭开关时保留已有快照和产物，已启动的运行继续按冻结版本处理。旧运行不回填臆测的产物。
4. **限制首版。** JSON DAG 支持静态连线与条件。TypeScript 工作流先通过具名步骤显示只读轨迹和产物，不在编辑器中执行未知工厂函数。动态循环、子流程任意跳转和外部副作用撤销后置。

## 7. 以后如何增加能力

### 一个普通扩展的开发步骤

以「统计提取条目的字数」为例。注册 `example.word-count@1`，输入 `flow.items@1`，输出 `flow.report@1`。参数用 Schema 描述。实现只读条目并提交标准报告的处理器。添加目录注册和三个契约测试，覆盖正常输入、错误类型和取消。默认报告查看器已经可用，无需新增 React 组件、RPC 命令、数据库列或调度分支。

**什么时候需要修改核心**　新算法、新表单参数、新模板不需要改核心。新的系统权限、新的控制流语义、跨机器调度或新的进程隔离方式需要明确的宿主设计与版本升级。把扩展的边界说清楚，避免第一版就建设无法验证的通用插件平台。

**独立设计验证**　纯 Node.js 内存样例将变更说明和验收清单分别拆为条目，另有检查和报告节点。加统计支线时，原 6 个节点复用，只执行 1 个。把检查改为区分大小写后，只有检查和报告重算，独立统计继续复用，旧报告仍可读。11 项测试覆盖扩展注册、纯规划、历史保留、版本、端口、环和错误输出等。此验证只覆盖单值数据边和纯计算，未验证生产端的持久化、审批、真实 Agent 调用和运行隔离。

### 独立扩展 OpenCV

基础框架可以独立工作。内置视觉扩展现已支持单对静态截图。仅在预演需要执行测量的节点时检查本机 Python 和 OpenCV 环境。多视角图集采集仍可在输入侧扩展。

| 扩展节点 | 输入 | 输出 | 由谁负责 |
| --- | --- | --- | --- |
| 基准截图、候选截图 | 内置样图或工作区相对路径 | 各一份归档图片 | `flow.sample-image` 或 `flow.workspace-image` |
| OpenCV 测量 | `baseline`、`candidate`、容差和忽略区域 | 测量数据。尺寸相同时另有差异图和掩码 | `flow.opencv-measure` 调用独立的 Python 进程 |
| 视觉判定 | 测量数据、变化占比和像素数上限 | 标准报告与独立的 `verdict` | `flow.visual-check` 在宿主中执行 |
| 验收报告 | 标准报告 | 可复制的文本 | `flow.report` |
| 人工复核（可选） | 报告文本 | 独立的人工决定 | `flow.review` |

使用同一份归档输入时，修改判定上限仅影响规则和依赖它的后继。修改候选图、通道容差或忽略区域后需要重新测量。工作区截图默认每次重新读取，复判历史结果时显式勾选「复用归档截图」。没有 OpenCV 的机器可打开图、查看归档图像和 JSON，或复用测量结果重新判定。算法指标由视觉扩展定义，调度器和 SQLite 表结构保持通用。

## 8. 开发顺序与验收

| 合并单元 | 交付物 | 合并前必须证明 |
| --- | --- | --- |
| PR 1　契约与兼容 | 旧行为回归、V2 类型与编译器、目录、内置适配器 | 原工作流与续跑通过。缺少执行器、无效端口、错误类型、循环和越权均有可定位错误。 |
| PR 2　产物和尝试 | 受控输入输出、失败证据、事务与分页历史 | 重试保留旧尝试。进程中断、取消、迟到回调和清理不会产生假成功。 |
| PR 3　只读工作台 | 横向图、双屏、版本条、检查器、通用预览 | 一次选择看到用途与实际输出。两版可固定比较。预览触发的执行次数为零。 |
| PR 4　可编辑与可回退 | V2 镜像、连线校验、影响预演、分支与三种运行范围 | 只改检查条件可保留统计。删除边会失效。冲突输入禁止混用。新分支不沿用旧批准。 |
| PR 5　Agent 共创 | 目录发现、上下文、受限补丁、图上审阅和 CLI / MCP 适配 | 相同补丁由桌面或 Agent 提交得到相同影响。过期、重复提交、缺少预算或授权均正确处理。 |
| PR 6　扩展开发验证 | 示例扩展、注册说明、兼容测试、禁用与版本升级 | 新增独立的文本统计和测试报告节点，不改核心代码。卸载扩展后历史仍能浏览。 |
| 视觉验收 | OpenCV 扩展与样本测试 | 测量与判定分离。通用框架测试无需安装图像库，实测流程覆盖归档复判、重新读图与环境故障。 |

将 [生命周期测试](../apps/server/src/taskLifecycle.test.ts)、[现有工作台测试](../apps/server/src/workbench.test.ts) 和 [项目空间导入测试](../apps/server/src/projectSpace/projectSpaceService.test.ts) 纳入回归。新增编译器、规划器、存储、插件契约和桌面端到端测试。首轮可用性验证看三件事，用户能否快速说清某个节点做什么、能否确认左右屏分别来自哪个版本、能否在执行前说出哪些节点会被重跑。

**首个里程碑**　让「输入文本 → 提取条目 → 规则检查 → 生成报告 → 人工复核」跑通，另加一条独立的统计支线。后续以视觉验收验证复用边界，修改阈值可沿用原始测量，替换工作区文件则需要读取最新输入。
