import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { OrcaProject } from "../src/types/desktop.js";

const run = promisify(execFile);

// Ask the local Orca CLI for its public repository list. In particular don't
// open Orca's private store, inherit a remote pairing or forward hook settings.
function orcaBinary() {
  const localPrograms = join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "Programs");
  const paths = process.platform === "win32"
    ? [localPrograms, process.env.ProgramFiles].filter((p): p is string => !!p)
        .map(p => join(p, "orca", "resources", "bin", "orca.exe"))
    : ["/Applications/Orca.app/Contents/Resources/bin/orca", join(homedir(), "Applications/Orca.app/Contents/Resources/bin/orca"),
        join(homedir(), ".local/bin/orca"), "/opt/Orca/resources/bin/orca"];
  return paths.find(p => isAbsolute(p) && existsSync(p));
}

export async function localProjectsFromList(raw: string): Promise<OrcaProject[]> {
  let parsed;
  try { parsed = JSON.parse(raw); } catch { throw new Error("Orca 返回的项目列表格式不正确。"); }
  const repos = parsed?.result?.repos;
  if (!parsed?.ok || !Array.isArray(repos)) throw new Error("无法获取 Orca 的本机项目列表。");
  const unique = new Map<string, Omit<OrcaProject, "available">>();
  for (const repo of repos) {
    if (!repo || repo.hiddenAt != null || repo.connectionId ||
        (repo.executionHostId && repo.executionHostId !== "local")) continue;
    if (typeof repo.path !== "string" || !isAbsolute(repo.path) ||
        /[\0-\x1f]/.test(repo.path) || /^[\\/]{2}/.test(repo.path)) continue;
    if (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(repo.path)) continue;
    const path = resolve(repo.path);
    const key = process.platform === "win32" ? path.toLowerCase() : path;
    if (unique.has(key)) continue;
    const label = typeof repo.displayName === "string" ? repo.displayName.trim() : "";
    unique.set(key, { name: label.slice(0, 160) || basename(path) || path, path });
  }
  return Promise.all([...unique.values()].map(async item => ({
    ...item, available: await stat(item.path).then(s => s.isDirectory(), () => false),
  })));
}

export async function listLocalOrcaProjects(): Promise<OrcaProject[]> {
  const binary = orcaBinary();
  if (!binary) throw new Error("没有在默认安装目录找到 Orca。也可以直接添加本地项目。");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^ORCA_|^ELECTRON_RUN_AS_NODE$/i.test(key)));
  try {
    const { stdout } = await run(binary, ["repo", "list", "--environment", "local", "--json"], {
      cwd: homedir(), env, encoding: "utf8", windowsHide: true, timeout: 8000, maxBuffer: 8 * 1024 * 1024,
    });
    return await localProjectsFromList(stdout);
  } catch {
    // Never expose the raw CLI response, which can contain private repo metadata.
    throw new Error("无法连接本机 Orca。请确认 Orca 正在运行，再重试。");
  }
}
