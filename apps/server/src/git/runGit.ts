import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export async function runGit(
  cwd: string,
  args: string[],
  extraEnv?: NodeJS.ProcessEnv
): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync("git", args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...extraEnv },
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  return { stdout, stderr };
}
