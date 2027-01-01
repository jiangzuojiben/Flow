import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXPECTED_HUB_SCHEMA_VERSION, type TicketAttachmentInput } from "@flow/shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { createFlowHubServer, HUB_SCHEMA_VERSION } from "../hub/hubServer.js";
import { HubStore } from "../hub/hubStore.js";
import { createFlowServer, type FlowServerHandle } from "../server.js";
import { GitTicketRepository } from "./ticketRepository.js";
import { normalizeProposal, parseProposal, validateTicket, validateTicketData } from "./ticketData.js";

const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a+QAAAAASUVORK5CYII=";
const pngInput = (name = "shot.png"): TicketAttachmentInput => ({
  name,
  mime: "image/png",
  base64: pngBase64,
});
const textInput = (name = "note.txt", text = "复现步骤\n1. 打开抽屉"): TicketAttachmentInput => ({
  name,
  mime: "text/plain",
  text,
});

function initGitRepo(repoPath: string) {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repoPath, encoding: "utf8", windowsHide: true }).trim();
  git("init", "-b", "main", "--template=");
  git("config", "user.name", "Flow Tester");
  git("config", "user.email", "tester@flow.local");
  writeFileSync(join(repoPath, "README.md"), "# test\n");
  git("add", ".");
  git("-c", "commit.gpgSign=false", "commit", "-m", "init");
  return git;
}

function writeFlowTicketsBranch(
  repoPath: string,
  entries: Record<string, unknown>,
) {
  const indexFile = join(repoPath, ".git", "temp-tickets-index");
  const env = {
    ...process.env,
    GIT_INDEX_FILE: indexFile,
    GIT_AUTHOR_NAME: "Flow",
    GIT_AUTHOR_EMAIL: "flow@localhost",
    GIT_COMMITTER_NAME: "Flow",
    GIT_COMMITTER_EMAIL: "flow@localhost",
  };
  const git = (args: string[], input?: string) =>
    execFileSync("git", args, { cwd: repoPath, encoding: "utf8", env, input, windowsHide: true }).trim();
  try {
    for (const [path, value] of Object.entries(entries)) {
      const hash = git(["hash-object", "-w", "--stdin"], JSON.stringify(value, null, 2) + "\n");
      git(["update-index", "--add", "--cacheinfo", "100644", hash, path]);
    }
    const tree = git(["write-tree"]);
    const commit = git(["commit-tree", tree, "-m", "seed flow-tickets"]);
    git(["update-ref", "--no-deref", "refs/heads/flow-tickets", commit]);
  } finally {
    rmSync(indexFile, { force: true });
  }
}

describe("ticket domain validation, AI split protocol, comments and attachments", () => {
  let root: string;
  let dataDir: string;
  let server: FlowServerHandle;
  let folderIdx = 0;

  async function importFolderProject() {
    const dir = join(root, `folder-${++folderIdx}`);
    mkdirSync(dir, { recursive: true });
    const imported = await server.executeCommand({ type: "project.import", repoPath: dir });
    return { projectId: imported.project.id, worktreeId: imported.mainWorktree.id };
  }

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "flow-e14-t1-"));
    dataDir = join(root, "data");
    server = await createFlowServer({ dataDir, port: 0 });
  });

  afterAll(async () => {
    await server?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  it("loads legacy Git tickets and legacy SQLite temp tickets without new fields, and handles Git comments/attachments", async () => {
    const repo = join(root, "git-repo");
    mkdirSync(repo, { recursive: true });
    initGitRepo(repo);
    const now = "2026-01-01T00:00:00.000Z";
    writeFlowTicketsBranch(repo, {
      "epics/E-01.json": {
        id: "E-01",
        projectId: "old-local-id",
        title: "旧母单",
        summary: "兼容旧数据",
        createdBy: "legacy-user",
        createdAt: now,
        updatedAt: now,
      },
      "tickets/E-01-T1.json": {
        id: "E-01-T1",
        epicId: "E-01",
        projectId: "old-local-id",
        title: "旧正式单",
        priority: "P1",
        status: "open",
        assignee: "legacy-user",
        useCase: "不含任何 E-14 新字段的存量单子",
        dependsOn: [],
        acceptance: [{ id: "a1", text: "正常加载", checked: false }],
        createdAt: now,
        updatedAt: now,
      },
    });

    const imported = await server.executeCommand({ type: "project.import", repoPath: repo });
    const projectId = imported.project.id;

    const legacyFormal = server.store.getSnapshot().teamTickets.find(
      t => t.projectId === projectId && t.id === "E-01-T1",
    );
    expect(legacyFormal).toBeDefined();
    expect(legacyFormal?.kind).toBe("feature");
    expect(legacyFormal?.reporter).toBeUndefined();
    expect(legacyFormal?.reviewer).toBeUndefined();
    expect(legacyFormal?.tags).toBeUndefined();
    expect(legacyFormal?.description).toBeUndefined();
    expect(legacyFormal?.comments).toBeUndefined();

    // Post-creation comment + attachment add/read/delete + sync in Git mode
    const commented = await server.executeCommand({
      type: "ticket.comment.add",
      projectId,
      ticketId: "E-01-T1",
      body: "Git 模式评论",
    });
    expect(commented.ticket.comments).toHaveLength(1);

    const added = await server.executeCommand({
      type: "ticket.attachment.add",
      projectId,
      ticketId: "E-01-T1",
      attachments: [pngInput("git.png"), textInput("git.txt", "git log")],
    });
    expect(added.added).toHaveLength(2);
    const imgMeta = added.added.find(a => a.kind === "image")!;
    const txtMeta = added.added.find(a => a.kind === "text")!;
    expect((await server.executeCommand({
      type: "ticket.attachment.read",
      projectId,
      ticketId: "E-01-T1",
      attachmentId: imgMeta.id,
    })).attachment.base64).toBe(pngBase64);

    const deleted = await server.executeCommand({
      type: "ticket.attachment.delete",
      projectId,
      ticketId: "E-01-T1",
      attachmentId: imgMeta.id,
    });
    expect(deleted.deletedId).toBe(imgMeta.id);
    expect(deleted.ticket.attachments?.map(a => a.id)).toEqual([txtMeta.id]);
    await expect(server.executeCommand({
      type: "ticket.attachment.read",
      projectId,
      ticketId: "E-01-T1",
      attachmentId: imgMeta.id,
    })).rejects.toThrow(/附件/);

    const gitRepo = new GitTicketRepository(dataDir);
    const project = server.store.getProject(projectId)!;
    const reloaded = (await gitRepo.load(project)).tickets.find(t => t.id === "E-01-T1")!;
    expect(reloaded.comments).toHaveLength(1);
    expect(reloaded.attachments?.map(a => a.id)).toEqual([txtMeta.id]);

    // Invalid kind persisted in Git flow-tickets branch must be rejected on load.
    writeFlowTicketsBranch(repo, {
      "epics/E-09.json": {
        id: "E-09",
        projectId,
        title: "损坏母单",
        summary: "测试拦截",
        createdBy: "bot",
        createdAt: now,
        updatedAt: now,
      },
      "tickets/E-09-T1.json": {
        id: "E-09-T1",
        epicId: "E-09",
        projectId,
        title: "非法类别单",
        kind: "not-a-kind",
        priority: "P1",
        status: "open",
        useCase: "测试非法类别拦截",
        dependsOn: [],
        acceptance: [{ id: "a1", text: "ok", checked: false }],
        createdAt: now,
        updatedAt: now,
      },
    });
    gitRepo.invalidate(projectId);
    await expect(gitRepo.load(project)).rejects.toThrow(/无效的单子类别/);
    await server.executeCommand({ type: "project.remove", projectId });
  });

  it("strictly validates new fields and rejects invalid kinds, long descriptions, bad tags/comments", async () => {
    const { projectId } = await importFolderProject();
    const now = new Date().toISOString();
    const baseTicket = {
      id: "E-01-T1",
      epicId: "E-01",
      projectId,
      title: "校验测试",
      priority: "P1" as const,
      status: "open" as const,
      useCase: "测试字段校验",
      dependsOn: [],
      acceptance: [{ id: "a1", text: "校验通过", checked: false }],
      createdAt: now,
      updatedAt: now,
    };

    expect(() => validateTicket({ ...baseTicket, kind: "invalid" as never })).toThrow(/无效的单子类别/);
    expect(() => validateTicket({ ...baseTicket, kind: "" as never })).toThrow(/无效的单子类别/);
    expect(() => validateTicket({ ...baseTicket, reporter: 123 as never })).toThrow(/无效的提单人/);
    expect(() => validateTicket({ ...baseTicket, reviewer: "a".repeat(81) })).toThrow(/验收人/);
    expect(() => validateTicket({ ...baseTicket, tags: "ui" as never })).toThrow(/标签格式无效/);
    expect(() => validateTicket({ ...baseTicket, tags: ["a".repeat(33)] })).toThrow(/标签长度/);
    expect(() => validateTicket({ ...baseTicket, tags: Array.from({ length: 21 }, (_, i) => `t${i}`) })).toThrow(/20/);
    expect(() => validateTicket({ ...baseTicket, description: "字".repeat(8001) })).toThrow(/8000/);
    expect(() => validateTicket({ ...baseTicket, description: "bad\0text" })).toThrow(/非法字符/);
    expect(() => validateTicket({
      ...baseTicket,
      comments: [{ id: "c1", author: "Alice", body: "ok", kind: "bad" as never, createdAt: now }],
    })).toThrow(/无效的评论类型/);
    expect(() => validateTicket({
      ...baseTicket,
      comments: [{ id: "c1", author: "Alice", body: "   ", createdAt: now }],
    })).toThrow(/评论内容/);
    expect(() => validateTicket({
      ...baseTicket,
      comments: [{ id: "c1", author: "Alice", body: "ok", createdAt: "not-a-date" }],
    })).toThrow(/评论时间/);

    expect(() => normalizeProposal({
      epicTitle: "母单",
      epicSummary: "目标",
      tickets: [{
        tempKey: "T1",
        title: "子单",
        kind: "epic" as never,
        priority: "P1",
        useCase: "用例",
        dependsOn: [],
        acceptance: ["A", "B"],
      }],
    })).toThrow(/无效的单子类别/);

    await expect(server.executeCommand({
      type: "ticket.create",
      projectId,
      title: "非法类别",
      kind: "unknown" as never,
      priority: "P1",
      useCase: "测试拦截",
      acceptance: ["被拦截"],
    })).rejects.toThrow(/无效的单子类别/);

    await expect(server.executeCommand({
      type: "ticket.temp.create",
      projectId,
      title: "非法临时单",
      summary: "测试拦截",
      kind: "invalid" as never,
    })).rejects.toThrow(/无效的单子类别/);
  });

  it("fills default reporter/reviewer on create/publish/spawnFormal, supports legacy & explicit temp kind inheritance and updates", async () => {
    const { projectId } = await importFolderProject();
    const creator = server.tickets.currentMemberName;
    const now = "2026-01-01T00:00:00.000Z";

    // Legacy temp ticket without `kind` defaults to "bug" and inherits "bug" on spawnFormal
    server.store.db.prepare("INSERT INTO local_temp_tickets VALUES (?, ?, ?)").run(
      projectId,
      "TMP-99",
      JSON.stringify({
        id: "TMP-99",
        projectId,
        title: "旧临时单",
        summary: "未设置类别",
        status: "pending_handoff",
        priority: "P2",
        createdAt: now,
        updatedAt: now,
      }),
    );
    expect(server.store.getSnapshot().localTempTickets.find(t => t.id === "TMP-99")?.kind).toBe("bug");
    const spawnedLegacy = await server.executeCommand({
      type: "ticket.temp.spawnFormal",
      projectId,
      tempTicketId: "TMP-99",
      title: "旧临时单转正式单",
      priority: "P1",
      useCase: "继承默认 bug 类别",
      assignee: "dev-a",
      acceptance: ["验证继承类别"],
    });
    expect(spawnedLegacy.formalTicket.kind).toBe("bug");
    expect(spawnedLegacy.formalTicket.reporter).toBe(creator);
    expect(spawnedLegacy.formalTicket.reviewer).toBe(creator);

    // 1. ticket.create defaults
    const createdDefault = await server.executeCommand({
      type: "ticket.create",
      projectId,
      title: "默认填充测试",
      priority: "P1",
      useCase: "不传类别/提单人/验收人时自动补齐",
      acceptance: ["默认填充生效"],
    });
    expect(createdDefault.ticket.kind).toBe("feature");
    expect(createdDefault.ticket.reporter).toBe(creator);
    expect(createdDefault.ticket.reviewer).toBe(creator);

    // 2. ticket.create explicit fields including 8000-char Markdown description & tags deduplication
    const longDesc = "# 需求背景\n\n" + "正".repeat(7980);
    expect(Array.from(longDesc).length).toBeLessThanOrEqual(8000);
    const createdExplicit = await server.executeCommand({
      type: "ticket.create",
      projectId,
      epicId: createdDefault.epic.id,
      title: "显式字段测试",
      kind: "task",
      priority: "P0",
      useCase: "测试长正文、标签与自定义角色",
      description: longDesc,
      tags: ["server", "  server  ", "api"],
      assignee: "Bob",
      reporter: "Alice",
      reviewer: "Carol",
      acceptance: ["所有字段正确落盘"],
    });
    expect(createdExplicit.ticket.kind).toBe("task");
    expect(createdExplicit.ticket.reporter).toBe("Alice");
    expect(createdExplicit.ticket.reviewer).toBe("Carol");
    expect(createdExplicit.ticket.tags).toEqual(["server", "api"]);
    expect(createdExplicit.ticket.description).toBe(longDesc);

    // 3. ticket.update modifies new fields and blocks invalid/blank updates
    const updated = await server.executeCommand({
      type: "ticket.update",
      projectId,
      ticketId: createdDefault.ticket.id,
      kind: "polish",
      reporter: "Dave",
      reviewer: "Eve",
      tags: ["ui", "ux"],
      description: "## 更新后的说明",
    });
    expect(updated.ticket.kind).toBe("polish");
    expect(updated.ticket.reporter).toBe("Dave");
    expect(updated.ticket.reviewer).toBe("Eve");
    expect(updated.ticket.tags).toEqual(["ui", "ux"]);
    expect(updated.ticket.description).toBe("## 更新后的说明");

    await expect(server.executeCommand({
      type: "ticket.update",
      projectId,
      ticketId: createdDefault.ticket.id,
      reviewer: "   ",
    })).rejects.toThrow(/请填写验收人/);
    await expect(server.executeCommand({
      type: "ticket.update",
      projectId,
      ticketId: createdDefault.ticket.id,
      reporter: "",
    })).rejects.toThrow(/请填写提单人/);
    await expect(server.executeCommand({
      type: "ticket.update",
      projectId,
      ticketId: createdDefault.ticket.id,
      kind: "nope" as never,
    })).rejects.toThrow(/无效的单子类别/);

    const cleared = await server.executeCommand({
      type: "ticket.update",
      projectId,
      ticketId: createdDefault.ticket.id,
      description: "",
      tags: [],
    });
    expect(cleared.ticket.description).toBeUndefined();
    expect(cleared.ticket.tags).toBeUndefined();

    // 4. ticket.split.publish defaults & explicit passthrough
    const published = await server.executeCommand({
      type: "ticket.split.publish",
      projectId,
      epicTitle: "拆单发布",
      epicSummary: "测试拆单默认值与透传",
      tickets: [
        {
          tempKey: "T1",
          title: "默认子单",
          priority: "P0",
          useCase: "默认类别与开单人",
          dependsOn: [],
          acceptance: ["A", "B"],
        },
        {
          tempKey: "T2",
          title: "缺陷子单",
          kind: "bug",
          priority: "P1",
          reporter: "QA-1",
          reviewer: "Lead-1",
          tags: ["regression"],
          description: "详细复现说明",
          useCase: "显式类别与验收人",
          dependsOn: ["T1"],
          acceptance: ["C", "D"],
        },
      ],
    });
    expect(published.tickets[0]).toMatchObject({ kind: "feature", reporter: creator, reviewer: creator });
    expect(published.tickets[1]).toMatchObject({
      kind: "bug",
      reporter: "QA-1",
      reviewer: "Lead-1",
      tags: ["regression"],
      description: "详细复现说明",
    });

    // 5. ticket.temp.create / update / spawnFormal inheritance
    const tempDefault = await server.executeCommand({
      type: "ticket.temp.create",
      projectId,
      title: "默认临时单",
      summary: "默认类别应为 bug",
    });
    expect(tempDefault.tempTicket.kind).toBe("bug");

    const tempPolish = await server.executeCommand({
      type: "ticket.temp.create",
      projectId,
      title: "体验优化临时单",
      summary: "列表间距优化",
      kind: "polish",
    });
    expect(tempPolish.tempTicket.kind).toBe("polish");

    const tempUpdated = await server.executeCommand({
      type: "ticket.temp.update",
      projectId,
      tempTicketId: tempPolish.tempTicket.id,
      kind: "task",
    });
    expect(tempUpdated.tempTicket.kind).toBe("task");

    const formalFromTemp = await server.executeCommand({
      type: "ticket.temp.spawnFormal",
      projectId,
      tempTicketId: tempPolish.tempTicket.id,
      title: "继承 task 类别",
      priority: "P2",
      useCase: "验证临时单类别继承",
      assignee: "Bob",
      acceptance: ["继承 task"],
    });
    expect(formalFromTemp.formalTicket.kind).toBe("task");
    expect(formalFromTemp.formalTicket.reporter).toBe(creator);
    expect(formalFromTemp.formalTicket.reviewer).toBe(creator);
  });

  it("supports kind in AI split proposals without injecting chat soft-constraint templates", async () => {
    const { projectId, worktreeId } = await importFolderProject();
    await server.executeCommand({ type: "project.update", projectId, memoryRules: ["测试项目记忆规则"] });

    const parsed = parseProposal(`\`\`\`json
{"epicTitle":"飞书对齐","epicSummary":"补齐类别与评论","tickets":[
  {"tempKey":"T1","title":"修复崩溃","kind":"BUG","priority":"P0","useCase":"避免空指针","dependsOn":[],"acceptance":["不崩溃","有单测"]},
  {"tempKey":"T2","title":"默认需求","priority":"P1","useCase":"默认 feature","dependsOn":["T1"],"acceptance":["可用","通过"]}
]}
\`\`\``);
    expect(parsed.tickets[0].kind).toBe("bug");
    expect(parsed.tickets[1].kind).toBe("feature");

    const proposed = await server.executeCommand({
      type: "ticket.split.propose",
      projectId,
      worktreeId,
      prompt: "拆分评论流和附件管理",
      providerId: "mock",
    });
    expect(proposed.proposal.tickets.length).toBeGreaterThanOrEqual(2);
    expect(proposed.proposal.tickets[0].kind).toBe("feature");
    expect(proposed.proposal.tickets[1].kind).toBe("polish");

    const capturedPrompts: string[] = [];
    const mockAdapter = (server.sessions as unknown as {
      adapters: { get: (id: string) => { runTurn: (...args: unknown[]) => Promise<unknown> } };
    }).adapters.get("mock");
    const spy = vi.spyOn(mockAdapter, "runTurn").mockImplementation(async (req: unknown) => {
      const r = req as { systemPrompt?: string; prompt: string };
      if (r.systemPrompt) capturedPrompts.push(r.systemPrompt);
      return {
        outputText: JSON.stringify({
          epicTitle: "测试拆单",
          epicSummary: "验证 kind 输出",
          tickets: [
            { tempKey: "T1", title: "修复问题", kind: "bug", priority: "P0", useCase: "复现并修复", dependsOn: [], acceptance: ["修复", "回归"] },
            { tempKey: "T2", title: "补齐文档", kind: "task", priority: "P2", useCase: "补充说明", dependsOn: ["T1"], acceptance: ["准确", "完整"] },
          ],
        }),
        exitCode: 0,
        durationMs: 1,
      };
    });

    try {
      const fromAdapter = await server.executeCommand({
        type: "ticket.split.propose",
        projectId,
        worktreeId,
        prompt: "修复问题并补文档",
        providerId: "mock",
      });
      expect(fromAdapter.proposal.tickets.map(t => t.kind)).toEqual(["bug", "task"]);
      expect(capturedPrompts[0]).toContain('"kind":"feature"');
      expect(capturedPrompts[0]).toContain("feature/bug/polish/task");

      const { session } = await server.executeCommand({
        type: "session.create",
        worktreeId,
        providerId: "mock",
        title: "拆单会话",
      });
      await server.executeCommand({
        type: "session.send",
        sessionId: session.id,
        prompt: "帮我拆单",
      });
      await vi.waitFor(() => {
        expect(capturedPrompts.length).toBeGreaterThanOrEqual(2);
      });
      expect(capturedPrompts[1]).toContain("测试项目记忆规则");
      expect(capturedPrompts[1]).not.toContain("```flow-tickets");
    } finally {
      spy.mockRestore();
    }
  });

  it("appends comments and adds/deletes attachments after creation with reused size and format validation", async () => {
    const { projectId } = await importFolderProject();
    const { ticket } = await server.executeCommand({
      type: "ticket.create",
      projectId,
      title: "评论与后补附件测试",
      priority: "P1",
      useCase: "测试评论追加与建单后补传和删除附件",
      acceptance: ["评论和附件正常持久化"],
    });

    const firstComment = await server.executeCommand({
      type: "ticket.comment.add",
      projectId,
      ticketId: ticket.id,
      body: "已复现，准备修复",
    });
    expect(firstComment.comment.author).toBe(server.tickets.currentMemberName);
    expect(firstComment.comment.kind).toBe("comment");
    expect(firstComment.ticket.comments).toHaveLength(1);

    const rejectComment = await server.executeCommand({
      type: "ticket.comment.add",
      projectId,
      ticketId: ticket.id,
      author: "ReviewerA",
      kind: "reject",
      body: "缺少边界条件单测，打回重改",
    });
    expect(rejectComment.comment.kind).toBe("reject");
    expect(rejectComment.comment.author).toBe("ReviewerA");
    expect(rejectComment.ticket.comments).toHaveLength(2);

    await expect(server.executeCommand({
      type: "ticket.comment.add",
      projectId,
      ticketId: ticket.id,
      body: "   ",
    })).rejects.toThrow(/评论内容/);
    await expect(server.executeCommand({
      type: "ticket.comment.add",
      projectId,
      ticketId: ticket.id,
      body: "a".repeat(4001),
    })).rejects.toThrow(/4000/);

    const added1 = await server.executeCommand({
      type: "ticket.attachment.add",
      projectId,
      ticketId: ticket.id,
      attachments: [pngInput("before.png"), textInput("log.txt", "line1\nline2")],
    });
    expect(added1.added).toHaveLength(2);
    const imgMeta = added1.added.find(a => a.kind === "image")!;
    const txtMeta = added1.added.find(a => a.kind === "text")!;

    expect((await server.executeCommand({
      type: "ticket.attachment.read",
      projectId,
      ticketId: ticket.id,
      attachmentId: imgMeta.id,
    })).attachment.base64).toBe(pngBase64);
    expect((await server.executeCommand({
      type: "ticket.attachment.read",
      projectId,
      ticketId: ticket.id,
      attachmentId: txtMeta.id,
    })).attachment.text).toBe("line1\nline2");

    await expect(server.executeCommand({
      type: "ticket.attachment.add",
      projectId,
      ticketId: ticket.id,
      attachments: [],
    })).rejects.toThrow(/至少添加一个附件/);

    await expect(server.executeCommand({
      type: "ticket.attachment.add",
      projectId,
      ticketId: ticket.id,
      attachments: [{ name: "bad.svg", mime: "image/svg+xml", base64: pngBase64 }],
    })).rejects.toThrow(/PNG/);

    await expect(server.executeCommand({
      type: "ticket.attachment.add",
      projectId,
      ticketId: ticket.id,
      attachments: [pngInput("2.png"), pngInput("3.png"), pngInput("4.png"), pngInput("5.png")],
    })).rejects.toThrow(/最多 4 张图片/);

    await expect(server.executeCommand({
      type: "ticket.attachment.add",
      projectId,
      ticketId: ticket.id,
      attachments: [textInput("big.txt", "x".repeat(256 * 1024))],
    })).rejects.toThrow(/256 KB/);

    const deleted1 = await server.executeCommand({
      type: "ticket.attachment.delete",
      projectId,
      ticketId: ticket.id,
      attachmentId: imgMeta.id,
    });
    expect(deleted1.deletedId).toBe(imgMeta.id);
    expect(deleted1.ticket.attachments).toHaveLength(1);
    await expect(server.executeCommand({
      type: "ticket.attachment.read",
      projectId,
      ticketId: ticket.id,
      attachmentId: imgMeta.id,
    })).rejects.toThrow(/附件/);
    expect((await server.executeCommand({
      type: "ticket.attachment.read",
      projectId,
      ticketId: ticket.id,
      attachmentId: txtMeta.id,
    })).attachment.text).toBe("line1\nline2");

    await expect(server.executeCommand({
      type: "ticket.attachment.delete",
      projectId,
      ticketId: ticket.id,
      attachmentId: "missing-id",
    })).rejects.toThrow(/找不到该附件/);

    const deletedLast = await server.executeCommand({
      type: "ticket.attachment.delete",
      projectId,
      ticketId: ticket.id,
      attachmentId: txtMeta.id,
    });
    expect(deletedLast.ticket.attachments).toBeUndefined();

    await server.executeCommand({ type: "ticket.sync", projectId });
    const reloaded = server.store.getSnapshot().teamTickets.find(
      t => t.projectId === projectId && t.id === ticket.id,
    )!;
    expect(reloaded.comments).toHaveLength(2);
    expect(reloaded.attachments).toBeUndefined();
  });

  it("syncs new fields, comments, legacy records, and post-creation attachment add/delete through Hub mode", async () => {
    const { projectId } = await importFolderProject();
    const hubDir = join(root, "hub");
    const hub = await createFlowHubServer({
      dataDir: hubDir,
      port: 0,
      host: "127.0.0.1",
      hubName: "Test Hub",
      pairCode: "PAIR-E14",
    });
    const hubUrl = `http://127.0.0.1:${hub.port}`;

    try {
      await server.executeCommand({
        type: "team.hub.pair",
        pairInput: hubUrl,
        serverUrl: hubUrl,
        code: "PAIR-E14",
        memberName: "Alice",
      });

      const created = await server.executeCommand({
        type: "ticket.create",
        projectId,
        title: "Hub 模式测试单",
        kind: "bug",
        priority: "P0",
        useCase: "验证 Hub 模式下新字段、评论与后补删附件",
        description: "### 复现\nHub 同步正文",
        tags: ["hub", "sync"],
        acceptance: ["Hub 全链路通过"],
      });
      expect(created.ticket.kind).toBe("bug");
      expect(created.ticket.reporter).toBe("Alice");
      expect(created.ticket.reviewer).toBe("Alice");

      const commented = await server.executeCommand({
        type: "ticket.comment.add",
        projectId,
        ticketId: created.ticket.id,
        kind: "reject",
        body: "Hub 打回原因",
      });
      expect(commented.ticket.comments).toHaveLength(1);
      expect(commented.comment.author).toBe("Alice");

      const added = await server.executeCommand({
        type: "ticket.attachment.add",
        projectId,
        ticketId: created.ticket.id,
        attachments: [pngInput("hub.png"), textInput("hub.txt", "hub log")],
      });
      expect(added.added).toHaveLength(2);
      const hubImg = added.added.find(a => a.kind === "image")!;
      const hubTxt = added.added.find(a => a.kind === "text")!;

      expect((await server.executeCommand({
        type: "ticket.attachment.read",
        projectId,
        ticketId: created.ticket.id,
        attachmentId: hubImg.id,
      })).attachment.base64).toBe(pngBase64);

      await expect(server.executeCommand({
        type: "ticket.attachment.add",
        projectId,
        ticketId: created.ticket.id,
        attachments: [pngInput("a.png"), pngInput("b.png"), pngInput("c.png"), pngInput("d.png")],
      })).rejects.toThrow(/最多 4 张图片/);

      const deleted = await server.executeCommand({
        type: "ticket.attachment.delete",
        projectId,
        ticketId: created.ticket.id,
        attachmentId: hubImg.id,
      });
      expect(deleted.deletedId).toBe(hubImg.id);
      expect(deleted.ticket.attachments).toHaveLength(1);

      await expect(server.executeCommand({
        type: "ticket.attachment.read",
        projectId,
        ticketId: created.ticket.id,
        attachmentId: hubImg.id,
      })).rejects.toThrow(/找不到附件/);

      // Direct HTTP DELETE endpoint on Hub also works and updates revision
      const pairRes = await fetch(`${hubUrl}/api/hub/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: "PAIR-E14", memberName: "Bob" }),
      });
      const pairData = await pairRes.json() as { token: string };
      const projectKeyPath = encodeURIComponent(`local/${projectId}`);
      const delHttpRes = await fetch(
        `${hubUrl}/api/hub/projects/${projectKeyPath}/attachments/${encodeURIComponent(created.ticket.id)}/${encodeURIComponent(hubTxt.id)}`,
        { method: "DELETE", headers: { Authorization: `Bearer ${pairData.token}` } },
      );
      expect(delHttpRes.status).toBe(200);

      await server.executeCommand({ type: "ticket.sync", projectId });
      const syncedTicket = server.store.getSnapshot().teamTickets.find(
        t => t.projectId === projectId && t.id === created.ticket.id,
      )!;
      expect(syncedTicket).toMatchObject({
        kind: "bug",
        reporter: "Alice",
        reviewer: "Alice",
        tags: ["hub", "sync"],
        description: "### 复现\nHub 同步正文",
      });
      expect(syncedTicket.comments).toHaveLength(1);
      expect(syncedTicket.attachments).toBeUndefined();

      // Direct HubStore validation: legacy load, invalid kind rejection, accidental drop rejection, deleteAttachment
      const directHubDir = join(root, "hub-direct");
      const hubStore = new HubStore(directHubDir, "Direct", "CODE");
      try {
        const now = "2026-01-01T00:00:00.000Z";
        const epic = {
          id: "E-01",
          projectId: "proj-key",
          title: "母单",
          summary: "目标",
          createdBy: "Alice",
          createdAt: now,
          updatedAt: now,
        };
        const legacyRow = {
          id: "E-01-T1",
          epicId: "E-01",
          projectId: "proj-key",
          title: "Hub 旧单",
          priority: "P1",
          status: "open",
          assignee: "Alice",
          useCase: "缺少新字段",
          dependsOn: [],
          acceptance: [{ id: "a1", text: "ok", checked: false }],
          createdAt: now,
          updatedAt: now,
        };
        hubStore.db.prepare("INSERT INTO hub_epics VALUES (?, ?, ?)").run("proj-key", "E-01", JSON.stringify(epic));
        hubStore.db.prepare("INSERT INTO hub_tickets VALUES (?, ?, ?)").run("proj-key", "E-01-T1", JSON.stringify(legacyRow));
        const loadedLegacy = hubStore.load("proj-key");
        expect(loadedLegacy.tickets[0].kind).toBe("feature");
        expect(validateTicketData(loadedLegacy, projectId).tickets[0].kind).toBe("feature");

        expect(() => hubStore.save("proj-key", {
          revision: loadedLegacy.revision,
          epics: loadedLegacy.epics,
          tickets: [{ ...loadedLegacy.tickets[0], kind: "bad-kind" as never }],
        })).toThrow(/无效的单子类别/);

        const attId = "att-1";
        const saveWithAtt = hubStore.save("proj-key", {
          revision: loadedLegacy.revision,
          epics: loadedLegacy.epics,
          tickets: [{
            ...loadedLegacy.tickets[0],
            attachments: [{ id: attId, name: "a.txt", kind: "text", mime: "text/plain", sizeBytes: 5 }],
          }],
          attachments: [{
            ticketId: "E-01-T1",
            id: attId,
            name: "a.txt",
            kind: "text",
            mime: "text/plain",
            sizeBytes: 5,
            text: "hello",
          }],
        });
        expect(() => hubStore.save("proj-key", {
          revision: saveWithAtt.revision,
          epics: loadedLegacy.epics,
          tickets: [{ ...loadedLegacy.tickets[0], attachments: undefined }],
        })).toThrow(/附件内容与单子不一致/);

        const delRes = hubStore.deleteAttachment("proj-key", "E-01-T1", attId, saveWithAtt.revision);
        expect(delRes.deletedId).toBe(attId);
        expect(delRes.ticket.attachments).toBeUndefined();
      } finally {
        hubStore.db.close();
      }
    } finally {
      await server.executeCommand({ type: "team.hub.disconnect" }).catch(() => {});
      await hub.close();
    }
  });

  it("synchronizes normal comments and reject reasons in real time across two Team Hub clients", async () => {
    const repo = join(root, "hub-live-repo");
    mkdirSync(repo, { recursive: true });
    initGitRepo(repo);

    const hubDir = join(root, "hub-live");
    const hub = await createFlowHubServer({
      dataDir: hubDir,
      port: 0,
      host: "127.0.0.1",
      hubName: "Live Comment Hub",
      pairCode: "LIVE-E14",
    });
    const hubUrl = `http://127.0.0.1:${hub.port}`;

    const peerDataDir = join(root, "peer-data");
    const peerServer = await createFlowServer({ dataDir: peerDataDir, port: 0 });
    let projAId = "";
    let projBId = "";

    try {
      projAId = (await server.executeCommand({ type: "project.import", repoPath: repo })).project.id;
      projBId = (await peerServer.executeCommand({ type: "project.import", repoPath: repo })).project.id;

      await server.executeCommand({
        type: "team.hub.pair",
        pairInput: hubUrl,
        serverUrl: hubUrl,
        code: "LIVE-E14",
        memberName: "Alice",
      });
      await peerServer.executeCommand({
        type: "team.hub.pair",
        pairInput: hubUrl,
        serverUrl: hubUrl,
        code: "LIVE-E14",
        memberName: "Bob",
      });

      // Alice creates a ticket and submits it to in_review
      const { ticket } = await server.executeCommand({
        type: "ticket.create",
        projectId: projAId,
        title: "实时评论与打回同步验证",
        kind: "feature",
        priority: "P1",
        assignee: "Bob",
        useCase: "验证 Hub 实时同步普通评论与打回记录",
        acceptance: ["双方实时看到最新评论与状态"],
      });
      await server.executeCommand({
        type: "ticket.update",
        projectId: projAId,
        ticketId: ticket.id,
        status: "in_review",
      });

      // Bob receives the ticket via real-time Hub WebSocket notification
      await vi.waitFor(() => {
        const peerTicket = peerServer.store.getSnapshot().teamTickets.find(
          t => t.projectId === projBId && t.id === ticket.id,
        );
        expect(peerTicket?.status).toBe("in_review");
      }, { timeout: 10_000 });

      // Bob posts a normal comment mentioning @Alice
      await peerServer.executeCommand({
        type: "ticket.comment.add",
        projectId: projBId,
        ticketId: ticket.id,
        kind: "comment",
        body: "@Alice 已自测完成，请验收",
      });

      // Alice receives Bob's comment in real time without manual sync
      await vi.waitFor(() => {
        const synced = server.store.getSnapshot().teamTickets.find(
          t => t.projectId === projAId && t.id === ticket.id,
        );
        expect(synced?.comments).toHaveLength(1);
        expect(synced?.comments?.[0]).toMatchObject({
          author: "Bob",
          kind: "comment",
          body: "@Alice 已自测完成，请验收",
        });
      }, { timeout: 10_000 });

      // Alice rejects the ticket (switch back to in_progress + append reject comment)
      await server.executeCommand({
        type: "ticket.update",
        projectId: projAId,
        ticketId: ticket.id,
        status: "in_progress",
        expectedStatus: "in_review",
      });
      await server.executeCommand({
        type: "ticket.comment.add",
        projectId: projAId,
        ticketId: ticket.id,
        kind: "reject",
        body: "缺少异常重试单测，打回修改",
      });

      // Bob receives both the status rollback and the highlighted reject comment in real time
      await vi.waitFor(() => {
        const peerTicket = peerServer.store.getSnapshot().teamTickets.find(
          t => t.projectId === projBId && t.id === ticket.id,
        );
        expect(peerTicket?.status).toBe("in_progress");
        expect(peerTicket?.comments).toHaveLength(2);
        expect(peerTicket?.comments?.[1]).toMatchObject({
          author: "Alice",
          kind: "reject",
          body: "缺少异常重试单测，打回修改",
        });
      }, { timeout: 10_000 });
    } finally {
      await peerServer.executeCommand({ type: "team.hub.disconnect" }).catch(() => {});
      await server.executeCommand({ type: "team.hub.disconnect" }).catch(() => {});
      if (projAId) await server.executeCommand({ type: "project.remove", projectId: projAId }).catch(() => {});
      await peerServer.close();
      await hub.close();
    }
  });

  it("detects legacy unversioned Hub, outdated schema Hub, matching Hub, and clears warning after Hub upgrade", async () => {
    const startMockLegacyHub = async (opts: {
      healthPayload?: Record<string, unknown>;
      rosterPayload?: Record<string, unknown>;
      wsExtra?: Record<string, unknown>;
    } = {}) => {
      const member = {
        id: "legacy-alice",
        name: "Alice",
        handle: "alice-legacy",
        avatarIndex: 0,
        online: true,
        lastSeenAt: new Date().toISOString(),
      };
      const sockets = new Set<import("ws").WebSocket>();
      const httpServer = createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const send = (status: number, data: unknown) => {
          res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(data));
        };
        if (req.method === "GET" && url.pathname === "/api/hub/health") {
          return send(200, { ok: true, hubName: "Legacy Hub", ...opts.healthPayload });
        }
        if (req.method === "POST" && url.pathname === "/api/hub/pair") {
          return send(200, {
            ok: true,
            token: "legacy-token",
            hubName: "Legacy Hub",
            self: member,
            members: [member],
          });
        }
        if (req.method === "GET" && url.pathname === "/api/hub/roster") {
          return send(200, {
            hubName: "Legacy Hub",
            self: member,
            members: [member],
            ...opts.rosterPayload,
          });
        }
        if (req.method === "GET" && /^\/api\/hub\/projects\/.+\/tickets$/.test(url.pathname)) {
          return send(200, { epics: [], tickets: [], revision: "0" });
        }
        send(404, { ok: false, error: "not found" });
      });
      const wss = new WebSocketServer({ noServer: true });
      httpServer.on("upgrade", (req, socket, head) => {
        wss.handleUpgrade(req, socket, head, ws => {
          sockets.add(ws);
          ws.on("close", () => sockets.delete(ws));
          ws.send(JSON.stringify({ kind: "hub.roster", members: [member], ...opts.wsExtra }));
        });
      });
      await new Promise<void>(resolve => httpServer.listen(0, "127.0.0.1", resolve));
      const address = httpServer.address();
      const port = address && typeof address !== "string" ? address.port : 0;
      return {
        url: `http://127.0.0.1:${port}`,
        close: async () => {
          for (const ws of sockets) ws.terminate();
          await new Promise<void>(resolve => wss.close(() => resolve()));
          await new Promise<void>(resolve => httpServer.close(() => resolve()));
        },
      };
    };

    const clientDataDir = join(root, "hub-version-client");
    const clientServer = await createFlowServer({ dataDir: clientDataDir, port: 0 });
    const legacyHub = await startMockLegacyHub();
    const healthProbeHub = await startMockLegacyHub({
      healthPayload: { version: "0.1.6", schemaVersion: 1 },
    });
    const upgradeHubDir = join(root, "hub-version-upgrade");
    let activeRealHub: Awaited<ReturnType<typeof createFlowHubServer>> | undefined;

    try {
      // 1. Legacy unversioned Hub (no version / schemaVersion anywhere)
      const legacyPair = await clientServer.executeCommand({
        type: "team.hub.pair",
        pairInput: legacyHub.url,
        serverUrl: legacyHub.url,
        code: "LEGACY",
        memberName: "Alice",
      });
      expect(legacyPair.hub.connected).toBe(true);
      expect(legacyPair.hub.hubVersion).toBeUndefined();
      expect(legacyPair.hub.hubSchemaVersion).toBeUndefined();
      expect(legacyPair.hub.expectedSchemaVersion).toBe(EXPECTED_HUB_SCHEMA_VERSION);
      expect(legacyPair.hub.versionWarning).toContain("未知版本（旧版 Hub）");
      expect(legacyPair.hub.versionWarning).toContain("缺陷类别");

      // 1b. Hub whose WS hub.roster omits version/schemaVersion, probed via /api/hub/health
      const probedPair = await clientServer.executeCommand({
        type: "team.hub.pair",
        pairInput: healthProbeHub.url,
        serverUrl: healthProbeHub.url,
        code: "LEGACY",
        memberName: "Alice",
      });
      expect(probedPair.hub.connected).toBe(true);
      expect(probedPair.hub.hubVersion).toBe("0.1.6");
      expect(probedPair.hub.hubSchemaVersion).toBe(1);
      expect(probedPair.hub.expectedSchemaVersion).toBe(EXPECTED_HUB_SCHEMA_VERSION);
      expect(probedPair.hub.versionWarning).toContain("v0.1.6");
      expect(probedPair.hub.versionWarning).toContain("schema v1");

      // 2. Outdated real Hub (schemaVersion = 1 < EXPECTED_HUB_SCHEMA_VERSION)
      activeRealHub = await createFlowHubServer({
        dataDir: upgradeHubDir,
        port: 0,
        host: "127.0.0.1",
        hubName: "Upgradeable Hub",
        pairCode: "UPGRADE-27",
        version: "0.1.7",
        schemaVersion: 1,
      });
      const pinnedPort = activeRealHub.port;
      const pinnedUrl = `http://127.0.0.1:${pinnedPort}`;

      const outdatedPair = await clientServer.executeCommand({
        type: "team.hub.pair",
        pairInput: pinnedUrl,
        serverUrl: pinnedUrl,
        code: "UPGRADE-27",
        memberName: "Alice",
      });
      expect(outdatedPair.hub.connected).toBe(true);
      expect(outdatedPair.hub.hubVersion).toBe("0.1.7");
      expect(outdatedPair.hub.hubSchemaVersion).toBe(1);
      expect(outdatedPair.hub.expectedSchemaVersion).toBe(EXPECTED_HUB_SCHEMA_VERSION);
      expect(outdatedPair.hub.versionWarning).toContain("v0.1.7");
      expect(outdatedPair.hub.versionWarning).toContain("schema v1");
      expect(outdatedPair.hub.versionWarning).toContain(`schema v${EXPECTED_HUB_SCHEMA_VERSION}`);

      // 3. Upgrade and restart Hub on the same port & dataDir to matching schemaVersion
      await activeRealHub.close();
      activeRealHub = undefined;
      activeRealHub = await createFlowHubServer({
        dataDir: upgradeHubDir,
        port: pinnedPort,
        host: "127.0.0.1",
        hubName: "Upgradeable Hub",
        pairCode: "UPGRADE-27",
        version: "0.1.9",
        schemaVersion: HUB_SCHEMA_VERSION,
      });

      await vi.waitFor(() => {
        const current = clientServer.store.getSnapshot().teamHub;
        expect(current.connected).toBe(true);
        expect(current.hubVersion).toBe("0.1.9");
        expect(current.hubSchemaVersion).toBe(HUB_SCHEMA_VERSION);
        expect(current.expectedSchemaVersion).toBe(EXPECTED_HUB_SCHEMA_VERSION);
        expect(current.versionWarning).toBeUndefined();
      }, { timeout: 10_000 });

      // Disconnect clears version metadata cleanly
      const disconnected = await clientServer.executeCommand({ type: "team.hub.disconnect" });
      expect(disconnected.hub.paired).toBe(false);
      expect(disconnected.hub.hubVersion).toBeUndefined();
      expect(disconnected.hub.hubSchemaVersion).toBeUndefined();
      expect(disconnected.hub.versionWarning).toBeUndefined();
    } finally {
      await clientServer.executeCommand({ type: "team.hub.disconnect" }).catch(() => {});
      await clientServer.close();
      await activeRealHub?.close();
      await healthProbeHub.close();
      await legacyHub.close();
    }
  });
});
