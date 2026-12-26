import { stat } from "node:fs/promises";
import { win32 as path } from "node:path";
import {
  TerminalShellError, terminalShellNames, type TerminalShellId, type TerminalShellOption,
} from "@flow/shared";

// Ignore relative PATH entries (including ".") and network/device paths. Discovery
// must never run a binary just because a project or the environment supplied it.
function localPaths(values: (string | undefined)[]) {
  const unique = new Map<string, string>();
  for (const value of values) {
    const file = value?.trim().replace(/^"(.*)"$/, "$1");
    if (!file || !/^[a-z]:[\\/]/i.test(file)) continue;
    const normalized = path.normalize(file);
    const key = normalized.toLowerCase();
    if (!unique.has(key)) unique.set(key, normalized);
  }
  return [...unique.values()];
}

async function candidates(env: NodeJS.ProcessEnv, available: typeof isFile): Promise<Record<TerminalShellId, string[]>> {
  const dirs = localPaths((env.Path ?? env.PATH ?? "").split(";"));
  const programs = localPaths([env.ProgramW6432, env.ProgramFiles, env["ProgramFiles(x86)"]]);
  const system = path.join(env.SystemRoot || env.WINDIR || "C:\\Windows", "System32");
  const git = localPaths([
    ...programs.map(dir => path.join(dir, "Git")),
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Programs", "Git"),
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Git"),
    env.GIT_INSTALL_ROOT,
  ]);
  for (const dir of dirs) {
    const root = dir.replace(/\\(?:cmd|(?:usr\\)?bin)\\?$/i, "");
    // Git for Windows adds <install>\cmd to PATH even for a custom install root.
    if (/\\(?:Git|PortableGit|apps\\Git\\current)\\?$/i.test(root) ||
      /\\cmd\\?$/i.test(dir) && await available(path.join(dir, "git.exe"))) git.push(root);
    if (/\\scoop\\shims\\?$/i.test(dir)) git.push(path.join(dir, "..", "apps", "git", "current"));
  }
  return {
    powershell: localPaths([
      ...dirs.map(dir => path.join(dir, "pwsh.exe")),
      ...programs.map(dir => path.join(dir, "PowerShell", "7", "pwsh.exe")),
      path.join(system, "WindowsPowerShell", "v1.0", "powershell.exe"),
      ...dirs.map(dir => path.join(dir, "powershell.exe")),
    ]),
    cmd: localPaths([path.join(system, "cmd.exe"), ...dirs.map(dir => path.join(dir, "cmd.exe"))]),
    // An arbitrary bash.exe on PATH may be the WSL shim or another Unix environment.
    "git-bash": localPaths(git.flatMap(root => [
      path.join(root, "bin", "bash.exe"), path.join(root, "usr", "bin", "bash.exe"),
    ])),
  };
}

async function isFile(file: string) {
  return stat(file).then(info => info.isFile(), () => false);
}

export async function detectTerminalShells(
  platform = process.platform, env = process.env, available = isFile,
): Promise<TerminalShellOption[]> {
  if (platform !== "win32") return [];
  const files = await candidates(env, available);
  return Promise.all((Object.keys(files) as TerminalShellId[]).map(async id => {
    for (const file of files[id]) {
      if (await available(file)) return { id, path: file };
    }
    return { id };
  }));
}

export interface TerminalShellLaunch {
  id: TerminalShellId;
  file: string;
  args: string[];
}

export async function resolveTerminalShell(
  requested: unknown, linkedAgentSessionId?: string, detect = detectTerminalShells,
): Promise<TerminalShellLaunch | undefined> {
  if (requested !== undefined && (typeof requested !== "string" || !Object.hasOwn(terminalShellNames, requested))) {
    throw new TerminalShellError("无效的终端 Shell，请重新选择。");
  }
  if (linkedAgentSessionId !== undefined) {
    if (requested !== undefined) throw new Error("智能体终端不支持更改 Shell。");
    return;
  }
  // Resolve again at launch. A path seen by the menu may have disappeared.
  const shells = await detect();
  if (!shells.length && requested === undefined) return;
  const selected = shells.find(item => requested === undefined ? item.path : item.id === requested);
  if (!selected?.path) {
    const name = selected ? terminalShellNames[selected.id] : "终端 Shell";
    throw new TerminalShellError(name + " 不可用，请重新检测程序路径或选择其他 Shell。");
  }
  const { id, path: file } = selected;
  return { id, file, args: id === "powershell" ? ["-NoLogo"] : id === "git-bash" ? ["--login", "-i"] : [] };
}
