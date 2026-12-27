// Clients choose a built-in profile. Only the runtime resolves executables and arguments.
export const terminalShellNames = {
  powershell: "PowerShell",
  cmd: "CMD",
  "git-bash": "Git Bash",
} as const;

export type TerminalShellId = keyof typeof terminalShellNames;

export interface TerminalShellOption {
  id: TerminalShellId;
  path?: string;
}

export class TerminalShellError extends Error {
  static readonly code = "terminal.shell";
}
