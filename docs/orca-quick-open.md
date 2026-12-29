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

## 下一轮优化顺序

| 优先级 | 问题与建议 | 验收方法 |
| --- | --- | --- |
| P1 | [文件服务](../apps/server/src/git/workspaceFiles.ts)最多返回 20,000 项。当前已提示清单不完整，仍可能漏掉目标。参考 Orca [截断后补查](https://github.com/stablyai/orca/blob/v1.4.326/src/renderer/src/components/file-actions/quick-open/quick-open-file-list.ts)，优先对精确路径做受工作区边界约束的查询，再增加可取消的服务端搜索。 | 在 50,000 个文件的临时库里定位清单外文件，检查换项目后旧响应不抢焦点，忽略目录和越界链接不能绕过文件服务。 |
| P1 | 补齐打开失败后的恢复。当前选中后先关闭搜索框，文件被移走或不可读时需要重新输入。参考 Orca [快速打开](https://github.com/stablyai/orca/blob/v1.4.326/src/renderer/src/components/file-actions/quick-open/QuickOpen.tsx)的错误保留与请求失效处理。 | 列表返回后移走文件，回车后保留查询、选中项和可读错误。按 Esc 后，延迟返回的请求不能再打开标签。 |
| P2 | 增加以 `#` 开头的符号搜索。先覆盖 TS 和 TSX 的函数、类型与导出，再考虑其他语言。 | 用 `#nextJob` 直达定义，同名项展示路径。验证文件名内的 `#`、`#L4` 行号和输入法组合键仍正常。 |

本机用 20,000 条合成路径对 `matchingFiles` 单独计时。路径形式为 `packages/feature-序号/src/components/QueueSettingsPane.tsx`，最近记录取最后 12 项倒序，结果限制 100 项。Node.js 24.13.1 预热 5 次后各测 30 次，空查询、`queue`、`qsp` 的 P95 分别为 1.72、3.51、5.77 毫秒。这些数字只覆盖内存匹配，不包含 Git 枚举、网络传输或渲染。下一轮先测按键到候选可见的总耗时。

## 回归方法

在仓库根目录运行以下命令。专用桌面测试还检查范围跳转、菜单和全局搜索定位、未保存改动、越界路径、紧凑窗口与延迟历史响应。截图写入本机 `output/playwright/`。

```powershell
npm run typecheck
npm run build
node scripts/quick-open-check.mjs
node scripts/tab-search-check.mjs --multi-pane
node scripts/desktop-check.mjs --suite=editor-git
npx vitest run apps/desktop/src/workbench/fileSearch.test.ts apps/desktop/src/workbench/tabSearch.test.ts apps/desktop/src/workbench/tabs.test.ts apps/desktop/src/workbench/terminalLinks.test.ts
```
