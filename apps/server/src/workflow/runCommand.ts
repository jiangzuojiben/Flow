import { spawn } from "node:child_process";
import { killProcessTree } from "../adapters/processTree.js";
import { startWindowsShell } from "./windowsShell.js";

export interface CommandResult {
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
}

// A shell normally owns a second process (e.g. cmd.exe -> node). Killing only
// the shell lets the command keep writing after Flow reports cancellation.
export function runCommand(
  cwd: string, command: string, signal: AbortSignal, timeoutMs = 60_000,
  options?: { env?: NodeJS.ProcessEnv; output?: (stream: "stdout" | "stderr", part: string) => void }
): Promise<CommandResult> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const windows = process.platform === "win32" ? startWindowsShell(cwd, command, undefined, options?.env) : undefined;
    const child = windows?.child ?? spawn(command, {
      cwd,
      env: options?.env,
      shell: true,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let failure: string | undefined;
    const stop = () => {
      if (windows?.stop()) return;
      killProcessTree(child.pid, "SIGKILL");
    };
    const timer = setTimeout(() => {
      failure = "命令执行超时。";
      stop();
    }, timeoutMs);
    signal.addEventListener("abort", stop, { once: true });
    child.stdout.setEncoding("utf8").on("data", (part: string) => {
      stdout = (stdout + part).slice(-2501);
      options?.output?.("stdout", part);
    });
    child.stderr.setEncoding("utf8").on("data", (part: string) => {
      stderr = (stderr + part).slice(-2501);
      options?.output?.("stderr", part);
    });
    child.once("error", err => { failure = err.message; });
    child.once("close", code => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      resolve({
        ok: !failure && code === 0,
        exitCode: failure ? 1 : code ?? 1,
        stdout: stdout.trim().slice(-2500),
        stderr: [stderr.trim(), failure].filter(Boolean).join("\n").slice(-2500),
      });
    });
  });
}
