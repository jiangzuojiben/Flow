import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AgentCliHealth, SystemPreflightResult } from "@flow/shared";
import { detectTerminalShells } from "../pty/terminalShells.js";

const execFileAsync = promisify(execFile);

export function parseGitVersionOutput(output: string): string | undefined {
  const match = /git version\s+([^\r\n]+)/i.exec(output.trim());
  return match?.[1]?.trim() || output.trim() || undefined;
}

export async function detectGitVersion(): Promise<{ gitAvailable: boolean; gitVersion?: string }> {
  try {
    const { stdout } = await execFileAsync("git", ["--version"], {
      timeout: 2000,
      windowsHide: true,
      maxBuffer: 64 * 1024,
    });
    const gitVersion = parseGitVersionOutput(String(stdout ?? ""));
    return { gitAvailable: true, ...(gitVersion ? { gitVersion } : {}) };
  } catch {
    return { gitAvailable: false };
  }
}

export async function runSystemPreflight(options: {
  dataDir: string;
  port: number;
  installedAgents: AgentCliHealth[];
}): Promise<SystemPreflightResult> {
  const [git, shells] = await Promise.all([
    detectGitVersion(),
    process.platform === "win32" ? detectTerminalShells().catch(() => []) : Promise.resolve([]),
  ]);
  const installedAgentCount = options.installedAgents.filter(
    (agent) => agent.installed && agent.providerId !== "mock"
  ).length;

  return {
    nodeVersion: process.version,
    platform: process.platform,
    gitAvailable: git.gitAvailable,
    ...(git.gitVersion ? { gitVersion: git.gitVersion } : {}),
    dataDir: options.dataDir,
    port: options.port,
    installedAgentCount,
    shells,
  };
}
