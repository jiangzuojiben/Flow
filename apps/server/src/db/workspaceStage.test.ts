import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ProjectRecord, WorktreeRecord } from "@flow/shared";
import { FlowSqliteStore } from "./sqliteStore.js";

const now = new Date(0).toISOString();
const project: ProjectRecord = {
  id: "project", name: "demo", repoPath: "/demo", defaultBranch: "main", isGitRepo: true, createdAt: now, updatedAt: now,
};
const main: WorktreeRecord = {
  projectId: project.id, id: "main", name: "demo (main)", branch: "main", path: project.repoPath, isMainCheckout: true,
  status: "dirty", baseRef: "main", baseCommit: "abc", comment: "检查文档", createdAt: now, updatedAt: now,
};
let store: FlowSqliteStore, dir: string;
const open = () => new FlowSqliteStore(join(dir, "test.sqlite"));
const update = { type: "worktree.update", worktreeId: main.id } as const;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "flow-stage-"));
  store = open();
  store.upsertProjectWithMainWorktree(project, main);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

describe("workspace progress", () => {
  it("upgrades old checkouts and retains independent stages through branch switches, re-import and restart", () => {
    store.db.exec("ALTER TABLE worktrees DROP COLUMN stage");
    store.close();
    store = open();
    expect(store.getWorktree(main.id)).toEqual({ ...main, stage: "in-progress" });
    store.insertWorktree({ ...main, id: "other", path: "/other", isMainCheckout: false, stage: "todo" });
    const moved = store.updateWorktree({ ...update, stage: "completed", expectedStage: "in-progress" });
    expect(moved).toEqual({ ...main, stage: "completed", updatedAt: expect.any(String) });
    expect(store.setCheckoutBranch(main.id, "develop", "def").stage).toBe("completed");
    store.upsertProjectWithMainWorktree(project, main);
    store.close();
    store = open();
    expect(store.getSnapshot().worktrees.map(w => [w.id, w.stage])).toEqual([["main", "completed"], ["other", "todo"]]);
  });

  it("rejects stale moves and invalid stages without writing any part of a patch or a spurious event", () => {
    store.updateWorktree({ ...update, stage: "in-review" });
    const before = store.getSnapshot();
    expect(store.updateWorktree({ ...update, stage: "in-review" })).toEqual(before.worktrees[0]);
    expect(() => store.updateWorktree({ ...update, stage: "todo", expectedStage: "in-progress", name: "old" })).toThrow("已变化");
    for (const stage of [null, 1, "dirty", "__proto__", ["todo"]]) {
      expect(() => store.updateWorktree({ ...update, stage: stage as "todo", comment: "" })).toThrow("无效");
    }
    expect(store.getSnapshot().recentEvents).toEqual(before.recentEvents);
    expect(store.getWorktree(main.id)).toEqual(before.worktrees[0]);
    store.updateWorktree({ ...update, name: "新名称", comment: "" });
    expect(store.updateWorktree({ ...update, stage: "todo", expectedStage: "in-review" }))
      .toMatchObject({ name: "新名称", comment: undefined, stage: "todo", status: "dirty" });
  });
});
