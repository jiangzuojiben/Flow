import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { FlowProject, WorktreeRecord } from "@flow/shared";
import { createFlowServer, type FlowServerHandle } from "../server.js";

let root: string, server: FlowServerHandle;
const start = async () => { server = await createFlowServer({ port: 0, dataDir: join(root, "data") }); };
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "flow-groups-"));
  vi.stubEnv("GIT_CONFIG_GLOBAL", join(root, "no-config"));
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  await start();
});
afterEach(async () => {
  await server.close();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

function git(path: string, ...args: string[]) {
  return execFileSync("git", args, { cwd: path, windowsHide: true, encoding: "utf8" }).trim();
}
async function add(name: string, branch?: string) {
  const path = join(root, name);
  mkdirSync(path, { recursive: true });
  if (branch) {
    git(path, "init", "-b", branch);
    git(path, "-c", "user.name=Flow", "-c", "user.email=flow@example.org", "commit", "--allow-empty", "-m", "base");
  }
  return (await server.executeCommand({ type: "project.import", repoPath: path })).mainWorktree;
}
const save = (project: FlowProject) => server.executeCommand({ type: "project.composition.save", project });
const snapshot = () => server.store.getSnapshot();
const binding = (tree: WorktreeRecord) => ({ rootId: tree.projectId, worktreeId: tree.id });
function create(a: WorktreeRecord, b: WorktreeRecord): FlowProject {
  return { id: "", name: "游戏联调", revision: 0, defaultRootId: a.projectId,
    groups: [{ id: "", name: "默认", bindings: [binding(a), binding(b)] }] };
}

it("projects old IDs, upgrades in place, rejects stale edits and restores the original after removal", async () => {
  const a = await add("Game"), b = await add("Engine");
  const before = snapshot();
  expect(before.flowProjects?.[0]).toMatchObject({ id: a.projectId, revision: 0, groups: [{ id: a.id }] });
  const original = before.flowProjects![0];
  const { project } = await save({ ...original, groups: [{ ...original.groups[0], bindings: [binding(a), binding(b)] }] });
  await expect(save({ ...project, revision: 0 })).rejects.toThrow("已变化");
  expect(snapshot().flowProjects).toHaveLength(2);
  await server.close();
  await start();
  expect(snapshot().flowProjects?.[0]).toEqual(project);
  expect(snapshot().worktrees).toEqual(before.worktrees);
  await server.executeCommand({ type: "project.composition.remove", id: project.id, revision: project.revision });
  expect(snapshot().flowProjects).toEqual(before.flowProjects);
  expect(server.store.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
});

it("rejects overlapping, duplicated, missing and foreign checkouts atomically", async () => {
  const a = await add("A"), b = await add("B"), nested = await add("A/sub");
  await expect(save(create(a, nested))).rejects.toThrow("嵌套");
  await expect(save(create(a, a))).rejects.toThrow("重复");
  await server.store.composition.whileRemoving(b.id, async () => {
    await expect(save(create(a, b))).rejects.toThrow("失效");
  });
  const { project } = await save(create(a, b));
  const group = project.groups[0];
  await expect(save({ ...project, groups: [group, { id: "", name: "缺少", bindings: [binding(a)] }] })).rejects.toThrow("缺少");
  await expect(save({ ...project, groups: [{ ...group, bindings: [binding(a), { ...binding(b), worktreeId: a.id }] }] }))
    .rejects.toThrow("不属于");
  expect(snapshot().flowProjects?.at(-1)).toEqual(project);
  await expect(server.store.composition.whileRemoving(a.id, async () => {})).rejects.toThrow("引用");
  await expect(server.executeCommand({ type: "project.remove", projectId: a.projectId })).rejects.toThrow("引用");
});

it("protects the session and checkout when forcing cleanup of a bound Demo ticket", async () => {
  const a = await add("Game", "main"), b = await add("Engine");
  const run = server.executeCommand;
  const demo = await run({ type: "ticket.temp.create", projectId: a.projectId, baseWorktreeId: a.id,
    title: "联调", summary: "保留联调所用的工作树和会话", startLocalFix: true, providerId: "mock" });
  await save(create(demo.worktree!, b));
  await expect(run({ type: "ticket.temp.cleanup", projectId: a.projectId, tempTicketId: demo.tempTicket.id,
    force: true })).rejects.toThrow("引用");
  expect(server.store.getAgentSession(demo.session!.id)).toBeDefined();
  expect(existsSync(demo.worktree!.path)).toBe(true);
});

it("mounts a local branch without disturbing a dirty checkout, switches only one binding and guards force removal", async () => {
  const a = await add("Game", "main"), b = await add("Engine", "master");
  const run = server.executeCommand;
  const source = "feat/physics";
  git(b.path, "branch", source);
  writeFileSync(join(b.path, "local.txt"), "keep");
  const { project } = await save(create(a, b));
  await expect(run({ type: "worktree.switchBranch", worktreeId: b.id, branch: source })).rejects.toThrow("共享关系");
  await expect(run({ type: "worktree.switchBranch", worktreeId: b.id, branch: source,
    sharedProjectRevisions: [project.revision] })).rejects.toThrow("未提交");
  const preview = await run({ type: "worktree.compare", worktreeId: b.id, source });
  const result = await run({ type: "worktree.integrate", worktreeId: b.id,
    change: { action: "mount", source, revision: preview.revision } });
  const other = server.store.getWorktree(result.createdId!)!;
  const group = project.groups[0];
  const { project: changed } = await save({ ...project, groups: [
    { ...group, bindings: [binding(a), binding(other)] }, { ...group, id: "", name: "旧配置" },
  ] });
  expect(snapshot().flowProjects).toHaveLength(3);
  expect(changed.groups[0].bindings).toEqual([binding(a), binding(other)]);
  expect(changed.groups[1].bindings).toEqual(group.bindings);
  expect(git(b.path, "branch", "--show-current")).toBe("master");
  expect(git(other.path, "branch", "--show-current")).toBe(source);
  expect(readFileSync(join(b.path, "local.txt"), "utf8")).toBe("keep");
  await expect(run({ type: "worktree.remove", worktreeId: other.id, force: true })).rejects.toThrow("引用");
  expect(existsSync(other.path)).toBe(true);
  await expect(save(project)).rejects.toThrow("已变化");
  await run({ type: "project.composition.remove", id: changed.id, revision: changed.revision });
  expect(existsSync(other.path)).toBe(true);
  await run({ type: "worktree.remove", worktreeId: other.id });
  expect(existsSync(other.path)).toBe(false);
}, 30000);
