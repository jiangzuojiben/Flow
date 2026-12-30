import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ProjectRecord,
  TeamTicketRecord,
  TicketEpicRecord,
  WorktreeRecord,
} from "@flow/shared";
import { createFlowHubServer } from "../hub/hubServer.js";
import { createFlowServer, type FlowServerHandle } from "../server.js";
import { GitTicketRepository } from "./ticketRepository.js";

let root: string | undefined;
let server: FlowServerHandle | undefined;

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    windowsHide: true,
    encoding: "utf8",
    stdio: "pipe",
  }).trim();
}

function ticketCommitCount(repo: string): number {
  return Number(git(repo, "rev-list", "--count", "refs/heads/flow-tickets"));
}

async function setupGitProject() {
  root = mkdtempSync(join(tmpdir(), "flow-ticket-service-"));
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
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

  const epics: TicketEpicRecord[] = [
    {
      id: "E-01",
      projectId: project.id,
      title: "主流程母单",
      summary: "初始母单目标",
      createdBy: "Alice",
      createdAt: now,
      updatedAt: now,
      nextTicketNumber: 5,
    },
    {
      id: "E-02",
      projectId: project.id,
      title: "空母单",
      summary: "没有子单的母单",
      createdBy: "Alice",
      createdAt: now,
      updatedAt: now,
      nextTicketNumber: 1,
    },
  ];

  const makeTicket = (id: string, extra: Partial<TeamTicketRecord> = {}): TeamTicketRecord => ({
    id,
    projectId: project.id,
    epicId: "E-01",
    title: `任务 ${id}`,
    kind: "feature",
    priority: "P1",
    status: "open",
    assignee: "Alice",
    reporter: "Alice",
    reviewer: "Alice",
    useCase: `验证 ${id}`,
    dependsOn: [],
    acceptance: [{ id: `chk-${id}`, text: "完成", checked: false }],
    createdAt: now,
    updatedAt: now,
    ...extra,
  });

  const tickets: TeamTicketRecord[] = [
    makeTicket("E-01-T1", { tags: ["backend", "legacy"] }),
    makeTicket("E-01-T2", { dependsOn: ["E-01-T1"], tags: ["frontend"] }),
    makeTicket("E-01-T3", { dependsOn: ["E-01-T2"] }),
    makeTicket("E-01-T4", { dependsOn: ["E-01-T1", "E-01-T2"] }),
  ];

  const repoStore = new GitTicketRepository(join(root, "data"));
  await repoStore.save(project, { epics: [], tickets: [] }, { epics, tickets });
  server.store.replaceTickets(project.id, epics, tickets, "test.setup");

  return { repo, project, mainWt, epics, tickets };
}

afterEach(async () => {
  if (server) await server.close();
  vi.restoreAllMocks();
  server = undefined;
  if (root) {
    rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    root = undefined;
  }
});

describe("ticket.epic.update & ticket.epic.delete", () => {
  it("updates epic title and summary atomically and validates inputs", async () => {
    const { repo, project } = await setupGitProject();
    const before = ticketCommitCount(repo);

    const updated = await server!.executeCommand({
      type: "ticket.epic.update",
      projectId: project.id,
      epicId: "E-01",
      title: "  重构后母单标题  ",
      summary: "  新的母单总目标  ",
    });

    expect(updated.epic.title).toBe("重构后母单标题");
    expect(updated.epic.summary).toBe("新的母单总目标");
    expect(ticketCommitCount(repo) - before).toBe(1);

    // Partial update preserves untouched field
    const partial = await server!.executeCommand({
      type: "ticket.epic.update",
      projectId: project.id,
      epicId: "E-01",
      title: "仅修改标题",
    });
    expect(partial.epic.title).toBe("仅修改标题");
    expect(partial.epic.summary).toBe("新的母单总目标");

    // Validation errors
    await expect(
      server!.executeCommand({
        type: "ticket.epic.update",
        projectId: project.id,
        epicId: "E-01",
      }),
    ).rejects.toThrow("请至少填写要修改的母单标题或总目标");

    await expect(
      server!.executeCommand({
        type: "ticket.epic.update",
        projectId: project.id,
        epicId: "E-01",
        title: "   ",
      }),
    ).rejects.toThrow("请填写母单标题");

    await expect(
      server!.executeCommand({
        type: "ticket.epic.update",
        projectId: project.id,
        epicId: "E-99",
        title: "不存在",
      }),
    ).rejects.toThrow("找不到母单 E-99");
  });

  it("deletes empty epic directly, requires cascade for non-empty epic, and cascade-deletes atomically", async () => {
    const { repo, project } = await setupGitProject();
    const before = ticketCommitCount(repo);

    // Empty epic E-02 deletes without cascade
    const emptyResult = await server!.executeCommand({
      type: "ticket.epic.delete",
      projectId: project.id,
      epicId: "E-02",
    });
    expect(emptyResult).toEqual({ deletedEpicId: "E-02", deletedTicketIds: [] });
    expect(ticketCommitCount(repo) - before).toBe(1);
    expect(server!.store.getSnapshot().ticketEpics.map(e => e.id)).toEqual(["E-01"]);

    // Non-empty epic E-01 blocked without cascade
    await expect(
      server!.executeCommand({
        type: "ticket.epic.delete",
        projectId: project.id,
        epicId: "E-01",
      }),
    ).rejects.toThrow(/仍有 4 张子单.*级联删除/);

    // Seed a completed auto-run record to verify stale auto-run cleanup on delete
    server!.store.upsertEpicAutoRun({
      projectId: project.id,
      epicId: "E-01",
      status: "completed",
      completedTicketIds: ["E-01-T1"],
      updatedAt: new Date().toISOString(),
    });

    // Cascade delete removes epic and all 4 tickets in one commit
    const beforeCascade = ticketCommitCount(repo);
    const cascadeResult = await server!.executeCommand({
      type: "ticket.epic.delete",
      projectId: project.id,
      epicId: "E-01",
      cascade: true,
    });
    expect(cascadeResult.deletedEpicId).toBe("E-01");
    expect(cascadeResult.deletedTicketIds).toEqual(["E-01-T1", "E-01-T2", "E-01-T3", "E-01-T4"]);
    expect(ticketCommitCount(repo) - beforeCascade).toBe(1);
    expect(server!.store.getSnapshot().ticketEpics).toHaveLength(0);
    expect(server!.store.getSnapshot().teamTickets).toHaveLength(0);
    expect(server!.store.listEpicAutoRuns()).toHaveLength(0);
  });

  it("blocks deleting an epic while auto-run is running or merge train/verification is active", async () => {
    const { project } = await setupGitProject();
    const now = new Date().toISOString();

    // Active running auto-run
    server!.store.upsertEpicAutoRun({
      projectId: project.id,
      epicId: "E-01",
      status: "running",
      activeTicketId: "E-01-T1",
      completedTicketIds: [],
      updatedAt: now,
    });

    await expect(
      server!.executeCommand({
        type: "ticket.epic.delete",
        projectId: project.id,
        epicId: "E-01",
        cascade: true,
      }),
    ).rejects.toThrow(/正在自动连跑中/);

    // Pause auto-run, verify running verification still blocks
    server!.store.upsertEpicAutoRun({
      projectId: project.id,
      epicId: "E-01",
      status: "paused",
      completedTicketIds: [],
      updatedAt: now,
    });
    server!.store.upsertTicketVerification({
      ticketId: "E-01-T1",
      projectId: project.id,
      command: "npm test",
      status: "running",
      source: "manual",
      startedAt: now,
      outputLog: "",
      summary: "running",
      truncated: false,
    });

    await expect(
      server!.executeCommand({
        type: "ticket.epic.delete",
        projectId: project.id,
        epicId: "E-01",
        cascade: true,
      }),
    ).rejects.toThrow(/正在执行验收命令/);
  });

  it("blocks deleting an epic with dirty or unlanded isolated worktree and allows deletion after landing", async () => {
    const { project, mainWt } = await setupGitProject();

    // Claim E-01-T1 to create an isolated worktree attached to E-01
    const claimed = await server!.executeCommand({
      type: "ticket.claim",
      projectId: project.id,
      ticketId: "E-01-T1",
      baseWorktreeId: mainWt.id,
      startChat: false,
    });
    const wt = claimed.worktree!;

    // 1. Uncommitted local edits must block deletion
    writeFileSync(join(wt.path, "feature.txt"), "draft change\n");
    await expect(
      server!.executeCommand({
        type: "ticket.epic.delete",
        projectId: project.id,
        epicId: "E-01",
        cascade: true,
      }),
    ).rejects.toThrow(/未提交的本地改动/);

    // 2. Committed but unlanded changes must also block deletion
    git(wt.path, "add", "-A");
    git(wt.path, "commit", "-m", "feat(E-01-T1): add feature");
    await expect(
      server!.executeCommand({
        type: "ticket.epic.delete",
        projectId: project.id,
        epicId: "E-01",
        cascade: true,
      }),
    ).rejects.toThrow(/未合入的代码改动/);

    // 3. Once landed into main, deleting the epic succeeds
    const landed = await server!.executeCommand({
      type: "ticket.epic.land",
      projectId: project.id,
      epicId: "E-01",
      mode: "squash",
      cleanupWorktree: false,
    });
    expect(landed.delivery.status).toBe("landed");

    const deleted = await server!.executeCommand({
      type: "ticket.epic.delete",
      projectId: project.id,
      epicId: "E-01",
      cascade: true,
    });
    expect(deleted.deletedEpicId).toBe("E-01");
    expect(deleted.deletedTicketIds).toHaveLength(4);
  });
});

describe("ticket.batch.update", () => {
  it("atomically updates assignee, reviewer, priority, kind and tags in one commit", async () => {
    const { repo, project } = await setupGitProject();
    const before = ticketCommitCount(repo);

    const res = await server!.executeCommand({
      type: "ticket.batch.update",
      projectId: project.id,
      ticketIds: ["E-01-T1", "E-01-T2", "E-01-T2", "E-01-T99"],
      priority: "P0",
      kind: "bug",
      assignee: "Bob",
      reviewer: "Carol",
      addTags: ["urgent", "backend"],
      removeTags: ["legacy"],
    });

    expect(res.updated.map(t => t.id)).toEqual(["E-01-T1", "E-01-T2"]);
    expect(res.skipped).toEqual([{ ticketId: "E-01-T99", reason: "找不到单子 E-01-T99" }]);
    expect(ticketCommitCount(repo) - before).toBe(1);

    const t1 = res.updated.find(t => t.id === "E-01-T1")!;
    const t2 = res.updated.find(t => t.id === "E-01-T2")!;
    expect(t1.priority).toBe("P0");
    expect(t1.kind).toBe("bug");
    expect(t1.assignee).toBe("Bob");
    expect(t1.reviewer).toBe("Carol");
    expect(t1.tags).toEqual(["backend", "urgent"]);

    expect(t2.priority).toBe("P0");
    expect(t2.kind).toBe("bug");
    expect(t2.assignee).toBe("Bob");
    expect(t2.reviewer).toBe("Carol");
    expect(t2.tags).toEqual(["frontend", "urgent", "backend"]);

    // Removing all tags clears tags to undefined
    const cleared = await server!.executeCommand({
      type: "ticket.batch.update",
      projectId: project.id,
      ticketIds: ["E-01-T1"],
      removeTags: ["backend", "urgent"],
    });
    expect(cleared.updated[0].tags).toBeUndefined();
  });

  it("enforces dependency order on status changes without bypassing unfinished prerequisites", async () => {
    const { repo, project } = await setupGitProject();
    const before = ticketCommitCount(repo);

    // T1(open) <- T2(open) <- T3(open): moving T1 and T2 to in_progress must succeed for T1 and skip T2
    const step1 = await server!.executeCommand({
      type: "ticket.batch.update",
      projectId: project.id,
      ticketIds: ["E-01-T2", "E-01-T1"],
      status: "in_progress",
      priority: "P0",
    });
    expect(step1.updated.map(t => t.id)).toEqual(["E-01-T1"]);
    expect(step1.skipped).toEqual([
      { ticketId: "E-01-T2", reason: "请先完成前置单 E-01-T1" },
    ]);
    expect(ticketCommitCount(repo) - before).toBe(1);

    // Skipped T2 must not have partially received priority P0
    const snap1 = server!.store.getSnapshot();
    expect(snap1.teamTickets.find(t => t.id === "E-01-T2")?.priority).toBe("P1");
    expect(snap1.teamTickets.find(t => t.id === "E-01-T2")?.status).toBe("open");

    // Trying to mark only T3 done while T2 is open skips all and performs 0 commits
    const commitsBeforeSkip = ticketCommitCount(repo);
    const allSkipped = await server!.executeCommand({
      type: "ticket.batch.update",
      projectId: project.id,
      ticketIds: ["E-01-T3"],
      status: "done",
    });
    expect(allSkipped.updated).toEqual([]);
    expect(allSkipped.skipped).toEqual([
      { ticketId: "E-01-T3", reason: "请先完成前置单 E-01-T2" },
    ]);
    expect(ticketCommitCount(repo)).toBe(commitsBeforeSkip);

    // Batch-marking an entire chain to done in reverse input order succeeds atomically in 1 commit
    const chain = await server!.executeCommand({
      type: "ticket.batch.update",
      projectId: project.id,
      ticketIds: ["E-01-T3", "E-01-T2", "E-01-T1"],
      status: "done",
    });
    expect(chain.updated.map(t => t.id)).toEqual(["E-01-T3", "E-01-T2", "E-01-T1"]);
    expect(chain.skipped).toEqual([]);
    expect(ticketCommitCount(repo) - commitsBeforeSkip).toBe(1);

    const snap2 = server!.store.getSnapshot();
    expect(snap2.teamTickets.find(t => t.id === "E-01-T1")?.status).toBe("done");
    expect(snap2.teamTickets.find(t => t.id === "E-01-T2")?.status).toBe("done");
    expect(snap2.teamTickets.find(t => t.id === "E-01-T3")?.status).toBe("done");
  });

  it("skips a ticket whose tag count would exceed 20 while still updating valid siblings", async () => {
    const { project } = await setupGitProject();
    await server!.executeCommand({
      type: "ticket.update",
      projectId: project.id,
      ticketId: "E-01-T1",
      tags: Array.from({ length: 19 }, (_, i) => `t-${i}`),
    });

    const res = await server!.executeCommand({
      type: "ticket.batch.update",
      projectId: project.id,
      ticketIds: ["E-01-T1", "E-01-T2"],
      addTags: ["extra-1", "extra-2"],
    });

    expect(res.updated.map(t => t.id)).toEqual(["E-01-T2"]);
    expect(res.skipped).toEqual([
      { ticketId: "E-01-T1", reason: "标签数量不能超过 20 个" },
    ]);
  });

  it("rejects empty ticketIds or empty patch fields", async () => {
    const { project } = await setupGitProject();
    await expect(
      server!.executeCommand({
        type: "ticket.batch.update",
        projectId: project.id,
        ticketIds: ["  "],
        priority: "P0",
      }),
    ).rejects.toThrow("请至少选择一张要更新的单子");

    await expect(
      server!.executeCommand({
        type: "ticket.batch.update",
        projectId: project.id,
        ticketIds: ["E-01-T1"],
      }),
    ).rejects.toThrow("请至少指定一项要批量修改的字段");
  });

  it("persists batch updates in a single Hub revision without 409 conflicts", async () => {
    const { project } = await setupGitProject();
    const hub = await createFlowHubServer({
      dataDir: join(root!, "hub-data"),
      port: 0,
      host: "127.0.0.1",
    });
    try {
      const hubUrl = `http://${hub.host}:${hub.port}`;
      await server!.executeCommand({
        type: "team.hub.pair",
        pairInput: hubUrl,
        serverUrl: hubUrl,
        code: hub.pairCode,
        memberName: "Alice",
      });

      const published = await server!.executeCommand({
        type: "ticket.split.publish",
        projectId: project.id,
        epicTitle: "Hub 批量编辑测试",
        epicSummary: "验证 Hub 单次提交无 409 冲突",
        tickets: [
          {
            tempKey: "T1",
            title: "Hub 子单 1",
            priority: "P1",
            assignee: "Alice",
            useCase: "用例 1",
            dependsOn: [],
            acceptance: ["验收 1"],
          },
          {
            tempKey: "T2",
            title: "Hub 子单 2",
            priority: "P2",
            assignee: "Alice",
            useCase: "用例 2",
            dependsOn: ["T1"],
            acceptance: ["验收 2"],
          },
          {
            tempKey: "T3",
            title: "Hub 子单 3",
            priority: "P2",
            assignee: "Alice",
            useCase: "用例 3",
            dependsOn: [],
            acceptance: ["验收 3"],
          },
        ],
      });

      const ids = published.tickets.map(t => t.id);
      // Issue concurrent batch update + epic update; serial queue prevents Hub 409 conflicts
      const [batchRes, epicRes] = await Promise.all([
        server!.executeCommand({
          type: "ticket.batch.update",
          projectId: project.id,
          ticketIds: [ids[2], ids[1], ids[0]],
          status: "done",
          assignee: "Bob",
          addTags: ["hub-batch"],
        }),
        server!.executeCommand({
          type: "ticket.epic.update",
          projectId: project.id,
          epicId: published.epic.id,
          title: "Hub 母单新标题",
        }),
      ]);

      expect(batchRes.updated).toHaveLength(3);
      expect(batchRes.skipped).toEqual([]);
      expect(batchRes.updated.every(t => t.status === "done" && t.assignee === "Bob")).toBe(true);
      expect(epicRes.epic.title).toBe("Hub 母单新标题");

      const delRes = await server!.executeCommand({
        type: "ticket.batch.delete",
        projectId: project.id,
        ticketIds: [ids[0]],
      });
      expect(delRes.deletedIds).toEqual([ids[0]]);
      expect(delRes.cleanedDependentIds).toEqual([ids[1]]);
    } finally {
      await server!.executeCommand({ type: "team.hub.disconnect" }).catch(() => {});
      await hub.close();
    }
  });
});

describe("ticket.batch.delete", () => {
  it("deletes selected tickets in one commit and cleans downstream dependsOn references", async () => {
    const { repo, project } = await setupGitProject();
    const before = ticketCommitCount(repo);

    // Deleting T1 and T2 must remove T1/T2 from T3 (dependsOn: [T2]) and T4 (dependsOn: [T1, T2])
    const res = await server!.executeCommand({
      type: "ticket.batch.delete",
      projectId: project.id,
      ticketIds: ["E-01-T1", "E-01-T2", "E-01-T99"],
    });

    expect(res.deletedIds).toEqual(["E-01-T1", "E-01-T2"]);
    expect(res.skipped).toEqual([{ ticketId: "E-01-T99", reason: "找不到单子 E-01-T99" }]);
    expect(res.cleanedDependentIds).toEqual(["E-01-T3", "E-01-T4"]);
    expect(ticketCommitCount(repo) - before).toBe(1);

    const snap = server!.store.getSnapshot();
    expect(snap.teamTickets.map(t => t.id)).toEqual(["E-01-T3", "E-01-T4"]);
    expect(snap.teamTickets.find(t => t.id === "E-01-T3")?.dependsOn).toEqual([]);
    expect(snap.teamTickets.find(t => t.id === "E-01-T4")?.dependsOn).toEqual([]);
  });

  it("skips tickets actively running auto-run or verification and avoids empty commits", async () => {
    const { repo, project } = await setupGitProject();
    const now = new Date().toISOString();

    server!.store.upsertEpicAutoRun({
      projectId: project.id,
      epicId: "E-01",
      status: "running",
      activeTicketId: "E-01-T1",
      completedTicketIds: [],
      updatedAt: now,
    });
    server!.store.upsertTicketVerification({
      ticketId: "E-01-T2",
      projectId: project.id,
      command: "npm test",
      status: "running",
      source: "manual",
      startedAt: now,
      outputLog: "",
      summary: "running",
      truncated: false,
    });

    const before = ticketCommitCount(repo);
    const res = await server!.executeCommand({
      type: "ticket.batch.delete",
      projectId: project.id,
      ticketIds: ["E-01-T1", "E-01-T2"],
    });

    expect(res.deletedIds).toEqual([]);
    expect(res.cleanedDependentIds).toEqual([]);
    expect(res.skipped).toEqual([
      { ticketId: "E-01-T1", reason: "该单子正在自动连跑执行中，请先停止连跑后再删除" },
      { ticketId: "E-01-T2", reason: "该单子正在执行验收命令，请先取消验收后再删除" },
    ]);
    expect(ticketCommitCount(repo)).toBe(before);
  });

  it("rejects empty ticketIds", async () => {
    const { project } = await setupGitProject();
    await expect(
      server!.executeCommand({
        type: "ticket.batch.delete",
        projectId: project.id,
        ticketIds: [],
      }),
    ).rejects.toThrow("请至少选择一张要删除的单子");
  });
});
