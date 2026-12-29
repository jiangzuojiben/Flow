import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MergeAction, MergePreview } from "@flow/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFlowServer, type FlowServerHandle } from "../server.js";

let root: string | undefined;
let runtime: FlowServerHandle | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await runtime?.close();
  runtime = undefined;
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 6 });
  root = undefined;
});

const file = "示例 [1].txt";
const base = "original\n1\n2\n3\n4\n5\n6\n7\nend\n";
function tree(path: string) {
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: path, windowsHide: true, stdio: "pipe", encoding: "utf8",
  }).trim();
  return {
    git, path, head: () => git("rev-parse", "HEAD"),
    write: (name: string, content: string | Buffer) => writeFileSync(join(path, name), content),
    read: (name: string) => readFileSync(join(path, name), "utf8"),
    commit: (title = "更新") => {
      git("add", "-A");
      git("commit", "-m", title);
      return git("rev-parse", "HEAD");
    },
  };
}

async function setup() {
  root = mkdtempSync(join(tmpdir(), "flow-integrate-"));
  const emptyGitConfig = join(root, "empty.gitconfig");
  writeFileSync(emptyGitConfig, "");
  vi.stubEnv("GIT_CONFIG_GLOBAL", emptyGitConfig);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  const dataDir = join(root, "runtime");
  const main = tree(join(root, "开发 仓库"));
  mkdirSync(main.path);
  const { git } = main;
  git("init", "-b", "main");
  git("config", "user.name", "Flow");
  git("config", "user.email", "merge@flow.local");
  git("config", "commit.gpgSign", "false");
  git("config", "core.autocrlf", "false");
  main.write(file, base);
  main.write(".gitignore", "config.env\ncache/\n");
  main.write("README", "base\n");
  const start = main.commit("开始");
  const server = runtime = await createFlowServer({ port: 0, dataDir });
  const run = server.executeCommand;
  const { project, mainWorktree } = await run({ type: "project.import", repoPath: main.path });
  const worktreeId = mainWorktree.id;
  const { worktree } = await run({ type: "worktree.create", projectId: project.id,
    parentWorktreeId: worktreeId, name: "review agent" });
  const source = worktree.branch, other = tree(worktree.path);
  const compare = (branch = source) => run({ type: "worktree.compare", worktreeId, source: branch });
  const patch = (p: MergePreview, path: string, range: "incoming" | "result" = "incoming") => run({
    type: "worktree.mergePatch", worktreeId, revision: p.revision, source: p.source, path, range,
  });
  const apply = (change: MergeAction) => runtime!.executeCommand({ type: "worktree.integrate", worktreeId, change });
  const state = () => runtime!.executeCommand({ type: "worktree.mergeState", worktreeId });
  const read = (revision: string, path = file) =>
    runtime!.executeCommand({ type: "worktree.conflictFile", worktreeId, path, revision });
  const prepare = async () => apply({ action: "prepare", source, revision: (await compare()).revision });
  return { start, dataDir, main, other, worktreeId, worktree, project, source, run, compare, patch, apply, state, read, prepare, server };
}

describe("parallel worktree integration", () => {
  it("keeps the preview read-only, scopes literal patches and locks both ends of a fast-forward", async () => {
    const { start, main, other, worktreeId, worktree, source, run, compare, patch, apply } = await setup();
    other.write(file, "source only\n");
    other.write("示例 1.txt", "wrong file\n");
    const sha = other.commit("完成接口");
    const catalog = await run({ type: "worktree.catalog", worktreeId });
    expect(catalog.trees.find(t => t.worktreeId === worktree.id)).toMatchObject({ ahead: 1, behind: 0, dirty: 0 });
    const preview = await compare();
    expect(preview).toMatchObject({ relation: "fast-forward", sourceHead: sha, targetHead: start, blockers: [] });
    expect(preview.commits).toHaveLength(1);
    expect((await patch(preview, file)).patch).toContain("+source only");
    expect((await patch(preview, file, "result")).patch).not.toContain("wrong file");
    await expect(patch(preview, "README")).rejects.toThrow(/预览/);
    expect(main.head()).toBe(start);
    expect(main.read(file)).toBe(base);
    const action = { action: "advance" as const, source, revision: preview.revision };
    const advance = apply(action);
    await expect(apply(action)).rejects.toThrow(/Git/);
    await expect(run({ type: "worktree.remove", worktreeId: worktree.id })).rejects.toThrow(/Git/);
    expect(await advance).toMatchObject({ head: sha });
    expect(main.read(file)).toBe("source only\n");
    expect((await compare()).relation).toBe("included");
    expect(other.head()).toBe(sha);
    expect(main.git("branch", "--show-current")).toBe("main");
    await expect(apply(action)).rejects.toThrow(/刷新/);
  });

  it("refuses moving tips, dirty or busy worktrees, ignored collisions and unsupported revisions", async () => {
    const { main, start, server, source, other, worktree, run, compare, apply, patch } = await setup();
    other.write("README", "v1");
    other.commit();
    const stale = await compare();
    other.write("README", "v2");
    other.commit();
    await expect(patch(stale, "README")).rejects.toThrow(/刷新/);
    const advance = (p: MergePreview) => apply({ action: "advance", source, revision: p.revision });
    await expect(advance(stale)).rejects.toThrow(/刷新/);
    const preview = await compare();
    other.write("pending", "not committed");
    expect((await run({ type: "worktree.localChanges", worktreeId: worktree.id })).changedFiles.map(f => f.path)).toContain("pending");
    await expect(advance(preview)).rejects.toThrow(/来源/);
    unlinkSync(join(other.path, "pending"));
    main.write("pending", "keep");
    await expect(advance(preview)).rejects.toThrow(/目标/);
    unlinkSync(join(main.path, "pending"));
    const busy = vi.spyOn(server.store, "hasRunningTasks").mockImplementation(id => id === worktree.id);
    expect((await compare()).blockers.join()).toContain("任务");
    await expect(advance(preview)).rejects.toThrow(/任务/);
    busy.mockRestore();
    other.write("config.env", "public\n");
    other.git("add", "-f", "config.env");
    other.commit();
    main.write("config.env", "secret\n");
    const collision = await compare();
    expect(collision.blockers.join()).toContain("忽略");
    await expect(advance(collision)).rejects.toThrow(/忽略/);
    expect(main.read("config.env")).toBe("secret\n");
    for (const ref of ["main", "--help", "HEAD~1", "refs/heads/main", start, "flow-tickets"])
      await expect(compare(ref)).rejects.toThrow();
    expect(main.head()).toBe(start);
  });

  it("distinguishes co-edits from conflicts, pauses for review, survives a restart and records both parents", async () => {
    const { main, other, worktreeId, dataDir, source, server, compare, patch, apply, state } = await setup();
    other.write(file, base.replace("end", "bottom"));
    const right = other.commit();
    main.write(file, base.replace("original", "top"));
    const left = main.commit();
    const preview = await compare();
    expect(preview).toMatchObject({ relation: "diverged", overlaps: [file], conflicts: [], blockers: [] });
    const result = (await patch(preview, file, "result")).patch;
    expect(result).toContain("+bottom");
    expect(result).not.toContain("-top");
    await expect(apply({ action: "advance", revision: preview.revision, source })).rejects.toThrow(/快进/);
    const prepared = await apply({ action: "prepare", revision: preview.revision, source });
    expect(prepared).toMatchObject({ head: left, remaining: 0 });
    expect(main.head()).toBe(left);
    expect(main.read(file)).toBe(base.replace("original", "top").replace("end", "bottom"));
    await server.close();
    runtime = await createFlowServer({ port: 0, dataDir });
    const current = await state();
    expect(current).toMatchObject({ managed: true, canCommit: true, canAbort: true, staged: [file] });
    const { revision } = current;
    const { session } = await runtime.executeCommand({ type: "session.create", worktreeId, surface: "chat",
      providerId: "mock", policy: "worktree_write" });
    await expect(runtime.executeCommand({ type: "session.send", sessionId: session.id, prompt: "开始写入" })).rejects.toThrow(/正在合并/);
    expect(runtime.store.listSessionMessages(session.id)).toHaveLength(0);
    const staged = await runtime.executeCommand({ type: "worktree.stagedPatch", worktreeId, revision, path: file });
    expect(staged.patch).toContain("+bottom");
    await expect(apply({ action: "finish", revision, message: "  " })).rejects.toThrow(/说明/);
    const done = await apply({ action: "finish", revision, message: "合并接口" });
    expect(main.head()).toBe(done.head);
    expect(main.git("show", "-s", "--format=%P")).toBe(left + " " + right);
    expect(main.git("status", "--porcelain")).toBe("");
    expect(other.head()).toBe(right);
  });

  it("resolves one literal path at a time, rejects stale content and can abort its own partial resolution", async () => {
    const { main, other, prepare, source, compare, apply, state, read, worktreeId, run } = await setup();
    const second = "示例 1.txt";
    other.write(file, "source\n");
    other.write(second, "also source\n");
    const right = other.commit();
    main.write(file, "target\n");
    main.write(second, "also target\n");
    const left = main.commit();
    expect((await compare()).conflicts.sort()).toEqual([file, second].sort());
    expect(await prepare()).toMatchObject({ remaining: 2 });
    const first = await state();
    expect(first).toMatchObject({ canCommit: false, canAbort: true, incoming: right, source });
    const snapshot = await run({ type: "worktree.localChanges", worktreeId });
    expect(snapshot.gitOperation).toBe("merge");
    expect(snapshot.changedFiles.filter(f => f.status === "U").map(f => f.path).sort()).toEqual([file, second].sort());
    const { revision } = first;
    const data = await read(revision);
    expect(data).toMatchObject({ base, ours: "target\n", theirs: "source\n" });
    const action = { action: "resolve" as const, revision, path: file, version: data.working.version, text: "reconciled\n" };
    await expect(read(revision, "../no")).rejects.toThrow();
    await expect(apply({ ...action, text: data.working.text })).rejects.toThrow(/标记/);
    await expect(apply({ ...action, version: "stale" })).rejects.toThrow(/刷新/);
    await expect(apply({ action: "finish", revision, message: "合并" })).rejects.toThrow(/冲突/);
    expect(await apply(action)).toMatchObject({ remaining: 1 });
    expect(main.read(file)).toBe("reconciled\n");
    expect(main.read(second)).toContain("<<<<<<<");
    const next = await state();
    expect(next).toMatchObject({ canAbort: true, staged: [file], conflicts: [{ path: second }] });
    await expect(apply(action)).rejects.toThrow(/刷新/);
    await apply({ action: "abort", revision: next.revision });
    expect((await run({ type: "worktree.localChanges", worktreeId })).gitOperation).toBeUndefined();
    expect(main.head()).toBe(left);
    expect(main.read(file)).toBe("target\n");
    expect(main.read(second)).toBe("also target\n");
    expect(main.git("status", "--porcelain")).toBe("");
    await expect(state()).rejects.toThrow(/刷新/);
  });

  it("never discards edits made outside Flow or takes over an externally restarted merge", async () => {
    const { main, other, prepare, source, apply, state, read } = await setup();
    other.write(file, "other");
    other.commit();
    main.write(file, "target");
    main.commit();
    await prepare();
    const { revision } = await state();
    const picked = await read(revision);
    main.write(file, "manual change\n");
    await expect(apply({ action: "resolve", revision, path: file, text: "resolve", version: picked.working.version }))
      .rejects.toThrow(/刷新/);
    const changed = await state();
    expect(changed.canAbort).toBe(false);
    await expect(apply({ action: "abort", revision: changed.revision })).rejects.toThrow(/外部/);
    expect(main.read(file)).toBe("manual change\n");
    main.git("merge", "--abort");
    expect(() => main.git("merge", "--no-commit", source)).toThrow();
    const external = await state();
    expect(external).toMatchObject({ managed: false, canAbort: false, canCommit: false });
    await expect(apply({ action: "abort", revision: external.revision })).rejects.toThrow(/终端/);
    expect(main.git("rev-parse", "MERGE_HEAD")).toBe(other.head());
  });

  it("treats binary conflicts and other operations as manual, and never invokes an external merge driver", async () => {
    const { main, other, prepare, compare, apply, state, read, worktreeId, run } = await setup();
    main.write(file, Buffer.from([0, 1, 2]));
    main.commit();
    other.write(file, Buffer.from([0, 1, 3]));
    other.commit();
    main.git("config", "merge.custom.driver", "exit 1");
    const blocked = await compare();
    expect(blocked.blockers.join()).toContain("合并驱动");
    await expect(prepare()).rejects.toThrow(/合并驱动/);
    main.git("config", "--unset", "merge.custom.driver");
    await prepare();
    const pending = await state();
    expect(pending.conflicts[0]).toMatchObject({ path: file, editable: false });
    await expect(read(pending.revision)).rejects.toThrow(/终端/);
    await apply({ action: "abort", revision: pending.revision });
    expect(() => main.git("cherry-pick", other.head())).toThrow();
    expect((await run({ type: "worktree.catalog", worktreeId })).target.operation).toBe("cherry-pick");
    const external = await state();
    expect(external.managed).toBe(false);
    await expect(apply({ action: "resolve", revision: external.revision, version: "", path: file, text: "bad" }))
      .rejects.toThrow(/普通/);
    expect(main.git("rev-parse", "CHERRY_PICK_HEAD")).toBe(other.head());
  });

  it("retires a proven integrated checkout while retaining the branch, never force-removing ignored files", async () => {
    const { main, other, source, worktree, worktreeId, project, server, run, compare, apply } = await setup();
    other.write(file, "other");
    const sha = other.commit();
    const first = await compare();
    const req = { action: "retire" as const, revision: first.revision, source };
    await expect(apply(req)).rejects.toThrow(/完整合入/);
    await apply({ ...req, action: "advance" });
    await expect(apply(req)).rejects.toThrow(/刷新/);
    const current = await compare();
    const retire = () => apply({ ...req, revision: current.revision });
    other.write("config.env", "keep");
    expect((await compare()).retirementBlocker).toContain("忽略");
    await expect(retire()).rejects.toThrow(/忽略/);
    await expect(run({ type: "worktree.remove", worktreeId: worktree.id })).rejects.toThrow(/忽略/);
    expect(other.read("config.env")).toBe("keep");
    unlinkSync(join(other.path, "config.env"));
    const child = (await run({ type: "worktree.create", projectId: project.id, name: "downstream", parentWorktreeId: worktree.id })).worktree;
    await expect(retire()).rejects.toThrow(/下游/);
    await run({ type: "worktree.remove", worktreeId: child.id });
    const remove = vi.spyOn(server.worktrees, "removeIsolatedWorktree");
    expect(await retire()).toMatchObject({ removedId: worktree.id });
    expect(remove).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: worktree.id }), false);
    expect(server.store.getWorktree(worktree.id)).toBeFalsy();
    expect(existsSync(other.path)).toBe(false);
    expect(main.git("rev-parse", source)).toBe(sha);
    expect((await run({ type: "worktree.catalog", worktreeId })).local).toContainEqual({ branch: source, head: sha });
    const retained = await compare();
    expect(retained.relation).toBe("included");
    const mounted = await apply({ action: "mount", source, revision: retained.revision });
    const created = server.store.getWorktree(mounted.createdId!)!;
    expect(created.parentWorktreeId).toBe(worktreeId);
    expect(created.id).not.toBe(worktree.id);
    expect(tree(created.path).git("branch", "--show-current")).toBe(source);
    expect(tree(created.path).head()).toBe(sha);
    expect(main.head()).toBe(sha);
    await expect(apply({ action: "mount", source, revision: retained.revision })).rejects.toThrow();
  });

  it("pins newly created child worktrees to the reviewed parent, and can merge into the child without touching main", async () => {
    const { start, main, other, source, worktreeId, worktree, project, run } = await setup();
    const create = (parentHead: string) => run({ type: "worktree.create", projectId: project.id, baseRef: source,
      parentWorktreeId: worktree.id, parentHead, name: "parallel branch" });
    other.write("README", "from parent");
    const parent = other.commit();
    await expect(create(start)).rejects.toThrow(/刷新/);
    await expect(run({ type: "worktree.create", projectId: project.id, baseRef: source, parentHead: parent,
      parentWorktreeId: worktreeId, name: "wrong parent" })).rejects.toThrow(/刷新/);
    const child = (await create(parent)).worktree;
    expect(child).toMatchObject({ baseCommit: parent, baseRef: source, parentWorktreeId: worktree.id });
    other.write(file, "next integration");
    const sha = other.commit();
    const change = await run({ type: "worktree.compare", worktreeId: child.id, source });
    expect(change).toMatchObject({ sourceHead: sha, targetHead: parent, relation: "fast-forward" });
    await run({ type: "worktree.integrate", worktreeId: child.id, change: { action: "advance", source, revision: change.revision } });
    expect(tree(child.path).head()).toBe(sha);
    expect(main.head()).toBe(start);
    expect(main.read(file)).toBe(base);
  });

  it("rejects external marker staging and a failed commit hook while keeping a recoverable merge", async () => {
    const { main, other, apply, prepare, state } = await setup();
    main.write(file, "current");
    const left = main.commit();
    other.write(file, "incoming");
    const right = other.commit();
    await prepare();
    main.git("--literal-pathspecs", "add", "--", file);
    const bad = await state();
    expect(bad.canCommit).toBe(false);
    expect(bad.commitReason).toContain("标记");
    const finish = (revision: string) => apply({ action: "finish", revision, message: "merge" });
    await expect(finish(bad.revision)).rejects.toThrow(/标记/);
    main.write(file, "resolved  \n");
    main.git("--literal-pathspecs", "add", "--", file);
    const hookDir = join(main.path, ".git", "custom-hooks");
    mkdirSync(hookDir);
    main.git("config", "core.hooksPath", hookDir);
    const hook = join(hookDir, "pre-commit");
    writeFileSync(hook, "#!/bin/sh\necho blocked-by-hook >&2\nexit 1\n", { mode: 0o755 });
    const clean = await state();
    expect(clean).toMatchObject({ canCommit: true, canAbort: false });
    await expect(finish(clean.revision)).rejects.toThrow(/blocked-by-hook/);
    expect(main.head()).toBe(left);
    expect(main.git("rev-parse", "MERGE_HEAD")).toBe(right);
    expect((await state()).managed).toBe(true);
    unlinkSync(hook);
    await finish(clean.revision);
    expect(main.git("show", "-s", "--format=%P")).toBe(left + " " + right);
  });

  it("blocks abort when a new ignored file occupies a deleted path", async () => {
    const { main, other, apply, state, prepare } = await setup();
    main.write("config.env", "tracked");
    main.git("add", "-f", "--", "config.env");
    main.commit();
    other.git("merge", "--ff-only", "main");
    other.git("rm", "config.env");
    other.commit();
    await prepare();
    expect((await state()).canAbort).toBe(true);
    main.write("config.env", "must remain");
    const updated = await state();
    expect(updated.canAbort).toBe(false);
    await expect(apply({ action: "abort", revision: updated.revision })).rejects.toThrow(/忽略/);
    expect(main.read("config.env")).toBe("must remain");
  });

  it("requires ancestry even when a squash or independent commits produce identical trees", async () => {
    const { main, other, source, compare, apply, state } = await setup();
    for (const wt of [main, other]) wt.write("README", "same result");
    const left = main.commit("squashed update");
    const right = other.commit("original update");
    expect(main.git("rev-parse", "HEAD^{tree}")).toBe(other.git("rev-parse", "HEAD^{tree}"));
    const p = await compare();
    expect(p).toMatchObject({ relation: "diverged", result: [], ahead: 1, behind: 1, conflicts: [] });
    await expect(apply({ action: "retire", source, revision: p.revision })).rejects.toThrow(/完整合入/);
    await apply({ action: "prepare", source, revision: p.revision });
    const pending = await state();
    expect(pending).toMatchObject({ canCommit: true, staged: [] });
    expect(pending.managed).toBe(true);
    await apply({ action: "finish", revision: pending.revision, message: "保留原分支历史" });
    expect(main.git("show", "-s", "--format=%P")).toBe(left + " " + right);
    expect((await compare()).relation).toBe("included");
  });

  it("stops using a free branch if another tool checks it out after the preview", async () => {
    const { main, other, start, worktreeId, run, compare, patch, apply } = await setup();
    other.write(file, "parallel edit\n");
    const tip = other.commit();
    const source = "feature/parallel";
    main.git("branch", source, tip);
    const preview = await compare(source);
    expect(preview).toMatchObject({ relation: "fast-forward", blockers: [] });
    expect(preview.sourceId).toBeUndefined();

    const outside = tree(join(root!, "外部 工作树"));
    main.git("worktree", "add", outside.path, source);
    outside.write(file, "new draft in another tool\n");
    const catalog = await run({ type: "worktree.catalog", worktreeId });
    expect(catalog.local.some(row => row.branch === source)).toBe(false);
    await expect(patch(preview, file)).rejects.toThrow(/刷新/);
    await expect(compare(source)).rejects.toThrow(/检出位置/);
    for (const action of ["advance", "mount"] as const)
      await expect(apply({ action, source, revision: preview.revision })).rejects.toThrow(/检出位置/);
    expect(main.head()).toBe(start);
    expect(outside.head()).toBe(tip);
    expect(outside.read(file)).toBe("new draft in another tool\n");
  });

  it("refuses hidden checkout changes and prevents invalid local-branch or operation mutations", async () => {
    const { main, other, source, start, compare, apply, worktreeId, run } = await setup();
    other.write("README", "incoming");
    other.commit();
    main.git("update-index", "--assume-unchanged", "README");
    main.write("README", "hidden");
    const p = await compare();
    expect(p.blockers.join()).toContain("隐藏");
    await expect(apply({ action: "advance", revision: p.revision, source })).rejects.toThrow(/隐藏/);
    await expect(run({ type: "worktree.mergePatch", worktreeId, source, path: "README",
      range: "result", revision: "foreign" })).rejects.toThrow(/刷新/);
    await expect(apply({ action: "mount", source, revision: p.revision })).rejects.toThrow(/检出/);
    expect(main.read("README")).toBe("hidden");
    expect(main.head()).toBe(start);
  });
});
