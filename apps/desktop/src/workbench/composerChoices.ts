import type { AgentPermission, ComposerEntry } from "@flow/shared";

const actions = [
  ["/new", "新建聊天"], ["/terminal", "在工作区打开终端"], ["/diff", "查看 Git 变更"],
  ["/files", "打开资源管理器"], ["/plan", "设为只读规划"], ["/write", "允许修改工作区"],
  ["/split", "从当前对话拆单"], ["/help", "显示快捷键"],
];

export type ComposerChoice = ComposerEntry | { kind: "builtin" | "file"; token: string; source: string };

export function completionToken(prefix: string) {
  return prefix.match(/(?:^|\s)(@[^@\n\s]*|\/[\p{L}\p{N}_.:-]*)$/u)?.[1] ?? "";
}

export function slashChoices(token: string, permissions: AgentPermission[], entries: ComposerEntry[]): ComposerChoice[] {
  if (!token.startsWith("/")) return [];
  const query = token.slice(1).toLowerCase();
  const builtins = actions.filter(([cmd]) => cmd.slice(1).startsWith(query) &&
    (cmd !== "/plan" || permissions.includes("plan_readonly")) &&
    (cmd !== "/write" || permissions.includes("worktree_write")));
  return [
    ...builtins.map(([token, source]) => ({ kind: "builtin" as const, token, source })),
    ...entries.filter(entry => {
      if (entry.kind !== "command" && entry.kind !== "skill") return false;
      const name = entry.token.slice(1).toLowerCase();
      return name.startsWith(query) || name.split(":").at(-1)!.startsWith(query);
    }),
  ];
}
