import { describe, expect, it } from "vitest";
import type { AgentCliHealth } from "@flow/shared";
import { detectGitVersion, parseGitVersionOutput, runSystemPreflight } from "./preflight.js";

describe("system preflight", () => {
  it("parses standard git version output strings", () => {
    expect(parseGitVersionOutput("git version 2.47.1.windows.1\r\n")).toBe("2.47.1.windows.1");
    expect(parseGitVersionOutput("git version 2.45.0\n")).toBe("2.45.0");
    expect(parseGitVersionOutput("   ")).toBeUndefined();
  });

  it("detects git and summarizes installed non-mock agents without side effects", async () => {
    const git = await detectGitVersion();
    expect(typeof git.gitAvailable).toBe("boolean");

    const installedAgents: AgentCliHealth[] = [
      {
        providerId: "mock",
        displayName: "Flow Mock",
        installed: true,
        supportsStructuredChat: true,
        supportsInteractiveCli: false,
        supportsSessionResume: false,
      },
      {
        providerId: "codex",
        displayName: "Codex",
        installed: true,
        supportsStructuredChat: true,
        supportsInteractiveCli: true,
        supportsSessionResume: true,
      },
      {
        providerId: "claude",
        displayName: "Claude",
        installed: false,
        supportsStructuredChat: true,
        supportsInteractiveCli: true,
        supportsSessionResume: true,
      },
    ];

    const result = await runSystemPreflight({
      dataDir: "C:\\tmp\\flow-test",
      port: 4317,
      installedAgents,
    });

    expect(result.nodeVersion).toBe(process.version);
    expect(result.platform).toBe(process.platform);
    expect(result.dataDir).toBe("C:\\tmp\\flow-test");
    expect(result.port).toBe(4317);
    expect(result.installedAgentCount).toBe(1);
    expect(Array.isArray(result.shells)).toBe(true);
  });
});
