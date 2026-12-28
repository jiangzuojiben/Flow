<!--
PR 标题必须遵循 Conventional Commits 格式（将作为最终 Squash 提交标题，并自动同步分类标签与中文 Release Notes）：
  <type>(<可选scope>): <简明描述>
允许类型：feat | fix | perf | refactor | docs | test | ci | build | chore | revert
常用 scope：desktop | server | shared | teamwork | chat | terminal | release
示例：feat(desktop): UX-26 统一主题与字体偏好
-->

## 目标与范围

<!-- 关联团队任务或回归 Issue，说明为什么改、影响哪些模块。回归单用 Refs #编号，等负责人复测后关闭。 -->

## 验证

<!-- 记录已执行的命令、结果和未验证项。界面改动可附脱敏截图。 -->

## 风险与撤销

<!-- 说明兼容性、数据风险、回滚或修复方式。若改动工作流、依赖或测试入口，请单独说明。 -->

- [ ] 来自本仓库的独立分支，已同步最新 `main`
- [ ] PR 标题符合 `<type>(<scope>): <描述>` 规范
- [ ] 已检查公开内容，不含凭据、本机私有路径或用户数据
