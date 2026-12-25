import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AgentCliHealth, AgentProviderId } from "@flow/shared";

const execFileAsync = promisify(execFile);

async function probeBinary(name: string): Promise<{ binaryPath?: string; version?: string }> {
  const locator = process.platform === "win32" ? "where.exe" : "which";
  try {
    const { stdout } = await execFileAsync(locator, [name], {
      timeout: 3000,
      windowsHide: true,
    });
    const candidates = stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (candidates.length === 0) return {};

    // Prefer .cmd / .exe over extensionless shim on Windows
    const preferred =
      candidates.find((c) => /\.(exe|cmd|bat)$/i.test(c)) ?? candidates[0];

    let version: string | undefined;
    try {
      const verRes =
        process.platform === "win32" && /\.(cmd|bat|ps1)$/i.test(preferred)
          ? await execFileAsync("cmd.exe", ["/d", "/s", "/c", `"${preferred}" --version`], {
              timeout: 4000,
              windowsHide: true,
            })
          : await execFileAsync(preferred, ["--version"], {
              timeout: 4000,
              windowsHide: true,
            });
      version = verRes.stdout.trim().split(/\r?\n/)[0]?.slice(0, 64);
    } catch {
      version = "installed";
    }
    return { binaryPath: preferred, version };
  } catch {
    return {};
  }
}

export async function detectInstalledAgentClis(): Promise<AgentCliHealth[]> {
  const specs: Array<{ id: AgentProviderId; displayName: string; bin: string }> = [
    { id: "claude", displayName: "Claude Code", bin: "claude" },
    { id: "codex", displayName: "OpenAI Codex", bin: "codex" },
    { id: "gemini", displayName: "Gemini CLI", bin: "gemini" },
  ];

  const detected = await Promise.all(
    specs.map(async (spec): Promise<AgentCliHealth> => {
      const hit = await probeBinary(spec.bin);
      return {
        providerId: spec.id,
        displayName: spec.displayName,
        installed: Boolean(hit.binaryPath),
        binaryPath: hit.binaryPath,
        version: hit.version,
        supportsStructuredChat: true,
        supportsInteractiveCli: true,
        supportsSessionResume: true,
      };
    })
  );

  detected.push({
    providerId: "mock",
    displayName: "Flow Deterministic Mock",
    installed: true,
    binaryPath: "builtin://mock-agent",
    version: "0.2.0",
    supportsStructuredChat: true,
    supportsInteractiveCli: true,
    supportsSessionResume: true,
  });

  return detected;
}
