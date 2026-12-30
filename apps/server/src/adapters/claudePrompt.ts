import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A Windows .cmd launcher cannot accept newlines, and project rules, Bot
// instructions and ticket details can exceed the command-line limit. Keep
// these instructions separate from the user's message and out of the repo.
export async function withClaudePrompt<T>(
  prompt: string | undefined, run: (args: string[]) => Promise<T>, platform = process.platform, mcpConfig?: string,
): Promise<T> {
  if (!prompt && !mcpConfig) return run([]);
  if (!mcpConfig && prompt && platform !== "win32" && Buffer.byteLength(prompt) < 64 * 1024)
    return run(["--append-system-prompt", prompt]);

  const dir = await mkdtemp(join(tmpdir(), "flow-claude-"));
  const path = join(dir, "instructions.txt");
  try {
    const args: string[] = [];
    if (prompt) {
      await writeFile(path, prompt, { flag: "wx", mode: 0o600 });
      args.push("--append-system-prompt-file", path);
    }
    // Windows launchers can split inline JSON at the spaces in node.exe's
    // path. The file contains the command only. The ticket lives in the env.
    if (mcpConfig) {
      const file = join(dir, "mcp.json");
      await writeFile(file, mcpConfig, { flag: "wx", mode: 0o600 });
      args.push("--mcp-config", file);
    }
    return await run(args);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}
