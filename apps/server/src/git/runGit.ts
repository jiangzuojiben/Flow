import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export async function runGit(
  cwd: string,
  args: string[],
  extraEnv?: NodeJS.ProcessEnv,
  options?: { input?: string; timeout?: number }
): Promise<{ stdout: string; stderr: string }> {
  const result = execFileAsync("git", args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...extraEnv },
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
    timeout: options?.timeout,
  });
  if (options?.input !== undefined) {
    // An early git exit also closes stdin. Report the command error below.
    result.child.stdin?.on("error", () => {}).end(options.input);
  }
  const { stdout, stderr } = await result;
  return { stdout, stderr };
}
