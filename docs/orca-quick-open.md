# 从报错到编辑器的桌面对照

2026-12-29，在 Windows 上对照本机 Orca 1.4.326 与 Flow 0.1.2（变更前为 `256eeea`）。这轮聚焦文件定位、最近访问和分屏复用。没有对智能体回答质量、远程工作区或整机启动速度作比较。

## 复现与结果

使用独立的 Electron 测试配置和临时 Git 项目，两个应用都放入 `README.md`、`src/index.ts` 和 `src/queue.ts`，其中 `queue.ts` 的第 4 行是 `  const index = jobs.length - 1;`。在本机安装的 Orca 中使用独立测试主目录，跳过首次设置，文件夹选择器返回临时项目。Flow 使用仓库的 [桌面测试环境](../scripts/desktop-check-harness.mjs)。没有往日常工作区导入测试项目。

打开 `Ctrl+P`，输入位置，选择 `queue.ts`。表中 Orca 和修改前 Flow 记录是否列出文件。修改后的 Flow 还检查回车后 CodeMirror 的光标行列，从 1 开始计数。

| 输入 | Orca 候选 | Flow 修改前 | Flow 修改后行、列 |
| --- | --- | --- | --- |
| `src/queue.ts:4` | 命中 | 命中 | 4, 1 |
| `src/queue.ts:4:9` | 命中 | 无结果 | 4, 9 |
| `src/queue.ts:4:9:` | 命中 | 无结果 | 4, 9 |
| 工作区绝对路径加 `\src\queue.ts:4` | 命中 | 无结果 | 4, 1 |
| `src/queue.ts#L4C9` | 命中 | 无结果 | 4, 9 |
| `src/queue.ts(4,9)` | 命中 | 无结果 | 4, 9 |

这 6 项是同一组用例，无法外推到所有路径。Orca 隐藏窗口中反复跳转同一文件时，Monaco 光标的像素读数有时仍显示上一次位置，因此只比较候选命中，不据此判断 Orca 光标正确率。Orca 的新标签搜索与快速打开表现也有差别。在新标签搜索中输入 `src/queue.ts:4:9` 后，观察到创建文件和网页搜索候选，未执行这两项操作。

打开 `queue.ts` 后再次按 `Ctrl+P`，Orca 在空查询的第一项显示该文件，原 Flow 仍按文件清单顺序排在第三。改动后 Flow 排在第一项，在这个样例中少按两次方向键。当前窗格、其他窗格、最近关闭的文件依次参与排序，仅显示当前清单内的文件。这个顺序来自已有标签状态，没有增加新的浏览记录存储。

## 源码依据与取舍

- Orca v1.4.326 的[位置解析](https://github.com/stablyai/orca/blob/v1.4.326/src/shared/quick-open/quick-open-query-target.ts)处理工具输出、位置范围和与真实文件名的冲突。Flow 原来只识别末尾一个数字字段。[统一解析函数](../apps/desktop/src/workbench/fileSearch.ts)现在供快速打开、全局搜索和新标签菜单共用。完整绝对路径仅匹配当前工作区内的文件，不回退到同名或模糊路径。位置范围取起点，也识别 Flow 评审使用的短横线 `4–6`。
- Orca 的[历史排序](https://github.com/stablyai/orca/blob/v1.4.326/src/renderer/src/components/file-actions/quick-open/quick-open-history-ranking.ts)会核对当前清单，并限制弱匹配的历史记录抢占首位。Flow 保留完整路径和精确文件名的优先级，同级匹配再考虑访问顺序。
- [Flow 全局搜索](../apps/desktop/src/workbench/Search.tsx)原来按数组下标选择结果。若先选中文件，历史消息稍后插入，回车就可能打开另一项。现在会记住所选路径。测试人为延迟消息返回，验证列表变化后回车仍回到有未保存编辑的原标签。
- [新标签菜单](../apps/desktop/src/workbench/tabSearch.ts)中带位置的查询优先显示可定位的文件，避免误入只读差异页或新建流程。已有标签仍在原窗格内定位。

## 大型仓库、失败恢复与符号定位

| 场景 | 当前行为 | 验证方法 |
| --- | --- | --- |
| 目录超过首批上限 | 参考 Orca [截断后补查](https://github.com/stablyai/orca/blob/v1.4.326/src/renderer/src/components/file-actions/quick-open/quick-open-file-list.ts)。Flow 的[工作区索引](../apps/server/src/git/workspaceIndex.ts)在服务端复用候选列表。快速打开与聊天引用可补查，每次读取文件仍需验证路径。 | 对 50,000 个跟踪文件运行下方 `--large` 用例，打开末尾文件并填入聊天草稿，确认没有发送。 |
| 磁盘上的文件不再可读 | 参考 Orca [快速打开](https://github.com/stablyai/orca/blob/v1.4.326/src/renderer/src/components/file-actions/quick-open/QuickOpen.tsx)。[可读性检查](../apps/desktop/src/workbench/useFileOpen.ts)成功后才打开标签。失败可重试或更新清单。 | 移走候选文件，核对查询、错误及未新增的标签。按 Esc 后再放行延迟请求，确认不会打开旧文件。 |
| 输入 `#nextJob` | [符号查询](../apps/server/src/git/workspaceSymbols.ts)识别常见 TypeScript 和 TSX 声明。匹配有限，遇到复杂语法时可改搜正文。 | 示例命中 `src/queue.ts:3:17`，同时保留文件中的字面 `#` 和行列后缀。 |

### 桌面响应测量

本机使用临时 Git 仓库，按 `Ctrl+P` 后输入同一文件名 `0000-needle.ts`，关闭再重开。预热 5 次，取后 30 次的中位数和第 95 百分位。计时从输入事件到唯一候选进入 DOM 并有可见尺寸，不包括屏幕绘制、打开文件和编辑器初始化。请求数统计全部 35 次。

| 阶段 | `files.list` 次数 | 输入到候选 P50 | 输入到候选 P95 | 清单外文件 |
| --- | ---: | ---: | ---: | --- |
| 原快速打开版本 | 35 | 2,658.2 毫秒 | 2,851.2 毫秒 | 未命中 |
| 文件索引与重复扫描优化后 | 1 | 2.0 毫秒 | 2.7 毫秒 | 打开和引用均成功 |
| 39 项合并后复测 | 1 | 2.3 毫秒 | 2.7 毫秒 | 打开和引用均成功 |

后两轮各另有 1 次 `files.find` 补查。两轮首次输入到候选分别用时 376 和 549 毫秒。样本来自同一台 Windows 机器，操作系统文件缓存、查询文本、仓库结构和并发工作均会影响结果。不能据此推算任意仓库的首次打开时间。

在另一个 10,000 文件的 Git 仓库中，打开空白 Mock 聊天，输入「核对 @queue」，等待约 120 毫秒再按回车。原版本的候选尚未返回，发送了 1 条消息。集成版本候选已就绪，补全为 `@src/queue.ts`，发送 0 条。再用 `--suite=safety` 单独延迟清单响应，确认加载中按回车也不会发送。中文选词通过模拟组合事件覆盖，未调用系统输入法。

## 回归方法

在仓库根目录运行以下命令。专用桌面测试还检查范围跳转、菜单和全局搜索定位、未保存改动、越界路径、紧凑窗口与延迟历史响应。截图写入本机 `output/playwright/`。

```powershell
npm run typecheck
npm run build
node scripts/quick-open-check.mjs
node scripts/file-catalogue-check.mjs --large
node scripts/orca-workbench-check.mjs --suite=safety
node scripts/search-experience-check.mjs
node scripts/inspector-experience-check.mjs
node scripts/tab-search-check.mjs --multi-pane
node scripts/desktop-check.mjs --suite=editor-git
npx vitest run apps/desktop/src/workbench/fileSearch.test.ts apps/desktop/src/workbench/tabSearch.test.ts apps/desktop/src/workbench/tabs.test.ts apps/desktop/src/workbench/terminalLinks.test.ts
```
