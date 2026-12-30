import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFlowServer, type FlowServerHandle } from "../server.js";
import { buildCompareUrl, sanitizeGitText, sanitizeGitUrl } from "./ticketPush.js";

const roots: string[] = [];
let server: FlowServerHandle | undefined;

function tempDir(prefix = "flow-ticket-push-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    windowsHide: true,
    stdio: "pipe",
    encoding: "utf8",
  }).trim();
}

function initRepo(dir: string, options?: { withBareRemote?: boolean; barePath?: string }) {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-b", "main", "--template=");
  git(dir, "config", "user.name", "Flow Test");
  git(dir, "config", "user.email", "test@flow.local");
  git(dir, "config", "commit.gpgSign", "false");
  writeFileSync(join(dir, "README.md"), "# Demo\n");
  git(dir, "add", "README.md");
  git(dir, "commit", "-m", "initial commit");

  if (options?.withBareRemote) {
    const bareDir = options.barePath ?? tempDir("flow-bare-");
    git(bareDir, "init", "--bare", "--initial-branch=main", "--template=");
    git(dir, "remote", "add", "origin", bareDir);
    git(dir, "push", "-u", "origin", "main");
    return { bareDir };
  }
  return { bareDir: undefined };
}

async function createDoneTicket(params: {
  run: FlowServerHandle["executeCommand"];
  projectId: string;
  claim?: boolean;
  title?: string;
}) {
  const { ticket } = await params.run({
    type: "ticket.create",
    projectId: params.projectId,
    title: params.title ?? "实现 Git 上传",
    priority: "P1",
    useCase: "验收完成后推送代码",
    acceptance: ["完成预检", "推送并持久化回执"],
  });
  let worktreeId: string | undefined;
  let branch: string | undefined;
  let worktreePath: string | undefined;
  if (params.claim !== false) {
    const claimed = await params.run({
      type: "ticket.claim",
      projectId: params.projectId,
      ticketId: ticket.id,
      startChat: false,
    });
    worktreeId = claimed.worktree?.id;
    branch = claimed.worktree?.branch;
    worktreePath = claimed.worktree?.path;
  }
  const { ticket: doneTicket } = await params.run({
    type: "ticket.update",
    projectId: params.projectId,
    ticketId: ticket.id,
    status: "done",
  });
  return { ticket: doneTicket, worktreeId, branch, worktreePath };
}

afterEach(async () => {
  await server?.close();
  server = undefined;
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

describe("git URL sanitization and compare URLs", () => {
  it("strips embedded usernames, passwords, tokens, and query secrets", () => {
    expect(sanitizeGitUrl("https://alice:s3cr3t@github.com/acme/flow.git")).toBe(
      "https://github.com/acme/flow.git"
    );
    expect(sanitizeGitUrl("https://ghp_topSecretToken@github.com/acme/flow.git?token=abc#frag")).toBe(
      "https://github.com/acme/flow.git"
    );
    expect(sanitizeGitUrl("http://oauth2:glpat-xyz@gitlab.local:8080/group/app.git")).toBe(
      "http://gitlab.local:8080/group/app.git"
    );
    expect(sanitizeGitUrl("git@github.com:acme/flow.git")).toBe("git@github.com:acme/flow.git");
    expect(sanitizeGitUrl("alice:secretpass@github.com:acme/flow.git")).toBe("alice@github.com:acme/flow.git");
    expect(
      sanitizeGitText("fatal: unable to access 'https://alice:topSecret99@example.com/org/repo.git/': 401")
    ).toBe("fatal: unable to access 'https://example.com/org/repo.git/': 401");
  });

  it("builds compare URLs for hosted repos without leaking credentials and ignores local paths", () => {
    expect(buildCompareUrl("https://ghp_secret@github.com/acme/flow.git", "main", "flow/e-10-t1")).toBe(
      "https://github.com/acme/flow/compare/main...flow/e-10-t1?expand=1"
    );
    expect(buildCompareUrl("git@github.com:acme/flow.git", "main", "feat/e-10-t1")).toBe(
      "https://github.com/acme/flow/compare/main...feat/e-10-t1?expand=1"
    );
    expect(buildCompareUrl("https://oauth2:secret@gitlab.com/team/sub/repo.git", "main", "feat/e-10-t1")).toBe(
      "https://gitlab.com/team/sub/repo/-/compare/main...feat/e-10-t1"
    );
    expect(buildCompareUrl("https://github.com/acme/flow.git", "main", "main")).toBeUndefined();
    expect(buildCompareUrl("C:\\tmp\\bare.git", "main", "flow/e-10-t1")).toBeUndefined();
  });
});

describe("ticket git preflight, push, policies, and persistence", () => {
  it("pushes a clean feature branch to a bare remote, sets upstream, and persists gitDelivery across restarts", async () => {
    const repoDir = join(tempDir("flow-repo-"), "app");
    const { bareDir } = initRepo(repoDir, { withBareRemote: true });
    const dataDir = tempDir("flow-data-");

    server = await createFlowServer({ port: 0, dataDir });
    const run = server.executeCommand;
    const { project } = await run({ type: "project.import", repoPath: repoDir });

    const { ticket: openTicket } = await run({
      type: "ticket.create",
      projectId: project.id,
      title: "历史兼容单子",
      priority: "P2",
      useCase: "未推送过的单子无 gitDelivery 字段",
      acceptance: ["向下兼容"],
    });
    expect(openTicket.gitDelivery).toBeUndefined();
    await expect(
      run({ type: "ticket.git.status", projectId: project.id, ticketId: openTicket.id })
    ).rejects.toThrow(/done/);

    const { ticket, branch, worktreePath } = await createDoneTicket({ run, projectId: project.id });
    writeFileSync(join(worktreePath!, "feature.txt"), "hello feature\n");
    git(worktreePath!, "add", "feature.txt");
    git(worktreePath!, "commit", "-m", "add feature file");
    const expectedSha = git(worktreePath!, "rev-parse", "HEAD");

    const preflight = await run({
      type: "ticket.git.status",
      projectId: project.id,
      ticketId: ticket.id,
    });
    expect(preflight.canPush).toBe(true);
    expect(preflight.branch).toBe(branch);
    expect(preflight.targetBranch).toBe(branch);
    expect(preflight.selectedRemote).toBe("origin");
    expect(preflight.remotes).toHaveLength(1);
    expect(preflight.hasUncommittedChanges).toBe(false);
    expect(preflight.uncommittedFiles).toEqual([]);
    expect(preflight.ahead).toBe(1);
    expect(preflight.behind).toBe(0);
    expect(preflight.remoteBranchExists).toBe(false);
    expect(preflight.latestDelivery).toBeUndefined();
    expect(preflight.upToDateWithDelivery).toBe(false);

    const pushResult = await run({
      type: "ticket.git.push",
      projectId: project.id,
      ticketId: ticket.id,
      revision: preflight.revision,
    });
    expect(pushResult.committed).toBe(false);
    expect(pushResult.delivery).toMatchObject({
      remote: "origin",
      branch: branch!,
      commitSha: expectedSha,
      pushedBy: server.tickets.currentMemberName,
    });
    expect(pushResult.ticket.gitDelivery).toEqual(pushResult.delivery);

    // Verify bare remote received the exact commit and local branch tracks upstream.
    expect(git(bareDir!, "rev-parse", `refs/heads/${branch}`)).toBe(expectedSha);
    expect(git(worktreePath!, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}")).toBe(
      `origin/${branch}`
    );

    // Preflight after push reports up-to-date delivery status and 0 ahead/behind.
    const afterPush = await run({
      type: "ticket.git.status",
      projectId: project.id,
      ticketId: ticket.id,
    });
    expect(afterPush.remoteBranchExists).toBe(true);
    expect(afterPush.ahead).toBe(0);
    expect(afterPush.behind).toBe(0);
    expect(afterPush.latestDelivery).toEqual(pushResult.delivery);
    expect(afterPush.upToDateWithDelivery).toBe(true);

    // Restart server and verify both historical ticket (no gitDelivery) and pushed ticket (with gitDelivery) survive.
    await server.close();
    server = await createFlowServer({ port: 0, dataDir });
    const snapshot = server.store.getSnapshot();
    expect(snapshot.teamTickets.find(t => t.id === openTicket.id)?.gitDelivery).toBeUndefined();
    expect(snapshot.teamTickets.find(t => t.id === ticket.id)?.gitDelivery).toEqual(pushResult.delivery);
  });

  it("commits uncommitted changes with confirmed revision before pushing and rejects stale revisions", async () => {
    const repoDir = join(tempDir("flow-repo-"), "app");
    const { bareDir } = initRepo(repoDir, { withBareRemote: true });
    server = await createFlowServer({ port: 0, dataDir: tempDir("flow-data-") });
    const run = server.executeCommand;
    const { project } = await run({ type: "project.import", repoPath: repoDir });
    const { ticket, branch, worktreePath } = await createDoneTicket({ run, projectId: project.id });

    writeFileSync(join(worktreePath!, "README.md"), "# Updated\n");
    writeFileSync(join(worktreePath!, "new-file.ts"), "export const v = 1;\n");

    const preflight = await run({
      type: "ticket.git.status",
      projectId: project.id,
      ticketId: ticket.id,
    });
    expect(preflight.hasUncommittedChanges).toBe(true);
    expect(preflight.uncommittedFiles.map(f => f.path).sort()).toEqual(["README.md", "new-file.ts"]);
    expect(preflight.defaultCommitMessage).toContain(ticket.id);

    // Reject missing commit message and explicit commitUncommitted: false.
    await expect(
      run({
        type: "ticket.git.push",
        projectId: project.id,
        ticketId: ticket.id,
        revision: preflight.revision,
      })
    ).rejects.toThrow(/提交说明/);
    await expect(
      run({
        type: "ticket.git.push",
        projectId: project.id,
        ticketId: ticket.id,
        revision: preflight.revision,
        commitMessage: "feat: submit",
        commitUncommitted: false,
      })
    ).rejects.toThrow(/未提交改动/);

    // Modifying an untracked file invalidates the preflight revision (TOCTOU guard).
    writeFileSync(join(worktreePath!, "new-file.ts"), "export const v = 2;\n");
    await expect(
      run({
        type: "ticket.git.push",
        projectId: project.id,
        ticketId: ticket.id,
        revision: preflight.revision,
        commitMessage: "feat: submit changes",
      })
    ).rejects.toThrow(/重新预检/);

    const refreshed = await run({
      type: "ticket.git.status",
      projectId: project.id,
      ticketId: ticket.id,
    });
    const pushed = await run({
      type: "ticket.git.push",
      projectId: project.id,
      ticketId: ticket.id,
      revision: refreshed.revision,
      commitMessage: "feat: commit and push ticket work",
    });
    expect(pushed.committed).toBe(true);
    expect(pushed.delivery.commitSha).toBe(git(worktreePath!, "rev-parse", "HEAD"));
    expect(git(bareDir!, "rev-parse", `refs/heads/${branch}`)).toBe(pushed.delivery.commitSha);
    expect(git(bareDir!, "show", `${pushed.delivery.commitSha}:new-file.ts`)).toBe("export const v = 2;");
    expect(git(worktreePath!, "log", "-1", "--format=%s")).toBe("feat: commit and push ticket work");
  });

  it("refuses non-fast-forward pushes without force pushing or mutating persisted gitDelivery", async () => {
    const repoDir = join(tempDir("flow-repo-"), "app");
    const { bareDir } = initRepo(repoDir, { withBareRemote: true });
    server = await createFlowServer({ port: 0, dataDir: tempDir("flow-data-") });
    const run = server.executeCommand;
    const { project } = await run({ type: "project.import", repoPath: repoDir });
    const { ticket, branch, worktreePath } = await createDoneTicket({ run, projectId: project.id });

    // Initial push succeeds.
    writeFileSync(join(worktreePath!, "step1.txt"), "one\n");
    git(worktreePath!, "add", "step1.txt");
    git(worktreePath!, "commit", "-m", "step 1");
    const firstStatus = await run({ type: "ticket.git.status", projectId: project.id, ticketId: ticket.id });
    const firstPush = await run({
      type: "ticket.git.push",
      projectId: project.id,
      ticketId: ticket.id,
      revision: firstStatus.revision,
    });

    // Another clone advances the same remote branch.
    const otherClone = join(tempDir("flow-clone-"), "other");
    git(tmpdir(), "clone", bareDir!, otherClone);
    git(otherClone, "config", "user.name", "Teammate");
    git(otherClone, "config", "user.email", "teammate@flow.local");
    git(otherClone, "config", "commit.gpgSign", "false");
    git(otherClone, "checkout", branch!);
    writeFileSync(join(otherClone, "remote.txt"), "from teammate\n");
    git(otherClone, "add", "remote.txt");
    git(otherClone, "commit", "-m", "remote commit");
    git(otherClone, "push", "origin", branch!);
    const remoteHead = git(bareDir!, "rev-parse", `refs/heads/${branch}`);

    // Local branch adds a diverging commit.
    writeFileSync(join(worktreePath!, "local.txt"), "from local\n");
    git(worktreePath!, "add", "local.txt");
    git(worktreePath!, "commit", "-m", "local diverging commit");

    const diverged = await run({ type: "ticket.git.status", projectId: project.id, ticketId: ticket.id });
    expect(diverged.ahead).toBe(1);
    expect(diverged.behind).toBe(1);
    expect(diverged.upToDateWithDelivery).toBe(false);

    await expect(
      run({
        type: "ticket.git.push",
        projectId: project.id,
        ticketId: ticket.id,
        revision: diverged.revision,
      })
    ).rejects.toThrow(/非快进|强制推送/);

    // Remote must NOT have been force-overwritten and previous gitDelivery remains intact.
    expect(git(bareDir!, "rev-parse", `refs/heads/${branch}`)).toBe(remoteHead);
    const savedTicket = server.store.getSnapshot().teamTickets.find(t => t.id === ticket.id);
    expect(savedTicket?.gitDelivery).toEqual(firstPush.delivery);
  });

  it("reports missing remote, conflict markers, branch mismatch, and busy worktree errors", async () => {
    const repoDir = join(tempDir("flow-repo-"), "app");
    initRepo(repoDir, { withBareRemote: false });
    server = await createFlowServer({ port: 0, dataDir: tempDir("flow-data-") });
    const run = server.executeCommand;
    const { project } = await run({ type: "project.import", repoPath: repoDir });
    const { ticket, worktreeId, worktreePath } = await createDoneTicket({ run, projectId: project.id });

    // No remote configured.
    const noRemoteStatus = await run({
      type: "ticket.git.status",
      projectId: project.id,
      ticketId: ticket.id,
    });
    expect(noRemoteStatus.remotes).toEqual([]);
    expect(noRemoteStatus.canPush).toBe(false);
    expect(noRemoteStatus.blockReason).toMatch(/远端/);
    await expect(
      run({
        type: "ticket.git.push",
        projectId: project.id,
        ticketId: ticket.id,
        revision: noRemoteStatus.revision,
      })
    ).rejects.toThrow(/远端/);

    // Active running task on worktree blocks push via ensureIdle.
    const { session } = await run({
      type: "session.create",
      worktreeId: worktreeId!,
      providerId: "mock",
    });
    server.store.updateAgentSession(session.id, { status: "running" });
    await expect(
      run({
        type: "ticket.git.push",
        projectId: project.id,
        ticketId: ticket.id,
        revision: noRemoteStatus.revision,
      })
    ).rejects.toThrow(/正在进行/);
    server.store.updateAgentSession(session.id, { status: "idle" });

    // Merge conflict blocks preflight.
    const gitDir = git(worktreePath!, "rev-parse", "--absolute-git-dir");
    const headSha = git(worktreePath!, "rev-parse", "HEAD");
    writeFileSync(join(gitDir, "MERGE_HEAD"), `${headSha}\n`);
    await expect(
      run({ type: "ticket.git.status", projectId: project.id, ticketId: ticket.id })
    ).rejects.toThrow(/冲突|合并|变基/);
    rmSync(join(gitDir, "MERGE_HEAD"), { force: true });

    // External branch switch breaks branch consistency.
    git(worktreePath!, "switch", "-c", "rogue-branch");
    await expect(
      run({ type: "ticket.git.status", projectId: project.id, ticketId: ticket.id })
    ).rejects.toThrow(/分支/);
  });

  it("never leaks embedded remote URL credentials in status snapshots or push error messages", async () => {
    const repoDir = join(tempDir("flow-repo-"), "app");
    initRepo(repoDir, { withBareRemote: false });
    const secretUser = "alice_ci";
    const secretPass = "ghp_SuperSecretToken987654";
    git(repoDir, "remote", "add", "origin", `https://${secretUser}:${secretPass}@127.0.0.1:1/acme/flow.git`);

    server = await createFlowServer({ port: 0, dataDir: tempDir("flow-data-") });
    const run = server.executeCommand;
    const { project } = await run({ type: "project.import", repoPath: repoDir });
    const { ticket, branch } = await createDoneTicket({ run, projectId: project.id });

    const preflight = await run({
      type: "ticket.git.status",
      projectId: project.id,
      ticketId: ticket.id,
    });
    expect(preflight.remotes).toEqual([{ name: "origin", url: "https://127.0.0.1:1/acme/flow.git" }]);
    expect(preflight.compareUrl).toBe(`https://127.0.0.1:1/acme/flow/compare/main...${branch}`);
    expect(JSON.stringify(preflight)).not.toContain(secretUser);
    expect(JSON.stringify(preflight)).not.toContain(secretPass);

    let pushError = "";
    try {
      await run({
        type: "ticket.git.push",
        projectId: project.id,
        ticketId: ticket.id,
        revision: preflight.revision,
      });
    } catch (err) {
      pushError = err instanceof Error ? err.message : String(err);
    }
    expect(pushError).toContain("Git 推送失败");
    expect(pushError).not.toContain(secretUser);
    expect(pushError).not.toContain(secretPass);
  });

  it("enforces project gitDeliveryPolicy for branch_pr (intercept main + prefix + compareUrl) and direct_main", async () => {
    const repoDir = join(tempDir("flow-repo-"), "app");
    const { bareDir } = initRepo(repoDir, { withBareRemote: true });
    const dataDir = tempDir("flow-data-");
    server = await createFlowServer({ port: 0, dataDir });
    const run = server.executeCommand;
    const { project, mainWorktree } = await run({ type: "project.import", repoPath: repoDir });

    // Ticket working directly on main (unclaimed, so resolved to mainWorktree on "main").
    const { ticket } = await createDoneTicket({ run, projectId: project.id, claim: false });
    writeFileSync(join(repoDir, "main-change.txt"), "main commit\n");
    git(repoDir, "add", "main-change.txt");
    git(repoDir, "commit", "-m", "work on main");
    const mainHead = git(repoDir, "rev-parse", "HEAD");

    // 1. Default / explicit branch_pr policy with branchPrefix intercepts pushing to defaultBranch "main".
    const { project: branchPrProject } = await run({
      type: "project.update",
      projectId: project.id,
      gitDeliveryPolicy: {
        uploadMode: "branch_pr",
        remoteName: "origin",
        branchPrefix: "feat/",
      },
    });
    expect(branchPrProject.gitDeliveryPolicy).toEqual({
      uploadMode: "branch_pr",
      remoteName: "origin",
      branchPrefix: "feat/",
    });

    const blockedMain = await run({
      type: "ticket.git.status",
      projectId: project.id,
      ticketId: ticket.id,
      worktreeId: mainWorktree.id,
    });
    expect(blockedMain.canPush).toBe(false);
    expect(blockedMain.blockReason).toMatch(/branch_pr|主分支/);
    expect(blockedMain.suggestedBranch).toBe(`feat/${ticket.id.toLowerCase()}`);

    await expect(
      run({
        type: "ticket.git.push",
        projectId: project.id,
        ticketId: ticket.id,
        worktreeId: mainWorktree.id,
        revision: blockedMain.revision,
      })
    ).rejects.toThrow(/branch_pr|主分支/);

    // Non-conforming feature branch prefix is also rejected.
    const badPrefix = await run({
      type: "ticket.git.status",
      projectId: project.id,
      ticketId: ticket.id,
      worktreeId: mainWorktree.id,
      targetBranch: "hotfix/other",
    });
    expect(badPrefix.canPush).toBe(false);
    expect(badPrefix.blockReason).toMatch(/feat\//);

    // Conforming feature branch target succeeds in branch_pr mode.
    const goodFeature = await run({
      type: "ticket.git.status",
      projectId: project.id,
      ticketId: ticket.id,
      worktreeId: mainWorktree.id,
      targetBranch: blockedMain.suggestedBranch,
    });
    expect(goodFeature.canPush).toBe(true);
    const featurePush = await run({
      type: "ticket.git.push",
      projectId: project.id,
      ticketId: ticket.id,
      worktreeId: mainWorktree.id,
      targetBranch: blockedMain.suggestedBranch,
      revision: goodFeature.revision,
    });
    expect(featurePush.delivery.branch).toBe(`feat/${ticket.id.toLowerCase()}`);
    expect(git(bareDir!, "rev-parse", `refs/heads/feat/${ticket.id.toLowerCase()}`)).toBe(mainHead);

    // 2. Switch project to direct_main (e.g. CF02) and verify persistence across restart + direct main push.
    const { project: directProject } = await run({
      type: "project.update",
      projectId: project.id,
      gitDeliveryPolicy: { uploadMode: "direct_main", remoteName: "origin" },
    });
    expect(directProject.gitDeliveryPolicy).toEqual({ uploadMode: "direct_main", remoteName: "origin" });

    await server.close();
    server = await createFlowServer({ port: 0, dataDir });
    expect(server.store.getProject(project.id)?.gitDeliveryPolicy).toEqual({
      uploadMode: "direct_main",
      remoteName: "origin",
    });

    const directStatus = await server.executeCommand({
      type: "ticket.git.status",
      projectId: project.id,
      ticketId: ticket.id,
      worktreeId: mainWorktree.id,
    });
    expect(directStatus.canPush).toBe(true);
    expect(directStatus.targetBranch).toBe("main");
    expect(directStatus.compareUrl).toBeUndefined();

    const directPush = await server.executeCommand({
      type: "ticket.git.push",
      projectId: project.id,
      ticketId: ticket.id,
      worktreeId: mainWorktree.id,
      revision: directStatus.revision,
    });
    expect(directPush.delivery.branch).toBe("main");
    expect(directPush.delivery.compareUrl).toBeUndefined();
    expect(git(bareDir!, "rev-parse", "refs/heads/main")).toBe(mainHead);

    // 3. Custom remoteName in policy selects that remote and blocks if missing.
    await server.executeCommand({
      type: "project.update",
      projectId: project.id,
      gitDeliveryPolicy: { uploadMode: "direct_main", remoteName: "missing-remote" },
    });
    const missingRemote = await server.executeCommand({
      type: "ticket.git.status",
      projectId: project.id,
      ticketId: ticket.id,
      worktreeId: mainWorktree.id,
    });
    expect(missingRemote.canPush).toBe(false);
    expect(missingRemote.blockReason).toMatch(/missing-remote/);

    const upstreamBare = tempDir("flow-upstream-");
    git(upstreamBare, "init", "--bare", "--initial-branch=main", "--template=");
    git(repoDir, "remote", "add", "upstream", upstreamBare);
    await server.executeCommand({
      type: "project.update",
      projectId: project.id,
      gitDeliveryPolicy: { uploadMode: "direct_main", remoteName: "upstream" },
    });
    const upstreamStatus = await server.executeCommand({
      type: "ticket.git.status",
      projectId: project.id,
      ticketId: ticket.id,
      worktreeId: mainWorktree.id,
    });
    expect(upstreamStatus.canPush).toBe(true);
    expect(upstreamStatus.selectedRemote).toBe("upstream");
    const upstreamPush = await server.executeCommand({
      type: "ticket.git.push",
      projectId: project.id,
      ticketId: ticket.id,
      worktreeId: mainWorktree.id,
      revision: upstreamStatus.revision,
    });
    expect(upstreamPush.delivery.remote).toBe("upstream");
    expect(git(upstreamBare, "rev-parse", "refs/heads/main")).toBe(mainHead);
  }, 120_000);
});
