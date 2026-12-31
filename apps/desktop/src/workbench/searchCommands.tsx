import type { WorktreeRecord } from "@flow/shared";
import { Activity, Files, GitBranch, MessagesSquare, Search, Server, TestTubeDiagonal } from "lucide-react";
import { desk, flow, show } from "./actions";
import { shortcutLabel, shortcuts, type ShortcutOverrides } from "./keybindings";
import type { SessionRequest } from "./sessionRequests";
import type { SessionFilter } from "./sessionRows";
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

function sessionFiltersFor(query: string): { filter: SessionFilter; requestStatus?: SessionRequest["status"] } {
  switch (query) {
    case "待处理": case "待回应": return { filter: "attention" };
    case "待决策": case "待审批": case "待回答": return { filter: "attention", requestStatus: query };
    case "未读": return { filter: "unread" };
    case "异常": return { filter: "exception" };
    case "近期动态": return { filter: "activity" };
    case "草稿": case "有草稿": return { filter: "hasDraft" };
    default: return { filter: "all" };
  }
}

export function sessionCenterCommand(query: string, range: string, rangeName: string, overrides: ShortcutOverrides) {
  // Keep the original scope even if it just expired. Only exact status words select a filter.
  const saved = { query: "", scope: range, agent: "", surface: "", ...sessionFiltersFor(query) };
  const exact = saved.filter !== "all";
  return {
    command: true, exact, label: shortcuts.sessionCenter.label.replace("切换", ""), icon: <MessagesSquare/>,
    hint: exact ? rangeName + " · " + query : shortcutLabel("sessionCenter", overrides, true),
    keywords: "智能体 协作 群聊 草稿 未读 队列 待处理 agent sessions chat cli",
    run: () => show({ type: "sessionCenter", saved }),
  };
}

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
