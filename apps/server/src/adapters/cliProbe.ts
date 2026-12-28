import { spawn } from "cross-spawn";
import { readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { killProcessTree } from "./processTree.js";

export interface ProgramProbe { file: string; env: NodeJS.ProcessEnv; cwd: string }

// Never run a CLI just to index installed executables.
export async function probe(program: ProgramProbe, flag: "--version" | "--help" | "models", signal: AbortSignal, timeout = 35_000) {
  signal.throwIfAborted();
  const { file, env, cwd } = program;
  return new Promise<string>((resolve, reject) => {
    const proc = spawn(file, [flag], {
      cwd, env, shell: false, detached: process.platform !== "win32", windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    const append = (chunk: string) => { if (output.length < 131072) output += chunk.slice(0, 131072); };
    proc.stdout!.setEncoding("utf8").on("data", append);
    // agy may log diagnostics and paths to stderr alongside its TSV catalog.
    if (flag === "models") proc.stderr!.resume();
    else proc.stderr!.setEncoding("utf8").on("data", append);
    const stop = () => {
      if (proc.exitCode === null && proc.signalCode === null) killProcessTree(proc.pid);
      reject(new Error(signal.aborted ? "检测已停止" : "智能体检测超时"));
    };
    // Cold starts of npm CLIs on Windows can take more than 15 seconds.
    const timer = setTimeout(stop, timeout);
    signal.addEventListener("abort", stop, { once: true });
    proc.once("error", () => reject(new Error("无法运行所选程序，请检查命令路径")));
    proc.once("close", code => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      if (code === 0) resolve(output.replace(/\x1b\[[0-9;]*m/g, ""));
      else reject(new Error("无法读取 CLI 信息，请检查程序和版本"));
    });
  });
}

export async function supportsCodexIsolation(program: ProgramProbe, signal: AbortSignal) {
  try {
    return /(?:^|\s)--no-daemon(?:\s|$)/.test(await probe(program, "--help", signal, 6000));
  } catch {
    signal.throwIfAborted();
    return false;
  }
}

export async function probeVersion(program: ProgramProbe, signal: AbortSignal) {
  const output = await probe(program, "--version", signal);
  const match = /(?:^|[\s(])v?(\d{1,8}\.\d{1,8}\.\d{1,8})(?:-([\w.-]{1,32}))?(?:[+\s)]|$)/m.exec(output);
  if (!match) throw new Error("CLI 没有返回可识别的版本号");
  return match[1] + (match[2] ? "-" + match[2] : "");
}

export async function requirePiLimitedTools(program: ProgramProbe, signal: AbortSignal) {
  // Pi introduced --no-mcp in 1.0.4. Pre-releases of 1.0.4 are not sufficient.
  const version = await probeVersion(program, signal);
  const [major, minor, patch] = version.split("-", 1)[0].split(".").map(Number);
  if (major > 1 || major === 1 && (minor > 0 || patch > 4 || patch === 4 && !version.includes("-"))) return;
  throw new Error("Pi 只读聊天需要 1.0.4 或更高版本，未发送消息");
}

const geminiHelp = new Map<string, { flag: string; checked: number }>();

// Unbundled npm installs declare the ACP option in the shipped parser.
// Avoid starting the entire CLI twice for the first message. Only inspect
// a recognized entry point, never execute its source or infer from a version.
async function installedGeminiFlag(file: string) {
  try {
    let entry = await realpath(file);
    if (basename(entry).toLowerCase() === "gemini.cmd") {
      if ((await stat(entry)).size > 8192) return;
      const shim = await readFile(entry, "utf8");
      if (!shim.replaceAll("\\", "/").includes("%dp0%/node_modules/@google/gemini-cli/dist/index.js")) return;
      entry = join(dirname(entry), "node_modules", "@google", "gemini-cli", "dist", "index.js");
    }
    if (!entry.replaceAll("\\", "/").endsWith("/@google/gemini-cli/dist/index.js")) return;
    const path = join(dirname(entry), "config", "config.js");
    const info = await stat(path);
    if (!info.isFile() || info.size > 512 * 1024) return;
    const parser = await readFile(path, "utf8");
    if (/\.option\(\s*['"]acp['"]\s*,/.test(parser)) return "--acp";
    if (/\.option\(\s*['"]experimental-acp['"]\s*,/.test(parser)) return "--experimental-acp";
  } catch { /* Bundled CLI or custom distribution. Fall back to --help. */ }
}

export async function geminiAcpFlag(program: ProgramProbe, signal: AbortSignal) {
  signal.throwIfAborted();
  const installed = await installedGeminiFlag(program.file);
  if (installed) return installed;
  const prior = geminiHelp.get(program.file);
  if (prior && Date.now() - prior.checked < 300_000) return prior.flag;
  const help = await probe(program, "--help", signal);
  const flag = /(?:^|\s)--acp\b/m.test(help) ? "--acp" : /--experimental-acp\b/.test(help) ? "--experimental-acp" : null;
  if (!flag) throw new Error("此 Gemini CLI 未提供 ACP，无法进行交互审批，请升级 CLI");
  if (geminiHelp.size >= 8) geminiHelp.clear();
  geminiHelp.set(program.file, { checked: Date.now(), flag });
  return flag;
}
