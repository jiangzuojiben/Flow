import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectRecord, TeamTicketRecord, TicketEpicRecord, WorktreeRecord } from "@flow/shared";
import { createFlowServer, type FlowServerHandle } from "../server.js";
import { GitTicketRepository } from "./ticketRepository.js";

let root: string;
let server: FlowServerHandle | undefined;

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, windowsHide: true, encoding: "utf8", stdio: "pipe" }).trim();
}

async function setupGitRepoWithTickets() {
  root = mkdtempSync(join(tmpdir(), "flow-batch-claim-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.name", "Flow Test");
  git(repo, "config", "user.email", "test@flow.local");
  git(repo, "config", "commit.gpgSign", "false");
  git(repo, "config", "core.autocrlf", "false");
  git(repo, "config", "core.hooksPath", join(root, "no-hooks"));
  writeFileSync(join(repo, "README.md"), "# demo\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-m", "init");
  const head = git(repo, "rev-parse", "HEAD");

  server = await createFlowServer({ port: 0, dataDir: join(root, "data") });
  const now = new Date().toISOString();
  server.store.teamHub = {
    paired: false,
    connected: false,
    self: { id: "me-1", name: "Alice", handle: "alice", online: true, lastSeenAt: now },
    members: [],
  };
  const project: ProjectRecord = {
    id: "proj-1",
    name: "Demo",
    defaultBranch: "main",
    isGitRepo: true,
    repoPath: repo,
    createdAt: now,
    updatedAt: now,
  };
  const mainWt: WorktreeRecord = {
    id: "wt-main",
    projectId: project.id,
    name: "main",
    branch: "main",
    baseRef: "main",
    baseCommit: head,
    path: repo,
    isMainCheckout: true,
    status: "ready",
    createdAt: now,
    updatedAt: now,
  };
  server.store.upsertProjectWithMainWorktree(project, mainWt);

  const epic: TicketEpicRecord = {
    id: "E-01",
    projectId: project.id,
    title: "批量认领测试母单",
    summary: "验证批量认领能力",
    createdBy: "Alice",
    createdAt: now,
    updatedAt: now,
  };
  const makeTicket = (id: string, extra: Partial<TeamTicketRecord> = {}): TeamTicketRecord => ({
    id,
    projectId: project.id,
    epicId: epic.id,
    title: `任务 ${id}`,
    priority: "P1",
    status: "open",
    useCase: `验证 ${id}`,
    dependsOn: [],
    acceptance: [{ id: `chk-${id}`, text: "完成", checked: false }],
    createdAt: now,
    updatedAt: now,
    ...extra,
  });

  const tickets: TeamTicketRecord[] = [
    makeTicket("E-01-T1", { agentSpec: { providerId: "mock" } }),
    makeTicket("E-01-T2"),
    makeTicket("E-01-T3", { dependsOn: ["E-01-T1"] }),
    makeTicket("E-01-T4", { status: "done" }),
  ];

  const repoStore = new GitTicketRepository(join(root, "data"));
  await repoStore.save(project, { epics: [], tickets: [] }, { epics: [epic], tickets });
  server.store.replaceTickets(project.id, [epic], tickets, "test.setup");

  return { repo, project, mainWt, epic, tickets };
}

afterEach(async () => {
  if (server) await server.close();
  vi.restoreAllMocks();
  server = undefined;
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
});

describe("ticket.claim.batch", () => {
  it("claims multiple open tickets in one repository commit and reports partial failures", async () => {
    const { repo, project, mainWt } = await setupGitRepoWithTickets();

    const commitsBefore = Number(git(repo, "rev-list", "--count", "refs/heads/flow-tickets"));
    const result = await server!.executeCommand({
      type: "ticket.claim.batch",
      projectId: project.id,
      ticketIds: ["E-01-T1", "E-01-T2", "E-01-T2", "E-01-T3", "E-01-T4", "E-01-T99"],
      baseWorktreeId: mainWt.id,
      providerId: "mock",
    });

    expect(result.claimed.map(c => c.ticket.id)).toEqual(["E-01-T1", "E-01-T2"]);
    expect(result.failed).toEqual([
      { ticketId: "E-01-T3", reason: "请先完成前置单 E-01-T1" },
      { ticketId: "E-01-T4", reason: "此单已提交验收或完成" },
      { ticketId: "E-01-T99", reason: "找不到单子 E-01-T99" },
    ]);

    for (const item of result.claimed) {
      expect(item.ticket.status).toBe("in_progress");
      expect(item.ticket.assignee).toBe("Alice");
      expect(item.worktree).toBeDefined();
      expect(item.worktree!.isMainCheckout).toBe(false);
      expect(existsSync(item.worktree!.path)).toBe(true);
      expect(item.session).toBeDefined();
      expect(item.session!.worktreeId).toBe(item.worktree!.id);
    }

    const commitsAfter = Number(git(repo, "rev-list", "--count", "refs/heads/flow-tickets"));
    expect(commitsAfter - commitsBefore).toBe(1);

    const snap = server!.store.getSnapshot();
    expect(snap.teamTickets.find(t => t.id === "E-01-T1")?.status).toBe("in_progress");
    expect(snap.teamTickets.find(t => t.id === "E-01-T2")?.status).toBe("in_progress");
    expect(snap.teamTickets.find(t => t.id === "E-01-T3")?.status).toBe("open");
    expect(snap.teamTickets.find(t => t.id === "E-01-T4")?.status).toBe("done");
  });

  it("rejects an empty ticketIds list", async () => {
    const { project } = await setupGitRepoWithTickets();
    await expect(
      server!.executeCommand({
        type: "ticket.claim.batch",
        projectId: project.id,
        ticketIds: ["  ", ""],
      }),
    ).rejects.toThrow("请至少选择一张要认领的单子");
  });

  it("rolls back all newly created worktrees and sessions if repository save fails", async () => {
    const { project, mainWt } = await setupGitRepoWithTickets();
    const saveSpy = vi.spyOn(GitTicketRepository.prototype, "save").mockRejectedValueOnce(new Error("simulated save failure"));

    const worktreesBefore = server!.store.listWorktreesForProject(project.id).length;
    const sessionsBefore = server!.store.getSnapshot().agentSessions.length;

    await expect(
      server!.executeCommand({
        type: "ticket.claim.batch",
        projectId: project.id,
        ticketIds: ["E-01-T1", "E-01-T2"],
        baseWorktreeId: mainWt.id,
        providerId: "mock",
      }),
    ).rejects.toThrow("simulated save failure");

    expect(saveSpy).toHaveBeenCalledOnce();
    expect(server!.store.listWorktreesForProject(project.id).length).toBe(worktreesBefore);
    expect(server!.store.getSnapshot().agentSessions.length).toBe(sessionsBefore);
    expect(server!.store.getSnapshot().teamTickets.find(t => t.id === "E-01-T1")?.status).toBe("open");
    expect(server!.store.getSnapshot().teamTickets.find(t => t.id === "E-01-T2")?.status).toBe("open");
  });
});
