import { fileLocation } from "./fileSearch";
import type { AgentPermission, ComposerEntry } from "@flow/shared";

const actions = [
  ["/new", "新建聊天"], ["/terminal", "在工作区打开终端"], ["/diff", "查看 Git 变更"],
  ["/files", "打开资源管理器"], ["/plan", "设为只读规划"], ["/write", "允许修改工作区"],
  ["/split", "从当前对话拆单"], ["/help", "显示快捷键"],
];

export type ComposerChoice = ComposerEntry | { kind: "builtin" | "file"; token: string; source: string; description?: string };

export function choiceGroup(choice: ComposerChoice) {
  if (choice.kind === "builtin") return "Flow 内置";
  if (choice.kind === "file") return "";
  if (choice.source.startsWith("~/")) return "用户全局";
  if (choice.source.startsWith(".")) return "当前项目";
  return "智能体提供";
}

export function agentDeclares(text: string, entries: ComposerEntry[]) {
  const command = text.trimStart().split(/\s/, 1)[0].toLowerCase();
  return entries.some(entry => (entry.kind === "command" || entry.kind === "skill") &&
    entry.token.toLowerCase() === command);
}

export function completionToken(prefix: string) {
  const simple = prefix.match(/(?:^|\s)(\/[\p{L}\p{N}_.:-]*)$/u)?.[1];
  if (simple) return simple;
  const at = prefix.lastIndexOf("@");
  if (at < 0 || at && !/\s/.test(prefix[at - 1])) return "";
  const value = prefix.slice(at + 1);
  if (/[\r\n\t]/.test(value) || value.length > 2048 || /^\s/.test(value)) return "";
  if (value.startsWith('"')) {
    if (!/^"[^"]*(?:"(?::\d{1,8}(?::\d{1,8})?|#L?\d{1,8}(?:C\d{1,8})?)?)?$/i.test(value)) return "";
  } else if (value.includes('"')) return "";
  return prefix.slice(at);
}

export function mentionQuery(token: string) {
  return token.slice(1).replace(/^"([^"]*)"?/, "$1");
}

export function mentionText(path: string, line?: number, column?: number) {
  const folder = path.endsWith("/");
  const name = /\s/.test(path) ? '"' + path + (folder ? "" : '"') : path;
  return "@" + (folder ? name : fileLocation(name, line, column) + " ");
}

export function slashChoices(token: string, permissions: AgentPermission[], entries: ComposerEntry[]): ComposerChoice[] {
  if (!token.startsWith("/")) return [];
  const query = token.slice(1).toLowerCase();
  const builtins = actions.filter(([cmd]) => cmd.slice(1).startsWith(query) &&
    (cmd !== "/plan" || permissions.includes("plan_readonly")) &&
    (cmd !== "/write" || permissions.includes("worktree_write")));
  const agent = entries.filter(entry => {
    if (entry.kind !== "command" && entry.kind !== "skill") return false;
    const name = entry.token.slice(1).toLowerCase();
    return name.startsWith(query) || name.split(":").at(-1)!.startsWith(query);
  });
  const groups = ["智能体提供", "当前项目", "用户全局"];
  const rank = (entry: ComposerEntry) => entry.token.toLowerCase() === token.toLowerCase()
    ? -1 : groups.indexOf(choiceGroup(entry));
  return [
    ...agent.sort((a, b) => rank(a) - rank(b)),
    ...builtins.map(([token, source]) => ({ kind: "builtin" as const, token, source })),
  ];
}
