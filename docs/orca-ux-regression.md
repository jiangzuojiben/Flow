# 工作台体验回归

拆单预览、请求处理、排队、查找与选段交接见[对话工作体验回归](chat-work-regression.md)。

以下编号对应第一轮体验清单。用同一个工作树完成构建后，再从仓库根目录运行对应场景。桌面检查会加载构建产物，运行时请避免改写该目录。检查使用隔离配置与临时仓库，不需要模型凭据。

```powershell
npm run typecheck
npm run typecheck:electron
npm run build
npm test -- --maxWorkers=2
```

## 按场景复测

表中每个命令都可以单独运行。桌面检查通过时也要关注表中的边界条件，尤其是取消、过期响应和未发送草稿。

| 场景与编号 | 入口 | 关键检查 |
| --- | --- | --- |
| 文件索引与聊天引用 · 01、03、04、05、07、15、16、20 | `node scripts/orca-workbench-check.mjs --suite=safety`<br>`node scripts/orca-workbench-check.mjs --suite=links`<br>`node scripts/quick-open-check.mjs`<br>`node scripts/file-catalogue-check.mjs --large`<br>`node scripts/orca-workbench-check.mjs --suite=language` | 清单等待时按回车不发送，路径带空格仍保留定位，文件删除后可改选。核对清单外目标、重复调用次数和编辑器纯文本降级。 |
| 提交与评审 · 02、21、22、23、35、37 | `node scripts/orca-workbench-check.mjs --suite=safety`<br>`node scripts/orca-workbench-check.mjs --suite=review`<br>`node scripts/orca-workbench-check.mjs --suite=cleanup`<br>`node scripts/git-history-check.mjs` | 切换两棵工作树并提交，只有成功的草稿消失。部分暂存文件再次修改但仍显示 MM 时阻止过期提交。核对差异导航、独立快照和清理预览，预览不删除文件。 |
| 终端与用量 · 31、32、36 | `node scripts/terminal-quick-commands-check.mjs`<br>`node scripts/orca-workbench-check.mjs --suite=review`<br>`node scripts/orca-workbench-check.mjs --suite=usage` | 用只记录输入字节的终端检查新建后仅填入。按 ID 互跳两个项目的同名终端。使用本地样本复核跨日合计和会话去重。 |
| 历史与命令 · 06、11、12、13、14、19 | `node scripts/search-experience-check.mjs`<br>`node scripts/session-center-check.mjs` | 翻页时插入新消息，55 条原结果不重复。核对范围切换与返回、十个常用入口、设置排序、TS 声明跳转及文件名中的井号。 |
| 正文搜索与文件树 · 08、09、10、17、18 | `node scripts/inspector-experience-check.mjs`<br>`node scripts/ux11-dirty.mjs`<br>`node scripts/tab-search-check.mjs --multi-pane` | 325 处位置按 200 和 125 返回。切换面板、编辑未保存文件，确认无隐式写入。检查目录过滤、键盘范围和启动目录。 |
| 项目接入 · 24、25、26、33、34、38 | `node scripts/project-experience-check.mjs`<br>`node scripts/onboarding-check.mjs` | 本地仓库克隆、冲突、取消与新建。预填工单后编辑标题，连续创建不带入前一份任务，进入离线示例后手动发送。外部编辑器只核对目标和参数。 |
| 侧栏、提醒与看板 · 27、28、29、30、39 | `node scripts/activity-experience-check.mjs`<br>`node scripts/workspace-list-check.mjs`<br>`node scripts/workspace-board-check.mjs`<br>`node scripts/notification-check.mjs` | 检查静音、审批与重连去重，隐藏和恢复项目不丢草稿。重载后恢复项目与状态，移除项目后仍可访问其余工作区。 |

## 单独启用大仓测试

常规单测跳过生成 50,000 个文件的用例。在 PowerShell 中可用下面的命令单独启用，结束后恢复变量。本项验证索引，实际桌面输入延迟以 [快速打开复测](orca-quick-open.md) 为准。

```powershell
$previous = $env:FLOW_LARGE_INDEX_TEST
try {
  $env:FLOW_LARGE_INDEX_TEST = '1'
  node node_modules/vitest/vitest.mjs run --maxWorkers=1 apps/server/src/git/workspaceIndex.test.ts
} finally {
  $env:FLOW_LARGE_INDEX_TEST = $previous
}
```

## 覆盖范围

- 组合输入使用浏览器组合事件。系统输入法选词、系统通知横幅和第三方编辑器启动仍需在目标环境核对。通知检查记录桌面 IPC，不发真实提醒。
- 远程服务以本地样本或 Mock 代替，不向用户项目或外部仓库写入。测试用量不代表真实账单。
- 符号查找使用有上限的本地 TypeScript 声明匹配。找不到时可改查正文。清理预览依靠本地远程跟踪引用，无推送证据时保留工作树。
