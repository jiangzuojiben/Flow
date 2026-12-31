# 在 Flow 里找回正在做的事

2026-12-31 · Windows 桌面对照 · Flow 0.1.8（`ca2e1dc`）与 Orca 1.4.328

> 下文记录改动前的体验。开发后的操作见[会话中心使用说明](../README.md#会话中心)。在仓库根目录运行 `npm run build`，再运行 `node scripts/resume-tasks-check.mjs`，可用隔离的双项目样本复测搜索范围、九个同模型会话、最近访问、草稿保留和手动发送边界。

**先修复从搜索进入会话中心时丢失的范围和筛选，再改侧栏。** 当我选中 Docs 并搜索「待处理」时，想看到的是这个项目还有什么问题等我回答。按回车后，Flow 把我带回了全部项目的 11 个会话。这条路径可以先独立改，现有会话中心已经支持项目和状态筛选。

## 怎么测的

本轮是单人操作走查。用 Playwright 驱动本机安装的 Orca.exe 和 Flow 当前工作区构建的 Electron 应用，窗口内容区均为 1280 × 800，分别使用临时用户目录。通过 [Flow 桌面测试环境](../scripts/desktop-check-harness.mjs) 建立临时 Git 项目 Flow，Orca 的文件夹选择器返回同一个目录。安装版 Orca 的版本由本机 CLI 确认。下文 Orca 源码链接均指向核对过的 v1.4.328。

- Orca 跳过设置，查看两种侧栏样例、切换分组，添加项目，操作搜索、文件树、会话历史和新聊天。引导中的三条会话是 Orca 样例。没有登录或向模型发送任务。
- Flow 另加普通文件夹 Docs。在 Flow/main 保留一份未发送草稿，创建 9 个不同标题的 Flow Mock 会话。在 Docs 创建一个「发布说明」会话，注入一个待决策请求。从中选出 3 个 Flow/main 会话各跑一轮本地 Mock，得到 3 条未读。此时共 10 个已建会话，另有 1 份独立草稿。没有提交决策。
- 两端数据量不同。这里比较操作方式和信息呈现，不比较响应耗时、模型质量、默认用户习惯或真实项目中各状态的占比。下文数字仅描述这组样本。

## 第一轮建议

| 顺序 | 用户任务 | 实测阻碍 | 建议及验收 |
| --- | --- | --- | --- |
| 1 · 小 | 只看 Docs 的待处理 | 选择项目和输入状态后，两项条件都丢了 | 搜索候选写明「Docs · 待处理」，回车直接得到 1 行。切到 Flow 范围应为 0 行 |
| 2 · 小到中 | 确认今天还有几件事必须回应 | 「需要我 4」含 3 条已完成，「待处理 1」才是决策。看板又叫「待审批」 | 区分近期动态、待回应和异常。用同一个请求核对各入口，显示单位和状态 |
| 3 · 中 | 找回同模型的会话和草稿 | 7 个相同图标加「+2」，第 10 项草稿无独立位置 | 当前工作区按需展开带标题的列表。9 个会话和 1 份草稿均可定位，保留紧凑模式 |
| 4 · 中 | 不记得标题时继续工作 | 空搜索前 7 项被两个工作区和 5 个 Bot 占用 | 空查询先排最近打开的目标。第一个可选项能回到上一次有效上下文 |
| 5 · 探索 | 想好任务后再选项目 | Flow 空白页要求先选项目 | 先试未绑定的本地纯文本草稿，选项目后才允许发送。取消选项目时保留原文 |

规模为基于代码涉及范围的估计。前三项可分开交付。

### 1. 让搜索带着用户选好的条件打开

**复现**　按 `Ctrl+K`，在右上角选 Docs，输入「待处理」，唯一候选是「会话中心」。回车后选中「全部项目 / 全部 11」。改搜「未读」也只出现会话中心。搜「草稿」还出现两条设置结果。搜卡片原词「待决策」没有匹配，搜标题「发布说明」可以命中。

[Search.tsx](https://github.com/jiangzuojiben/Flow/blob/ca2e1dc55a5153652551d9922d44be4b67b8f5fb/apps/desktop/src/workbench/Search.tsx#L125) 把这些词放在命令关键词里，执行时只指定打开会话中心。[SessionCenter.tsx](https://github.com/jiangzuojiben/Flow/blob/ca2e1dc55a5153652551d9922d44be4b67b8f5fb/apps/desktop/src/workbench/SessionCenter.tsx#L143) 已支持从 saved 初始化范围与筛选，也会处理已移除的范围。这解释了为什么手动筛选可用，搜索进入却回到默认值。

- 仅对明确的状态词添加具名动作，传递当前项目或工作区范围。「待处理」「未读」「草稿」分别打开对应筛选。「待决策」应精确匹配决策请求，保留同名会话和消息结果。单独输入「会话中心」仍可浏览全部状态。
- 范围移除时显示失效提示。范围内没有匹配时保留空结果，明确提供「查看全部项目」。返回搜索恢复原词与范围，避免用户误把「结果标为已读」作用于全部项目。实测未执行批量标记。
- 在 [搜索回归](../scripts/search-experience-check.mjs) 中加入 Docs、Flow、已移除工作区、同名会话四种情况。验证落点、计数与返回状态。

### 2. 用同一套词说明什么需要回应

| 实测入口 | 样本结果 | 如何理解 |
| --- | --- | --- |
| 活动 → 仅看未读 | 4 行，待办 1 | 包含 3 条未读和 1 个待决策。保持待办可见有价值，按钮可改为「未读与待办」 |
| 会话中心 → 需要我 | 4 行，已完成在前，待决策在最后 | 实际按时间排列，建议改称「近期动态」 |
| 会话中心 → 待处理 | 1 个会话 | 此处还可能包括失败、队列暂停和离线 CLI。把异常与需要人回答的请求分开 |
| 看板 → 待审批 | 1 个工作区，卡片写着「待决策」 | 该筛选含多种请求。改为「待回应」，卡片保留具体类型 |

[Orca 的状态词](https://github.com/stablyai/orca/blob/v1.4.328/src/renderer/src/components/sidebar/threads/unified/thread-mark-words.ts#L19)把需要输入的情况单独标出来。[活动计数](https://github.com/stablyai/orca/blob/v1.4.328/src/renderer/src/components/activity/inbox/ActivityInboxHeaderCount.tsx#L25)还区分因打开而暂留的行。Flow 可沿用 [sessionRequests](https://github.com/jiangzuojiben/Flow/blob/ca2e1dc55a5153652551d9922d44be4b67b8f5fb/apps/desktop/src/workbench/sessionRequests.ts#L30) 的待回答、待审批、待决策分类，用 [sessionRows](https://github.com/jiangzuojiben/Flow/blob/ca2e1dc55a5153652551d9922d44be4b67b8f5fb/apps/desktop/src/workbench/sessionRows.ts#L111) 区分异常，并保留 [按时间排列的活动记录](https://github.com/jiangzuojiben/Flow/blob/ca2e1dc55a5153652551d9922d44be4b67b8f5fb/apps/desktop/src/workbench/sessionActivity.ts#L117)。落实到 [活动页](https://github.com/jiangzuojiben/Flow/blob/ca2e1dc55a5153652551d9922d44be4b67b8f5fb/apps/desktop/src/workbench/ActivityInbox.tsx#L184)、[看板](https://github.com/jiangzuojiben/Flow/blob/ca2e1dc55a5153652551d9922d44be4b67b8f5fb/apps/desktop/src/workbench/boardFilters.ts#L1) 和 [侧栏分组](https://github.com/jiangzuojiben/Flow/blob/ca2e1dc55a5153652551d9922d44be4b67b8f5fb/apps/desktop/src/workbench/workspaceList.ts#L38)。

**验收**　同一个会话放两条请求，分别标成「2 项请求」「1 个会话」「1 个工作区」。同一会话兼有未读和请求时只列一行。完成消息不增加待回应数。多条请求仍按到达顺序展示，不能因筛选切换而自动回答。

### 3. 让侧栏回答“哪个会话”

Orca 引导可在 Threads 与 Workspaces 之间切换，菜单允许按智能体状态、PR、项目分组。可借鉴的是[按需显示项目、工作区名和状态等字段](https://github.com/stablyai/orca/blob/v1.4.328/src/renderer/src/components/sidebar/threads/ThreadDisplayMenu.tsx#L34)。Flow 已能按状态分组工作区，用户仍要在同一工作区内辨认多个会话。

[Sidebar.tsx](https://github.com/jiangzuojiben/Flow/blob/ca2e1dc55a5153652551d9922d44be4b67b8f5fb/apps/desktop/src/workbench/Sidebar.tsx#L368) 对会话取前 7 个图标，剩余空间才给草稿。悬停有标题，点击「+2」实际打开当前工作区的 10 行，包含独立草稿。**草稿还在，侧栏没有提示它的存在。** 折叠 Bots 能腾出空间，无法解决图标相同的问题。

先让工作区行可展开。置顶待回应和未发送草稿，其余按最近打开排列，显示标题与状态，重复标题才补充模型或分支。折叠时改用「9 会话 · 1 草稿」。保留工作区数字快捷键的既有顺序，直接复用会话中心的行数据和定位逻辑。Bot 区保留手动折叠，避免强制迁移布局。

### 4. 空搜索先提供“继续上次工作”

Orca 的 Jump to 在刚添加项目后显示 Recent Workspaces。其[列表实现](https://github.com/stablyai/orca/blob/v1.4.328/src/renderer/src/components/worktree-jump/results/use-worktree-jump-palette-list-entries.ts#L126)还定义了 Recent Chats & Terminals。Flow 的[搜索列表](https://github.com/jiangzuojiben/Flow/blob/ca2e1dc55a5153652551d9922d44be4b67b8f5fb/apps/desktop/src/workbench/Search.tsx#L80)按工作区、Bot、会话依次装入，空查询时保持这个顺序。样本中「发布说明」排第 11，状态只显示 CHAT。

建议空查询首屏预留 3 至 5 行给最近打开的会话、草稿、文件和终端，按用户切换时间排序，后台消息不要抢占第一项。保留 Bot 分类与精确命令匹配。按项目筛选后不混入别的项目，关闭或删除的目标不得误开同名对象。

**返回路径也要说清楚。** 在 Flow 打开 Docs 的发布说明，`Ctrl+Alt+←` 能回到 Flow/main 的草稿；同一工作区从聊天打开 queue.ts 后，顶部返回不可用，`Ctrl+Tab` 能回到草稿。Orca 也区分工作区历史与编辑器跳转。优先把「返回」提示改成「返回上一工作区」，并在标签切换提示里显示「最近标签 Ctrl+Tab」。见 [Flow 工作区历史](https://github.com/jiangzuojiben/Flow/blob/ca2e1dc55a5153652551d9922d44be4b67b8f5fb/apps/desktop/src/store/useFlowStore.ts#L364)、[最近标签](https://github.com/jiangzuojiben/Flow/blob/ca2e1dc55a5153652551d9922d44be4b67b8f5fb/apps/desktop/src/workbench/RecentTabSwitcher.tsx#L79) 和 [Orca 导航历史](https://github.com/stablyai/orca/blob/v1.4.328/src/renderer/src/store/slices/ui/workspace-navigation-history.ts)。

### 5. 先写任务，后选去处

在 Orca 新聊天输入一行文本，移除 Flow 项目，再重新选回，原文仍在。点击 main 可选择新工作区、上次工作区或主检出。旁边的会话历史也可在工作区、项目和全部之间切换。参考 [Orca 起始页](https://github.com/stablyai/orca/blob/v1.4.328/src/renderer/src/components/start-page/StartPageComposer.tsx) 和[无项目选择](https://github.com/stablyai/orca/blob/v1.4.328/src/renderer/src/components/start-page/use-no-project-choice.ts)。

Flow 的[欢迎页](https://github.com/jiangzuojiben/Flow/blob/ca2e1dc55a5153652551d9922d44be4b67b8f5fb/apps/desktop/src/workbench/Workspace.tsx#L49)可增加「先写任务」，复用已有输入框。先验证纯文本，明确标示未选择项目。选定目标后显示项目、分支、智能体和权限，用户确认后发送。切项目不自动携带附件、文件引用或审批。继续保留现有 Mock 试用入口。

## 值得保护的现有体验

活动侧栏已能展开跨项目决策卡，主编辑区仍显示原草稿。我填写可选说明，折叠再展开，切到工作区、看板和会话中心后重新打开活动，再从卡片打开会话并返回，两份未发送文字都还在。无需另建一个审批页面。此次只验证同一运行期，没有验证重启恢复。

下一轮用同一批样本做短任务测试。让使用者分别找出唯一待决策、恢复未发送草稿、定位同模型的「复核队列顺序」。记录首次选择是否正确、补点筛选次数、是否误切项目和是否保留原文。第一轮目标是限定范围后无需重选、待决策可以按原词查到、从工作区展开后能直接选中草稿。
