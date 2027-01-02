import { expect, it, vi } from "vitest";
import type { IntegrationCatalog, MergePreview } from "@flow/shared";
import { WorktreeIntegration } from "./integration.js";

const git = vi.hoisted(() => ({ catalog: vi.fn(), remote: vi.fn(), paths: vi.fn(), compare: vi.fn() }));
vi.mock("./integrationStatus.js", async original => ({
  ...await original<typeof import("./integrationStatus.js")>(), rootInfo: async () => ({ common: "test" }), catalog: git.catalog,
}));
vi.mock("./mergePreview.js", async original => ({
  ...await original<typeof import("./mergePreview.js")>(), compareBranches: git.compare,
  containingRemote: git.remote, verifyCheckoutPaths: git.paths,
}));

it("blocks shared checkouts, only inspects included idle trees and invalidates stale retirement previews", async () => {
  const trees = ["main", "one", "two", "shared", "busy", "ahead"].map(id => ({
    id, branch: id, path: "/" + id, projectId: "test", isMainCheckout: id === "main",
  }));
  const states = trees.map(t => ({ worktreeId: t.id, head: t.id, dirty: 0, ahead: t.id === "ahead" ? 1 : 0,
    busy: t.id === "busy" ? "执行中" : undefined }));
  const sessions: string[] = [];
  const assertTreeFree = vi.fn((id: string) => {
    if (id === "shared") throw new Error("工作树仍被项目组合引用");
  });
  const store = { getWorktree: () => trees[0], getProject: () => ({ id: "test", isGitRepo: true }),
    composition: { assertTreeFree },
    listWorktreesForProject: () => trees, db: { exec: vi.fn(), prepare: () => ({ all: () => sessions, get: () => undefined }) } };
  const manager = { assertManagedPath: vi.fn(), removeIsolatedWorktree: vi.fn() };
  const service = new WorktreeIntegration(store as never, manager as never, {
    busy: () => undefined, terminalOpen: () => false, acquire: () => () => {}, drain: () => undefined,
  });
  git.catalog.mockResolvedValue({ target: states[0], trees: states, local: [] });
  git.remote.mockImplementation((_, head) => head === "one" ? "origin/main" : undefined);
  const list = await service.execute({ type: "worktree.catalog", worktreeId: "main", cleanup: true }) as IntegrationCatalog;
  expect(list.trees.map(t => t.cleanup)).toEqual([undefined, { remote: "origin/main" },
    { blocker: expect.stringContaining("未推送") }, { blocker: "工作树仍被项目组合引用" }, undefined, undefined]);
  expect(assertTreeFree.mock.calls).toEqual([["one"], ["two"], ["shared"]]);
  expect(git.paths).toHaveBeenCalledTimes(2);
  expect(git.compare).not.toHaveBeenCalled();
  git.compare.mockImplementation(() => ({ preview: { relation: "included", sourceId: "one", sourceHead: "one",
    source: "one", revision: "version", blockers: [] } }));
  const preview = await service.execute({ type: "worktree.compare", worktreeId: "main", source: "one" }) as MergePreview;
  const confirm = () => service.execute({ type: "worktree.integrate", worktreeId: "main",
    change: { action: "retire", source: "one", revision: preview.revision } });
  sessions.push("new session");
  await expect(confirm()).rejects.toThrow("已变化");
  sessions.pop();
  git.remote.mockResolvedValue(undefined);
  await expect(confirm()).rejects.toThrow("已变化");
  expect(manager.removeIsolatedWorktree).not.toHaveBeenCalled();
});
