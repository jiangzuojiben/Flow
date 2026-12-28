import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { runCommand } from "./runCommand.js";
import { startWindowsShell } from "./windowsShell.js";

describe("windowsShell & runCommand resilience", () => {
  it("falls back cleanly when Windows Job Object attachment throws", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = startWindowsShell(tmpdir(), "echo hello", () => {
        throw new Error("Cannot find module './src/koffi/index.cjs'");
      });
      expect(result).toBeUndefined();
    } finally {
      warn.mockRestore();
    }
  });

  it("executes shell commands and returns stdout cleanly", async () => {
    const res = await runCommand(tmpdir(), "echo flow-shell-ok", new AbortController().signal, 15_000);
    expect(res.ok).toBe(true);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("flow-shell-ok");
  });
});
