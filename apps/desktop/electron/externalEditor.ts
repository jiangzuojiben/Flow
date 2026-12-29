import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { EditorId, EditorTarget } from "../src/types/desktop.js";
import { localPath } from "./localProject.js";

const editors = {
  code: ["Microsoft VS Code/Code.exe", "Visual Studio Code", "code"],
  cursor: ["cursor/Cursor.exe", "Cursor", "cursor"],
  zed: ["Zed/Zed.exe", "Zed", "zed"],
} as const;

export function editorCommand(editor: EditorId, target: EditorTarget, snapshot: {
  projects: { id: string; repoPath: string }[];
  worktrees: { id: string; projectId: string; path: string; status: string }[];
}, installed = existsSync) {
  if (typeof editor !== "string" || !Object.hasOwn(editors, editor)) throw new Error("请选择支持的编辑器。");
  const project = snapshot.projects.find(p => p.id === target.projectId);
  const path = target.worktreeId ? snapshot.worktrees.find(w => w.id === target.worktreeId &&
    w.projectId === project?.id && w.status !== "archived")?.path : project?.repoPath;
  if (!project || !path || path !== target.path) throw new Error("项目或工作树已变更，请重新选择。");
  const folder = localPath(path);
  if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new Error("目录不存在，请检查工作树路径。");
  const [exe, app, bin] = editors[editor];
  if (process.platform === "darwin") {
    const bundle = ["/Applications", join(homedir(), "Applications")].map(base => join(base, app + ".app")).find(installed);
    if (bundle) return { program: "/usr/bin/open", args: ["-a", bundle, folder] };
  } else {
    const candidates = process.platform === "win32"
      ? [join(homedir(), "AppData", "Local", "Programs"), process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]
          .flatMap(base => base ? [join(base, exe)] : [])
      : ["/usr/bin", "/usr/local/bin", "/snap/bin", join(homedir(), ".local/bin")].map(base => join(base, bin));
    const program = candidates.find(installed);
    if (program) return { program: localPath(program), args: [folder] };
  }
  throw new Error("常用安装位置未找到 " + app + "，请换一个编辑器或使用系统文件管理器。");
}

export async function launchEditor(command: ReturnType<typeof editorCommand>) {
  await new Promise<void>((done, fail) => {
    const child = spawn(command.program, command.args, { shell: false, detached: true, stdio: "ignore" });
    child.once("error", () => fail(new Error("编辑器启动失败，请检查安装和运行权限。")));
    child.once("spawn", () => { child.unref(); done(); });
  });
}
