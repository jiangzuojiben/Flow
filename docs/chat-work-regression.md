# 对话工作体验回归

这组检查覆盖从聊天中拆单、处理多会话请求、核对历史和把选段交给其他智能体的完整路径。编号与对话工作体验的十项验收对应，独立于[工作台第一轮清单](orca-ux-regression.md)。

## 运行方式

在同一工作树的根目录安装依赖并构建。以下桌面脚本复用这份构建产物，使用独立的测试配置、临时仓库和本地 Mock 或离线协议脚本。运行期间请勿重建桌面应用。测试不需要真实模型凭据。

```powershell
npm run typecheck
npm run typecheck:electron
npm test -- --maxWorkers=2
npm run build
node scripts/chat-work-check.mjs
node scripts/reply-timeline-check.mjs
node scripts/prompt-suggestion-check.mjs
node scripts/activity-experience-check.mjs
node scripts/timeline-check.mjs
node scripts/selection-reply-check.mjs
node scripts/desktop-check.mjs --suite=chat
```

需要快速排查时可只运行对应的脚本或在 `npm test --` 后指定表中的测试文件名。发布前另按 [Windows 必需检查](../CONTRIBUTING.md) 验证。

## 长回合与工作过程

参照 Orca 的[回合分组](https://github.com/stablyai/orca/blob/v1.4.322/src/shared/native-chat/transcript/turns/native-chat-turn-grouping.ts)和[回合状态](https://github.com/stablyai/orca/blob/v1.4.322/src/shared/native-chat/transcript/turns/native-chat-turn-status.ts)，并核对本机 Orca 1.4.327 的耗时与详情控件。Flow 在同一条助手消息上保存文本边界和工具首次出现的位置，原始正文仍用于 CLI 对账、分叉和引用。

- 运行 `node scripts/reply-timeline-check.mjs`。隔离的 Electron 窗口会按顺序收到 53 条进度、359 次操作和最终答复。运行时能看到最新进度和未结束的操作。结束后检查工作过程默认收起，21 次操作失败可单独定位，复制只包含答复。再查找进度和工具输出，缩窄窗口并刷新。截图位于 `output/playwright/reply-*.png`。
- 安装了 Codex CLI 时，运行 `node scripts/codex-local-check.mjs --phases`。脚本使用临时主目录和本机模拟服务，验证 app-server 和 exec 的消息阶段、历史同步与终端恢复。
- Codex 提供明确阶段时，进度和最终答复分开处理。原生记录与旧正文完全匹配时可恢复文字分段。没有工具时序的旧记录把操作集中列出。Antigravity 的 ACP 流按消息 ID 分段，没有 ID 时以新工具调用为分界，同一消息的增量保持连续。没有阶段标识的文字保留在正文中。
- 回合停止或出错时，最近进度保持可见。用 `replyTimeline.test.ts` 复核中断、Markdown 代码、延迟阶段和重复出现的搜索词。

## 下一条消息预测

参考 Orca 1.4.322 的[预测条件](https://github.com/stablyai/orca/blob/v1.4.322/src/shared/native-chat/prompt-suggestions/prompt-suggestion-eligibility.ts)和 [Codex 采样](https://github.com/stablyai/orca/blob/v1.4.322/src/main/codex/structured/turns/codex-composer-predictions.ts)，并核对本机 Orca 1.4.327 的预测请求和输入框按键。Flow 在「设置 → 聊天与输入」分别控制显示和模型采样。

- 默认开启显示预测，关闭额外的 Codex 请求。仅在当前聊天空闲、最新回合完成且没有草稿、附件、引用、输入法组字、待发消息或审批时显示。按 Tab、→ 或点击 Tab 只填入草稿。按 Esc 或点击 × 忽略。
- 本机提取最终答复里的具体下一步、确实未解决的失败、明确未运行测试的本轮改动和生成的图片。Git 项目需等当前分支的变更快照确认文件仍有改动。仅有失败的中间命令、已完成的提交、只读要求、补充指令或含糊结论时保持空白。
- 同一会话最近 5 轮展示过或发送过的文本参与去重，忽略礼貌前缀、空格和常见标点。主动忽略后延长到 10 轮。当前窗口的会话存储只保留指纹和操作类型，刷新后仍然生效。不同服务器和会话相互隔离。
- 可选的 Codex 预测在询问、自动、工作树写入和已确认完全访问的互动聊天中使用 `thread/sample`，可能消耗额度。只对符合条件的直接发送请求采样一次。等待中、预测失败或模型返回 `NO_PREDICTION` 时不填本机建议。采样不会改变权限或新增对话消息。开始新回合后丢弃旧结果。
- 运行 `node scripts/prompt-suggestion-check.mjs` 验证离线 Electron 场景。截图位于 `output/playwright/prediction-*.png`。安装了 Codex CLI 时另运行 `node scripts/codex-local-check.mjs --predictions --phases`，用本机模拟响应核对采样次数、线程续接和最终答复分段，无需线上凭据。

## 验收场景

| 编号 | 操作 | 核对结果 | 主要检查 |
| --- | --- | --- | --- |
| 01 | 已有对话和空白聊天中保留一段未发送文字，反复开关拆单，随后双击生成 | 开关不调用智能体。生成仅发一次，未勾选时请求体与智能体入参均不含草稿。生成后未入池，原稿仍在 | `chat-work-check.mjs`、`TicketSplitDialog.test.ts` |
| 02 | 在同一工作树让三个会话同时提问，从活动打开中间一项，再为同一会话加入另一项审批 | 等待项按会话归组，每个请求可单独打开。跳转本身不提交。处理一个会话后还有两组 | `activity-experience-check.mjs`、`activityExperience.test.ts` |
| 03 | 查找旧段落，等待两条消息自动投递，再点底部提示 | 查找框、焦点、命中和选区保留。布局不变时比较文字相对记录区顶部的位置，目标偏移不超过 8 px。主动回到底部才恢复跟随 | `timeline-check.mjs`、`timelineQueue.test.ts` |
| 04 | 通过活动答题，包含普通选项和自由输入，刷新后查找，再尝试交接和拆单 | 本机确认后只反馈一次。原回复能找到只读决定，无法重放。自由输入原文不进入本机摘要或搜索结果。交接和拆单均不带入决定记录 | `chat-work-check.mjs`、`notification-check.mjs`、`decisionLog.test.ts` |
| 05 | 在同一回复中重复同一短语三次，含跨 Markdown 标记的词，再查找收起的工具输出 | Enter 与 Shift+Enter 逐处移动。临时展开工具并高亮已保存的命中，退出后恢复原状态。长历史保持虚拟滚动 | `timeline-check.mjs`、`timelineSearch.test.ts` |
| 06 | 查看长消息全文，分别尝试取消、保存、手动暂停后编辑、断线和等待回执 | 只读预览不暂停，投递后打开的副本仍可读。编辑默认保持暂停。仅当本次编辑暂停了可运行的队列，且连接、回合与状态仍有效时，才可主动选择继续。核对顺序与次数 | `chat-work-check.mjs`、`follow-up-check.mjs`、`PromptQueue.test.ts`、`followUp.test.ts` |
| 07 | 1000 × 650 窗口中放入两道问题、两条待发和草稿，切换提问与输入区，另测长审批 | 目标为聊天记录区至少 200 px。收起和恢复保留答案、草稿和队列。完整审批内容可滚动到末行，提交前无答复请求 | `activity-experience-check.mjs`、`chat-work-check.mjs` |
| 08 | 选段追问，切换标签后恢复，换范围、模型和智能体，再升级为独立会话 | 仅选段时首问、续问、升级和升级后首次续聊均不包含同条回复的未选部分或主草稿。切换接收方回到仅选段。升级时未发送的下一问进入新草稿 | `selection-reply-check.mjs`、桌面、服务端和适配器的 `sideQuestion.test.ts` |
| 09 | 选中同条回答中第二处重复短语，分别引用和交接。在评审草稿补字，定位原文后返回 | 两次均高亮 2/2，原稿和补字均保留。链接不拼入发送正文。来源被改写、删除、回退或无法读取时不误跳。慢响应不能抢走另一个标签的焦点 | `chat-work-check.mjs`、`selection-reply-check.mjs`、`SourceLinks.test.ts` |
| 10 | 比较只读、暂缓执行、普通开发及补充指令后的建议 | 只读和明确限制优先于智能体建议。普通开发可保留下一步建议。Tab 只填入草稿，Esc 忽略，不切换权限 | `prompt-suggestion-check.mjs`、`nextPrompt.test.ts`、`chatExperience.test.ts` |

## 兼容性复测

- 桌面端可能复用已在运行的本地服务。用独立数据目录连接旧服务，在「仅选段」下提问、升级追问或选择「不带对话」生成拆单。旧服务不识别 `/api/command/scoped` 时，界面应提示更新并重启服务，输入仍可编辑。不得重试旧接口、启动智能体或创建会话。新服务仍支持旧客户端的原接口。对应两端的 `sideQuestion.test.ts`。
- 运行 `node scripts/draft-recovery-check.mjs` 验证启用附件留存后的冷启动。恢复中关闭再开启留存，应保留附件顺序、完整字节和传递方式。压缩图片复测另见 `promptDrafts.test.ts`。

## 数据边界

- 待发消息由服务端管理。检查队列行为时同时核对实际收到的请求，不能只看按钮文字。
- 本机决定按服务、项目、工作树和会话隔离。仅用于回看，最多 30 条。存储不可用时仅在内存中展示。
- 暂存追问只在当前窗口内恢复。关闭或刷新窗口、来源失效、切换服务后不能依赖它恢复草稿。主动引用、交接、升级后，内容按新草稿或独立聊天的规则保留。
- 追问范围控制 Flow 提供的聊天上下文。接收智能体在工作树中的只读能力、服务提供方自身的数据处理规则仍然适用。离线测试不衡量线上回复质量、请求费用或服务端保留时长。
