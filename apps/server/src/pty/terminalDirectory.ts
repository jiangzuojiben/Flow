import { lstat } from "node:fs/promises";
import type { FlowCommand } from "@flow/shared";
import { workspacePath } from "../git/workspacePath.js";

export async function terminalDirectory(root: string, cmd: Extract<FlowCommand, { type: "terminal.create" }>) {
  if (typeof cmd.cwd !== "string" || !cmd.cwd || cmd.cwd.length > 4096 || /[\x00-\x1f\x7f]/.test(cmd.cwd) ||
      cmd.command !== undefined || cmd.linkedAgentSessionId !== undefined) {
    throw new Error("只能为普通空白终端指定工作区内的目录。");
  }
  if (!(await lstat(root)).isDirectory()) throw new Error("工作区根目录无效或为符号链接。");
  const cwd = await workspacePath(root, cmd.cwd);
  if (!(await lstat(cwd)).isDirectory()) throw new Error("请选择工作区内的目录。");
  return cwd;
}
