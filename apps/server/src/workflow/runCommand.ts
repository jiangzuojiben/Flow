import { spawn } from "node:child_process";
import { killProcessTree } from "../adapters/processTree.js";
import { startWindowsShell } from "./windowsShell.js";

export interface CommandResult {
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  truncated?: boolean;
}

export interface RunCommandOptions {
  maxOutputChars?: number;
  env?: NodeJS.ProcessEnv;
  output?: (stream: "stdout" | "stderr", part: string) => void;
}

// A shell normally owns a second process (e.g. cmd.exe -> node). Killing only
// the shell lets the command keep writing after Flow reports cancellation.
export function runCommand(
  cwd: string,
  command: string,
  signal: AbortSignal,
  timeoutMs = 60_000,
  options?: RunCommandOptions
): Promise<CommandResult> {
  signal.throwIfAborted();
  const maxChars = Math.max(256, Math.floor(options?.maxOutputChars ?? 2500));
  const bufferCap = maxChars + 1;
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
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let failure: string | undefined;
    const stop = () => {
      if (windows?.stop()) return;
      killProcessTree(child.pid, "SIGKILL");
    };
    const timer = setTimeout(() => {
      timedOut = true;
      failure = "命令执行超时。";
      stop();
    }, timeoutMs);
    signal.addEventListener("abort", stop, { once: true });
    child.stdout.setEncoding("utf8").on("data", (part: string) => {
      const next = stdout + part;
      if (next.length > bufferCap) {
        stdoutTruncated = true;
        stdout = next.slice(-bufferCap);
      } else {
        stdout = next;
      }
      options?.output?.("stdout", part);
    });
    child.stderr.setEncoding("utf8").on("data", (part: string) => {
      const next = stderr + part;
      if (next.length > bufferCap) {
        stderrTruncated = true;
        stderr = next.slice(-bufferCap);
      } else {
        stderr = next;
      }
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
      const trimmedOut = stdout.trim();
      const combinedErr = [stderr.trim(), failure].filter(Boolean).join("\n");
      const outOver = trimmedOut.length > maxChars;
      const errOver = combinedErr.length > maxChars;
      const truncated = stdoutTruncated || stderrTruncated || outOver || errOver;
      resolve({
        ok: !failure && code === 0,
        exitCode: failure ? 1 : code ?? 1,
        stdout: outOver ? trimmedOut.slice(-maxChars) : trimmedOut,
        stderr: errOver ? combinedErr.slice(-maxChars) : combinedErr,
        ...(timedOut ? { timedOut: true } : {}),
        ...(truncated ? { truncated: true } : {}),
      });
    });
  });
}
