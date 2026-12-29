import type { WorktreeRecord } from "@flow/shared";
import { Activity, Files, GitBranch, Search, Server, TestTubeDiagonal } from "lucide-react";
import { desk, flow, show } from "./actions";
import { shortcutLabel, shortcuts, type ShortcutOverrides } from "./keybindings";
import { pages } from "./settings/pages";

const panels = [
  { panel: "files", key: "files", icon: Files, keywords: "文件目录 explorer" },
  { panel: "diff", key: "sourceControl", icon: GitBranch, keywords: "Git 变更 差异 diff" },
  { panel: "search", key: "searchFiles", icon: Search, keywords: "正文 全文 查找" },
  { panel: "services", label: "本地服务", icon: Server, keywords: "端口 服务预览 ports" },
  { panel: "events", label: "运行时事件", icon: Activity, keywords: "日志 events" },
] as const;
const priority = ["appearance", "shortcuts", "general", "agents", "providers"];
const rank = (id: string) => priority.includes(id) ? priority.indexOf(id) : priority.length;
const sections = [...pages].sort((a, b) => rank(a.id) - rank(b.id));

export function searchCommands(wt: WorktreeRecord | undefined, overrides: ShortcutOverrides) {
  const needsTree = wt ? undefined : "请先选择工作区";
  const needsGit = needsTree ?? (wt?.baseCommit === "NONE" ? "需要 Git 工作区" : undefined);
  return [
    ...panels.map(item => ({
      command: true, icon: <item.icon/>, keywords: item.keywords,
      label: "key" in item ? shortcuts[item.key].label : item.label,
      disabled: item.panel === "diff" ? needsGit : needsTree,
      hint: "key" in item ? shortcutLabel(item.key, overrides, true) : "工作区",
      run: () => { flow().setActiveNav("workspace"); desk().showPanel(item.panel, false); },
    })),
    { command: true, icon: <TestTubeDiagonal/>, keywords: "测试与PR 拉取请求 CI 验收", label: "测试与 PR",
      disabled: needsGit, hint: "工作区", run: () => wt && show({ type: "delivery", worktreeId: wt.id }) },
    ...sections.map(({ id, title, keywords, icon: Icon }) => ({
      command: true, section: true, icon: <Icon/>, label: id === "agents" ? "智能体设置" : title,
      keywords: keywords + " " + title + "设置" + (id === "agents" ? " Flow 管理智能体" : ""),
      hint: "设置" + (id === "agents" ? " " + shortcutLabel("settings", overrides, true) : ""),
      run: () => show({ type: "settings", page: id }),
    })),
  ];
}
