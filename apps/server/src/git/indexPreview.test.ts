import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { WorktreeRecord } from "@flow/shared";
import { changeStage, commitIndex, readIndex } from "./indexActions.js";
import { runGit } from "./runGit.js";

it("previews the real index and rejects edits with unchanged porcelain letters", async () => {
  const dir = mkdtempSync(join(tmpdir(), "flow-index-preview-"));
  const git = async (...args: string[]) => (await runGit(dir, args)).stdout;
  const wt = { id: "test", branch: "main", path: dir, isMainCheckout: false } as WorktreeRecord;
  const file = join(dir, "partial.txt");
  try {
    vi.stubEnv("GIT_CONFIG_GLOBAL", join(dir, "no-config"));
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    await git("init", "-b", "main");
    writeFileSync(file, "staged\n");
    await git("add", "--", "partial.txt");
    writeFileSync(file, "second\n");
    writeFileSync(join(dir, "new.txt"), "untracked\n");
    const preview = await readIndex(wt);
    expect(preview.stagedDiff).toBe(await git("diff", "--cached"));
    expect(preview.unstagedDiff).toBe(await git("diff"));
    expect(preview.unstagedDiff).toContain("-staged\n+second");
    expect(preview.unstagedDiff).not.toContain("untracked");
    const args = { worktreeId: wt.id, revision: preview.revision };
    await expect(changeStage(wt, { ...args, type: "worktree.stage", path: "partial.txt", staged: false }))
      .rejects.toThrow("部分暂存");
    writeFileSync(file, "edited\n");
    await expect(changeStage(wt, { ...args, type: "worktree.stage", path: "new.txt", staged: true }))
      .rejects.toThrow("重新核对");
    await expect(commitIndex(wt, { ...args, type: "worktree.commit", message: "stale" })).rejects.toThrow("重新核对");
    expect(await git("diff", "--cached")).toBe(preview.stagedDiff);
    expect((await readIndex(wt)).unstagedDiff).toContain("+edited");
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  }
});
