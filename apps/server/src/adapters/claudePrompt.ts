import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A Windows .cmd launcher cannot accept newlines, and project rules, Bot
// instructions and ticket details can exceed the command-line limit. Keep
// these instructions separate from the user's message and out of the repo.
export async function withClaudePrompt<T>(
  prompt: string | undefined, run: (args: string[]) => Promise<T>, platform = process.platform,
): Promise<T> {
  if (!prompt) return run([]);
  if (platform !== "win32" && Buffer.byteLength(prompt) < 64 * 1024)
    return run(["--append-system-prompt", prompt]);

  const dir = await mkdtemp(join(tmpdir(), "flow-claude-"));
  const path = join(dir, "instructions.txt");
  try {
    await writeFile(path, prompt, { flag: "wx", mode: 0o600 });
    return await run(["--append-system-prompt-file", path]);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}
