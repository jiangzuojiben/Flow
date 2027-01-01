import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TicketAttachmentInput } from "@flow/shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createFlowHubServer } from "../hub/hubServer.js";
import { createFlowServer, type FlowServerHandle } from "../server.js";
import { buildSessionSystemPrompt } from "../sessions/agentSessionService.js";
import { validateTicket, validateTicketData } from "./ticketData.js";

const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a+QAAAAASUVORK5CYII=";
const pngInput = (name = "demo-shot.png"): TicketAttachmentInput => ({
  name,
  mime: "image/png",
  base64: pngBase64,
});
const textInput = (name = "demo-note.txt", text = "Demo 验证记录\n1. 已验证渲染效果"): TicketAttachmentInput => ({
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
  git("config", "commit.gpgSign", "false");
  writeFileSync(join(repoPath, "README.md"), "# demo test\n");
  git("add", ".");
  git("-c", "commit.gpgSign=false", "commit", "-m", "init");
  return git;
}

function initBareRemote(remotePath: string) {
  mkdirSync(remotePath, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: remotePath, encoding: "utf8", windowsHide: true }).trim();
  git("init", "--bare", "-b", "main", "--template=");
  return git;
}

describe("E-17 Demo ticket model, local attachments, sequential spawnFormal, and session prompts", () => {
  let root: string;
  let dataDir: string;
  let server: FlowServerHandle;
  let seq = 0;

  async function importFolderProject() {
    const dir = join(root, `folder-${++seq}`);
    mkdirSync(dir, { recursive: true });
    const imported = await server.executeCommand({ type: "project.import", repoPath: dir });
    return { projectId: imported.project.id, worktreeId: imported.mainWorktree.id };
  }

  async function importGitProject() {
    const dir = join(root, `git-${++seq}`);
    mkdirSync(dir, { recursive: true });
    const git = initGitRepo(dir);
    const imported = await server.executeCommand({ type: "project.import", repoPath: dir });
    return { projectId: imported.project.id, worktreeId: imported.mainWorktree.id, repoPath: dir, git };
  }

  async function importGitProjectWithRemote() {
    const dir = join(root, `git-remote-${++seq}`);
    const remoteDir = join(root, `bare-remote-${seq}.git`);
    mkdirSync(dir, { recursive: true });
    const git = initGitRepo(dir);
    const remoteGit = initBareRemote(remoteDir);
    git("remote", "add", "origin", remoteDir);
    git("push", "-u", "origin", "main");
    const imported = await server.executeCommand({ type: "project.import", repoPath: dir });
    return {
      projectId: imported.project.id,
      worktreeId: imported.mainWorktree.id,
      repoPath: dir,
      remoteDir,
      git,
      remoteGit,
    };
  }

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "flow-e17-t1-"));
    dataDir = join(root, "data");
    server = await createFlowServer({ dataDir, port: 0 });
  });

  afterAll(async () => {
    await server?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  it("upgrades new Demo IDs to DEMO-N while remaining compatible with legacy TMP-N and legacy linkedTempRef", async () => {
    const { projectId } = await importFolderProject();

    const first = await server.executeCommand({
      type: "ticket.temp.create",
      projectId,
      title: "首个 Demo 验证",
      summary: "验证新编号格式",
    });
    expect(first.tempTicket.id).toBe("DEMO-01");

    // Seed a legacy TMP-05 record directly in SQLite (simulating pre-E-17 database)
    const now = "2026-01-01T00:00:00.000Z";
    server.store.db.prepare("INSERT INTO local_temp_tickets VALUES (?, ?, ?)").run(
      projectId,
      "TMP-05",
      JSON.stringify({
        id: "TMP-05",
        projectId,
        title: "历史 TMP 单",
        summary: "存量 TMP-05 记录",
        status: "pending_handoff",
        priority: "P2",
        createdAt: now,
        updatedAt: now,
      }),
    );

    const next = await server.executeCommand({
      type: "ticket.temp.create",
      projectId,
      title: "续号 Demo 单",
      summary: "应在 TMP-05 之后继续递增为 DEMO-06",
    });
    expect(next.tempTicket.id).toBe("DEMO-06");

    // Legacy TMP-05 can still be updated and spawned into a formal ticket
    const spawnedLegacy = await server.executeCommand({
      type: "ticket.temp.spawnFormal",
      projectId,
      tempTicketId: "TMP-05",
      title: "由历史 TMP-05 转正",
      priority: "P1",
      useCase: "验证历史 TMP-N 仍可顺序发布正式单",
      assignee: "DevA",
      acceptance: ["历史 TMP-N 兼容通过"],
    });
    expect(spawnedLegacy.formalTicket.linkedTempRef).toMatchObject({
      tempId: "TMP-05",
      title: "历史 TMP 单",
      summary: "存量 TMP-05 记录",
    });
    expect(spawnedLegacy.tempTicket.status).toBe("done");
    expect(spawnedLegacy.tempTicket.linkedFormalTicketId).toBe(spawnedLegacy.formalTicket.id);

    // validateTicket / validateTicketData accept both legacy TMP-N (without branch/title/summary) and new DEMO-N
    const baseFormal = {
      id: "E-01-T1",
      epicId: "E-01",
      projectId,
      title: "兼容性测试",
      priority: "P1" as const,
      status: "open" as const,
      useCase: "验证 linkedTempRef 校验",
      dependsOn: [],
      acceptance: [{ id: "a1", text: "ok", checked: false }],
      createdAt: now,
      updatedAt: now,
    };

    const legacyRefTicket = validateTicket({
      ...baseFormal,
      linkedTempRef: { tempId: "TMP-12", reporter: "LegacyUser" },
    });
    expect(legacyRefTicket.linkedTempRef).toEqual({ tempId: "TMP-12", reporter: "LegacyUser" });

    const demoRefTicket = validateTicket({
      ...baseFormal,
      linkedTempRef: {
        tempId: "DEMO-07",
        reporter: "Alice",
        originKey: "abc123",
        branch: "flow/demo-07-x1",
        title: "Demo 标题",
        summary: "第一行\n第二行",
      },
    });
    expect(demoRefTicket.linkedTempRef).toEqual({
      tempId: "DEMO-07",
      reporter: "Alice",
      originKey: "abc123",
      branch: "flow/demo-07-x1",
      title: "Demo 标题",
      summary: "第一行\n第二行",
    });

    expect(() => validateTicket({
      ...baseFormal,
      linkedTempRef: { tempId: "BAD-01", reporter: "Alice" },
    })).toThrow(/无效的来源 Demo 单/);

    expect(() => validateTicket({
      ...baseFormal,
      linkedTempRef: { tempId: "DEMO-01", reporter: "Alice", branch: "bad\nbranch" },
    })).toThrow(/关联 Demo 分支/);

    const validatedBundle = validateTicketData({
      epics: [{
        id: "E-01",
        projectId,
        title: "母单",
        summary: "摘要",
        createdBy: "Alice",
        createdAt: now,
        updatedAt: now,
      }],
      tickets: [legacyRefTicket],
    }, projectId);
    expect(validatedBundle.tickets[0].linkedTempRef).toEqual({ tempId: "TMP-12", reporter: "LegacyUser" });
  });

  it("persists, updates, protects from replaceTickets cleanup, and deletes Demo local attachments", async () => {
    const { projectId } = await importFolderProject();

    const created = await server.executeCommand({
      type: "ticket.temp.create",
      projectId,
      title: "带图文附件的 Demo 单",
      summary: "附带截图和验证日志",
      attachments: [pngInput("before.png"), textInput("repro.txt", "step1\nstep2")],
    });
    const demoId = created.tempTicket.id;
    expect(demoId).toMatch(/^DEMO-\d+$/);
    expect(created.tempTicket.attachments).toHaveLength(2);
    const img1 = created.tempTicket.attachments!.find(a => a.kind === "image")!;
    const txt1 = created.tempTicket.attachments!.find(a => a.kind === "text")!;

    // Readable right after create
    expect((await server.executeCommand({
      type: "ticket.attachment.read",
      projectId,
      ticketId: demoId,
      attachmentId: img1.id,
    })).attachment.base64).toBe(pngBase64);
    expect((await server.executeCommand({
      type: "ticket.attachment.read",
      projectId,
      ticketId: demoId,
      attachmentId: txt1.id,
    })).attachment.text).toBe("step1\nstep2");

    // Trigger replaceTickets via formal ticket create + update + sync: MUST NOT wipe Demo attachments!
    const formal = await server.executeCommand({
      type: "ticket.create",
      projectId,
      title: "无关正式单",
      priority: "P2",
      useCase: "触发 replaceTickets 清理检查",
      acceptance: ["不误删 Demo 单附件"],
    });
    await server.executeCommand({
      type: "ticket.update",
      projectId,
      ticketId: formal.ticket.id,
      status: "in_progress",
    });
    await server.executeCommand({ type: "ticket.sync", projectId });

    expect((await server.executeCommand({
      type: "ticket.attachment.read",
      projectId,
      ticketId: demoId,
      attachmentId: img1.id,
    })).attachment.base64).toBe(pngBase64);
    expect((await server.executeCommand({
      type: "ticket.attachment.read",
      projectId,
      ticketId: demoId,
      attachmentId: txt1.id,
    })).attachment.text).toBe("step1\nstep2");

    // Edit Demo: add an image and remove txt1
    const updated = await server.executeCommand({
      type: "ticket.temp.update",
      projectId,
      tempTicketId: demoId,
      addAttachments: [pngInput("after.png")],
      removeAttachmentIds: [txt1.id],
    });
    expect(updated.tempTicket.attachments).toHaveLength(2);
    expect(updated.tempTicket.attachments?.every(a => a.kind === "image")).toBe(true);
    const img2 = updated.tempTicket.attachments!.find(a => a.id !== img1.id)!;

    // Removed attachment is cleaned up from SQLite; kept & added attachments remain readable
    await expect(server.executeCommand({
      type: "ticket.attachment.read",
      projectId,
      ticketId: demoId,
      attachmentId: txt1.id,
    })).rejects.toThrow(/附件/);
    expect((await server.executeCommand({
      type: "ticket.attachment.read",
      projectId,
      ticketId: demoId,
      attachmentId: img2.id,
    })).attachment.base64).toBe(pngBase64);

    // Combined image limit (> 4 images) is enforced on update
    await expect(server.executeCommand({
      type: "ticket.temp.update",
      projectId,
      tempTicketId: demoId,
      addAttachments: [pngInput("3.png"), pngInput("4.png"), pngInput("5.png")],
    })).rejects.toThrow(/最多 4 张图片/);

    // Delete Demo cleans up all its rows in local_ticket_attachments
    await server.executeCommand({
      type: "ticket.temp.delete",
      projectId,
      tempTicketId: demoId,
    });
    const remainingRows = server.store.db
      .prepare("SELECT id FROM local_ticket_attachments WHERE project_id = ? AND ticket_id = ?")
      .all(projectId, demoId);
    expect(remainingRows).toHaveLength(0);
  });

  it("enforces pending_handoff before spawnFormal, carries live branch + notes + inherited attachments, and links bidirectionally", async () => {
    const { projectId, worktreeId } = await importGitProject();

    // 1. Create Demo with isolated worktree (starts in local_fixing) and attachments
    const created = await server.executeCommand({
      type: "ticket.temp.create",
      projectId,
      baseWorktreeId: worktreeId,
      title: "拖拽排序交互 Demo",
      summary: "已完成原型验证：\n- 拖拽流畅无闪烁\n- 详见附图",
      kind: "feature",
      priority: "P1",
      startLocalFix: true,
      providerId: "mock",
      attachments: [pngInput("demo-ui.png"), textInput("demo-log.txt", "fps=60")],
    });
    const demo = created.tempTicket;
    expect(demo.id).toBe("DEMO-01");
    expect(demo.status).toBe("local_fixing");
    expect(demo.branch).toMatch(/^flow\/demo-01/);
    expect(created.worktree).toBeDefined();
    expect(created.session).toBeDefined();

    // 2. Attempting spawnFormal while still local_fixing must be rejected
    await expect(server.executeCommand({
      type: "ticket.temp.spawnFormal",
      projectId,
      tempTicketId: demo.id,
      title: "正式实现拖拽排序",
      priority: "P1",
      useCase: "列表支持拖拽排序并持久化顺序",
      assignee: "DevAlice",
      acceptance: ["拖拽顺序可持久化"],
    })).rejects.toThrow(/标记为已完成/);

    // 3. Switch the Demo worktree to a new live branch via git checkout -b
    execFileSync("git", ["checkout", "-b", "demo/live-drag-sort"], {
      cwd: created.worktree!.path,
      encoding: "utf8",
      windowsHide: true,
    });

    // 4. Mark Demo completed (pending_handoff) -> now sequential spawnFormal succeeds
    const readyDemo = await server.executeCommand({
      type: "ticket.temp.update",
      projectId,
      tempTicketId: demo.id,
      status: "pending_handoff",
    });
    expect(readyDemo.tempTicket.status).toBe("pending_handoff");

    const spawned = await server.executeCommand({
      type: "ticket.temp.spawnFormal",
      projectId,
      tempTicketId: demo.id,
      title: "正式实现拖拽排序",
      priority: "P1",
      useCase: "列表支持拖拽排序并持久化顺序",
      assignee: "DevAlice",
      acceptance: ["拖拽顺序可持久化", "附带单测"],
      attachments: [pngInput("extra-spec.png")],
    });

    // Formal ticket carries live Demo branch, title, summary, auto-populated description, and inherited + extra attachments
    expect(spawned.formalTicket.linkedTempRef).toMatchObject({
      tempId: demo.id,
      branch: "demo/live-drag-sort",
      title: "拖拽排序交互 Demo",
      summary: "已完成原型验证：\n- 拖拽流畅无闪烁\n- 详见附图",
    });
    expect(spawned.formalTicket.description).toBe("已完成原型验证：\n- 拖拽流畅无闪烁\n- 详见附图");
    expect(spawned.formalTicket.attachments).toHaveLength(3);
    expect(spawned.formalTicket.attachments?.map(a => a.name)).toEqual([
      "demo-ui.png",
      "demo-log.txt",
      "extra-spec.png",
    ]);

    // Bidirectional link: Demo ticket auto-transitions to done with live branch & formal ticket ID
    expect(spawned.tempTicket.status).toBe("done");
    expect(spawned.tempTicket.branch).toBe("demo/live-drag-sort");
    expect(spawned.tempTicket.linkedFormalTicketId).toBe(spawned.formalTicket.id);
    expect(spawned.tempTicket.linkedFormalCreatedAt).toBe(spawned.formalTicket.createdAt);

    // Inherited attachments are readable on formal ticket AND original Demo attachments survive replaceTickets
    const formalImg = spawned.formalTicket.attachments!.find(a => a.name === "demo-ui.png")!;
    const formalTxt = spawned.formalTicket.attachments!.find(a => a.name === "demo-log.txt")!;
    expect((await server.executeCommand({
      type: "ticket.attachment.read",
      projectId,
      ticketId: spawned.formalTicket.id,
      attachmentId: formalImg.id,
    })).attachment.base64).toBe(pngBase64);
    expect((await server.executeCommand({
      type: "ticket.attachment.read",
      projectId,
      ticketId: spawned.formalTicket.id,
      attachmentId: formalTxt.id,
    })).attachment.text).toBe("fps=60");

    const demoOrigImg = demo.attachments!.find(a => a.name === "demo-ui.png")!;
    expect((await server.executeCommand({
      type: "ticket.attachment.read",
      projectId,
      ticketId: demo.id,
      attachmentId: demoOrigImg.id,
    })).attachment.base64).toBe(pngBase64);

    // Deleting Demo ticket afterwards cleans up Demo attachments without breaking formal ticket's inherited copy
    await server.executeCommand({ type: "ticket.temp.delete", projectId, tempTicketId: demo.id });
    expect((await server.executeCommand({
      type: "ticket.attachment.read",
      projectId,
      ticketId: spawned.formalTicket.id,
      attachmentId: formalImg.id,
    })).attachment.base64).toBe(pngBase64);

    // Manual done Demo (never spawned) also cannot call spawnFormal
    const manualDone = await server.executeCommand({
      type: "ticket.temp.create",
      projectId,
      title: "仅本地验证关闭的 Demo",
      summary: "无需转正式单",
    });
    await server.executeCommand({
      type: "ticket.temp.update",
      projectId,
      tempTicketId: manualDone.tempTicket.id,
      status: "done",
    });
    await expect(server.executeCommand({
      type: "ticket.temp.spawnFormal",
      projectId,
      tempTicketId: manualDone.tempTicket.id,
      title: "不应允许发布",
      priority: "P2",
      useCase: "测试 done 状态拦截",
      assignee: "DevAlice",
      acceptance: ["被拦截"],
    })).rejects.toThrow(/待发布正式单/);
  });

  it("reads local Demo attachments and uploads inherited formal attachments cleanly in Team Hub mode", async () => {
    const { projectId } = await importFolderProject();
    const hubDir = join(root, "hub-demo");
    const hub = await createFlowHubServer({
      dataDir: hubDir,
      port: 0,
      host: "127.0.0.1",
      hubName: "Demo Hub",
      pairCode: "DEMO-HUB",
    });
    const hubUrl = `http://127.0.0.1:${hub.port}`;

    try {
      await server.executeCommand({
        type: "team.hub.pair",
        pairInput: hubUrl,
        serverUrl: hubUrl,
        code: "DEMO-HUB",
        memberName: "Alice",
      });

      const created = await server.executeCommand({
        type: "ticket.temp.create",
        projectId,
        title: "Hub 模式下本地 Demo",
        summary: "本地 Demo 截图在 Hub 模式下也能读取并继承上传",
        attachments: [pngInput("hub-demo.png"), textInput("hub-demo.txt", "hub demo log")],
      });
      const demo = created.tempTicket;
      const demoImg = demo.attachments!.find(a => a.kind === "image")!;

      // Reading Demo attachment while paired with Hub reads local SQLite instead of failing on Hub
      expect((await server.executeCommand({
        type: "ticket.attachment.read",
        projectId,
        ticketId: demo.id,
        attachmentId: demoImg.id,
      })).attachment.base64).toBe(pngBase64);

      // Spawning formal ticket uploads inherited Demo attachments + extended linkedTempRef to Hub
      const spawned = await server.executeCommand({
        type: "ticket.temp.spawnFormal",
        projectId,
        tempTicketId: demo.id,
        title: "Hub 正式单继承 Demo 附件",
        priority: "P0",
        useCase: "验证 Hub 模式下继承附件上传",
        assignee: "Alice",
        acceptance: ["Hub 上可读继承附件"],
        inheritAttachmentIds: [demoImg.id],
      });
      expect(spawned.formalTicket.attachments).toHaveLength(1);
      expect(spawned.formalTicket.attachments?.[0].name).toBe("hub-demo.png");
      expect(spawned.formalTicket.linkedTempRef).toMatchObject({
        tempId: demo.id,
        title: "Hub 模式下本地 Demo",
        summary: "本地 Demo 截图在 Hub 模式下也能读取并继承上传",
      });

      // Reading formal ticket attachment fetches it back from Hub
      expect((await server.executeCommand({
        type: "ticket.attachment.read",
        projectId,
        ticketId: spawned.formalTicket.id,
        attachmentId: spawned.formalTicket.attachments![0].id,
      })).attachment.base64).toBe(pngBase64);
    } finally {
      await server.executeCommand({ type: "team.hub.disconnect" }).catch(() => {});
      await hub.close();
    }
  });

  it("updates agentSessionService prompts to Demo terminology and injects linked Demo branch & summary into formal sessions", async () => {
    const now = new Date().toISOString();
    const baseSession = {
      id: "s-demo",
      projectId: "p1",
      worktreeId: "w1",
      title: "session",
      providerId: "antigravity" as const,
      status: "idle" as const,
      surface: "chat" as const,
      policy: "worktree_write" as const,
      createdAt: now,
      updatedAt: now,
    };
    const project = {
      id: "p1",
      name: "Flow",
      repoPath: "/repo",
      defaultBranch: "main",
      isGitRepo: true,
      createdAt: now,
      updatedAt: now,
    };
    const demoTicket = {
      id: "DEMO-03",
      projectId: "p1",
      title: "表格虚拟滚动 Demo",
      summary: "验证 5000 行滚动帧率达标",
      status: "local_fixing" as const,
      priority: "P1" as const,
      branch: "flow/demo-03-abc",
      attachments: [{ id: "att1", name: "perf.png", kind: "image" as const, mime: "image/png", sizeBytes: 120 }],
      createdAt: now,
      updatedAt: now,
    };
    const formalTicket = {
      id: "E-02-T1",
      epicId: "E-02",
      projectId: "p1",
      title: "正式落地表格虚拟滚动",
      kind: "feature" as const,
      priority: "P0" as const,
      status: "in_progress" as const,
      useCase: "5000 行流畅滚动",
      description: "验证 5000 行滚动帧率达标",
      dependsOn: [],
      acceptance: [{ id: "a1", text: "帧率稳定 60fps", checked: false }],
      linkedTempRef: {
        tempId: "DEMO-03",
        reporter: "Alice",
        branch: "flow/demo-03-abc",
        title: "表格虚拟滚动 Demo",
        summary: "验证 5000 行滚动帧率达标",
      },
      createdAt: now,
      updatedAt: now,
    };

    // 1. Demo session prompt (initial + ACP continuation)
    const demoPrompt = buildSessionSystemPrompt({ session: baseSession, project, linkedTemp: demoTicket });
    expect(demoPrompt).toContain("[Flow 本地 Demo 单上下文]");
    expect(demoPrompt).toContain("DEMO-03");
    expect(demoPrompt).toContain("flow/demo-03-abc");
    expect(demoPrompt).toContain("perf.png");
    expect(demoPrompt).not.toContain("临时单");

    const demoAcpPrompt = buildSessionSystemPrompt({
      session: { ...baseSession, providerSessionId: "acp-demo" },
      project,
      linkedTemp: demoTicket,
    });
    expect(demoAcpPrompt).toContain("当前本地 Demo 单：DEMO-03");
    expect(demoAcpPrompt).toContain("flow/demo-03-abc");
    expect(demoAcpPrompt).not.toContain("临时单");

    // 2. Formal ticket session prompt injects associated Demo branch & summary (initial + ACP continuation)
    const formalPrompt = buildSessionSystemPrompt({ session: baseSession, project, linkedTicket: formalTicket });
    expect(formalPrompt).toContain("[Flow 单子执行上下文]");
    expect(formalPrompt).toContain("关联 Demo 单：DEMO-03 · 表格虚拟滚动 Demo");
    expect(formalPrompt).toContain("关联 Demo 分支：flow/demo-03-abc");
    expect(formalPrompt).toContain("关联 Demo 说明：验证 5000 行滚动帧率达标");
    expect(formalPrompt).toContain("另开正式单入池");
    expect(formalPrompt).toContain("本地 Demo 单");
    expect(formalPrompt).not.toContain("临时单");
    expect(formalPrompt).not.toContain("详细说明：验证 5000 行滚动帧率达标");

    const formalAcpPrompt = buildSessionSystemPrompt({
      session: { ...baseSession, providerSessionId: "acp-formal" },
      project,
      linkedTicket: formalTicket,
    });
    expect(formalAcpPrompt).toContain("关联 Demo 单：DEMO-03");
    expect(formalAcpPrompt).toContain("flow/demo-03-abc");
    expect(formalAcpPrompt).toContain("验证 5000 行滚动帧率达标");
    expect(formalAcpPrompt).toContain("另开正式单入池");
    expect(formalAcpPrompt).not.toContain("临时单");

    // 3. Live AgentSessionService.sendMessage injects Demo branch & summary for a claimed formal ticket
    const { projectId, worktreeId } = await importGitProject();
    const liveDemo = await server.executeCommand({
      type: "ticket.temp.create",
      projectId,
      baseWorktreeId: worktreeId,
      title: "会话注入 Demo",
      summary: "Demo 已验证核心算法可行",
      startLocalFix: true,
      providerId: "mock",
    });
    await server.executeCommand({
      type: "ticket.temp.update",
      projectId,
      tempTicketId: liveDemo.tempTicket.id,
      status: "pending_handoff",
    });
    const spawned = await server.executeCommand({
      type: "ticket.temp.spawnFormal",
      projectId,
      tempTicketId: liveDemo.tempTicket.id,
      title: "基于 Demo 的正式单",
      priority: "P1",
      useCase: "正式实现并补充测试",
      assignee: server.tickets.currentMemberName,
      acceptance: ["通过测试"],
    });
    const claimed = await server.executeCommand({
      type: "ticket.claim",
      projectId,
      ticketId: spawned.formalTicket.id,
      baseWorktreeId: worktreeId,
      providerId: "mock",
      startChat: true,
    });

    const capturedPrompts: string[] = [];
    const mockAdapter = (server.sessions as unknown as {
      adapters: { get: (id: string) => { runTurn: (...args: unknown[]) => Promise<unknown> } };
    }).adapters.get("mock");
    const spy = vi.spyOn(mockAdapter, "runTurn").mockImplementation(async (req: unknown) => {
      const r = req as { systemPrompt?: string };
      if (r.systemPrompt) capturedPrompts.push(r.systemPrompt);
      return { outputText: "ok", exitCode: 0, durationMs: 1 };
    });
    try {
      await server.executeCommand({
        type: "session.send",
        sessionId: claimed.session!.id,
        prompt: "请开始实现",
      });
      await server.sessions.waitForTurnIdle(claimed.session!.id);
      expect(capturedPrompts.length).toBeGreaterThanOrEqual(1);
      expect(capturedPrompts[0]).toContain(`关联 Demo 单：${liveDemo.tempTicket.id}`);
      expect(capturedPrompts[0]).toContain(`关联 Demo 分支：${liveDemo.tempTicket.branch}`);
      expect(capturedPrompts[0]).toContain("关联 Demo 说明：Demo 已验证核心算法可行");
      expect(capturedPrompts[0]).not.toContain("临时单");
    } finally {
      spy.mockRestore();
    }
  });

  it("pushes isolated Demo branch to remote without touching main, supports uncommitted guard & autoCommit, and persists push receipt", async () => {
    const { projectId, worktreeId, git, remoteGit } = await importGitProjectWithRemote();
    const mainHeadBefore = git("rev-parse", "refs/heads/main");
    const remoteMainBefore = remoteGit("rev-parse", "refs/heads/main");

    const created = await server.executeCommand({
      type: "ticket.temp.create",
      projectId,
      baseWorktreeId: worktreeId,
      title: "远端留存推分支 Demo",
      summary: "验证仅推 Demo 隔离分支到远端而不触碰 main",
      startLocalFix: true,
      providerId: "mock",
    });
    const demo = created.tempTicket;
    const wt = created.worktree!;
    expect(demo.branch).toBe(wt.branch);

    // 1. Uncommitted changes without autoCommit must prompt clearly instead of pushing
    writeFileSync(join(wt.path, "demo-prototype.ts"), "export const prototypeVersion = 1;\n");
    await expect(server.executeCommand({
      type: "ticket.temp.pushBranch",
      projectId,
      tempTicketId: demo.id,
    })).rejects.toThrow(/未提交改动/);

    // 2. Pushing Demo branch into main or flow-tickets is strictly forbidden
    await expect(server.executeCommand({
      type: "ticket.temp.pushBranch",
      projectId,
      tempTicketId: demo.id,
      targetBranch: "main",
      autoCommit: true,
    })).rejects.toThrow(/严禁推送或合入主分支/);

    await expect(server.executeCommand({
      type: "ticket.temp.pushBranch",
      projectId,
      tempTicketId: demo.id,
      targetBranch: "flow-tickets",
      autoCommit: true,
    })).rejects.toThrow(/flow-tickets/);

    // 3. Push with autoCommit commits on the Demo branch and pushes only the Demo branch to origin
    const pushed = await server.executeCommand({
      type: "ticket.temp.pushBranch",
      projectId,
      tempTicketId: demo.id,
      autoCommit: true,
      commitMessage: "demo: prototype retention check",
    });
    const wtHead = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: wt.path,
      encoding: "utf8",
      windowsHide: true,
    }).trim();

    expect(pushed.committed).toBe(true);
    expect(pushed.remote).toBe("origin");
    expect(pushed.branch).toBe(wt.branch);
    expect(pushed.commitSha).toBe(wtHead);
    expect(Number.isFinite(Date.parse(pushed.pushedAt))).toBe(true);
    expect(pushed.tempTicket).toMatchObject({
      id: demo.id,
      branch: wt.branch,
      pushedRemote: "origin",
      pushedBranch: wt.branch,
      pushedCommit: wtHead,
      pushedAt: pushed.pushedAt,
    });

    // Bare remote has the Demo branch at wtHead; local & remote main are completely untouched
    expect(remoteGit("rev-parse", `refs/heads/${wt.branch}`)).toBe(wtHead);
    expect(git("rev-parse", "refs/heads/main")).toBe(mainHeadBefore);
    expect(remoteGit("rev-parse", "refs/heads/main")).toBe(remoteMainBefore);
    expect(existsSync(join(server.store.getProject(projectId)!.repoPath, "demo-prototype.ts"))).toBe(false);

    // Persisted in SQLite snapshot
    const persisted = server.store.getTempTicket(projectId, demo.id);
    expect(persisted.pushedRemote).toBe("origin");
    expect(persisted.pushedBranch).toBe(wt.branch);
    expect(persisted.pushedCommit).toBe(wtHead);
    expect(persisted.pushedAt).toBe(pushed.pushedAt);

    // 4. Subsequent clean manual commit pushes without needing autoCommit
    writeFileSync(join(wt.path, "demo-prototype.ts"), "export const prototypeVersion = 2;\n");
    execFileSync("git", ["add", "demo-prototype.ts"], { cwd: wt.path, windowsHide: true });
    execFileSync("git", ["-c", "commit.gpgSign=false", "commit", "-m", "demo: second commit"], {
      cwd: wt.path,
      windowsHide: true,
    });
    const secondHead = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: wt.path,
      encoding: "utf8",
      windowsHide: true,
    }).trim();

    const pushedAgain = await server.executeCommand({
      type: "ticket.temp.pushBranch",
      projectId,
      tempTicketId: demo.id,
    });
    expect(pushedAgain.committed).toBe(false);
    expect(pushedAgain.commitSha).toBe(secondHead);
    expect(remoteGit("rev-parse", `refs/heads/${wt.branch}`)).toBe(secondHead);
    expect(git("rev-parse", "refs/heads/main")).toBe(mainHeadBefore);
    expect(remoteGit("rev-parse", "refs/heads/main")).toBe(remoteMainBefore);
  });

  it("enforces unpushed protection on cleanup, supports force discard, closes sessions & removes worktree while preserving remote branch info for spawnFormal", async () => {
    const { projectId, worktreeId, git, remoteGit } = await importGitProjectWithRemote();
    const mainHeadBefore = git("rev-parse", "refs/heads/main");

    // --- Part A: Unpushed Demo protection & explicit force cleanup ---
    const unpushedDemo = await server.executeCommand({
      type: "ticket.temp.create",
      projectId,
      baseWorktreeId: worktreeId,
      title: "未推送保护 Demo",
      summary: "验证未推送分支默认拦截清理，传 force 显式确认后可清理",
      startLocalFix: true,
      providerId: "mock",
    });
    const unpushedWt = unpushedDemo.worktree!;
    const unpushedSession = unpushedDemo.session!;

    // Uncommitted change blocks cleanup
    writeFileSync(join(unpushedWt.path, "scratch.txt"), "local draft\n");
    await expect(server.executeCommand({
      type: "ticket.temp.cleanup",
      projectId,
      tempTicketId: unpushedDemo.tempTicket.id,
    })).rejects.toThrow(/未提交改动/);

    // Committed but never pushed also blocks cleanup
    execFileSync("git", ["add", "scratch.txt"], { cwd: unpushedWt.path, windowsHide: true });
    execFileSync("git", ["-c", "commit.gpgSign=false", "commit", "-m", "local only"], {
      cwd: unpushedWt.path,
      windowsHide: true,
    });
    await expect(server.executeCommand({
      type: "ticket.temp.cleanup",
      projectId,
      tempTicketId: unpushedDemo.tempTicket.id,
    })).rejects.toThrow(/尚未推送到远端/);

    // Worktree & session are still intact after blocked attempts
    expect(existsSync(unpushedWt.path)).toBe(true);
    expect(server.store.getAgentSession(unpushedSession.id)).toBeDefined();

    // Explicit force: true succeeds, closes session, removes worktree, retains Demo record & branch
    const forcedCleanup = await server.executeCommand({
      type: "ticket.temp.cleanup",
      projectId,
      tempTicketId: unpushedDemo.tempTicket.id,
      force: true,
    });
    expect(forcedCleanup.closedSessionIds).toEqual([unpushedSession.id]);
    expect(forcedCleanup.removedWorktreeId).toBe(unpushedWt.id);
    expect(forcedCleanup.branch).toBe(unpushedWt.branch);
    expect(existsSync(unpushedWt.path)).toBe(false);
    expect(server.store.getWorktree(unpushedWt.id)).toBeUndefined();
    expect(server.store.getAgentSession(unpushedSession.id)).toBeUndefined();
    expect(forcedCleanup.tempTicket.worktreeId).toBeUndefined();
    expect(forcedCleanup.tempTicket.sessionId).toBeUndefined();
    expect(forcedCleanup.tempTicket.branch).toBe(unpushedWt.branch);
    expect(forcedCleanup.tempTicket.cleanedUpAt).toBeDefined();

    // --- Part B: Pushed Demo -> new unpushed commit guard -> re-push -> clean cleanup -> spawnFormal ---
    const pushedDemo = await server.executeCommand({
      type: "ticket.temp.create",
      projectId,
      baseWorktreeId: worktreeId,
      title: "远端留存后一键清理 Demo",
      summary: "推分支留存 -> 清理本地工作树与会话 -> 转正式单携带远端分支信息",
      startLocalFix: true,
      providerId: "mock",
      attachments: [pngInput("retained-shot.png"), textInput("retained-note.txt", "远端留存验证记录")],
    });
    const wt2 = pushedDemo.worktree!;
    const primarySession = pushedDemo.session!;
    // Create an extra session on the same Demo worktree to verify ALL associated sessions are closed
    const extraSession = (await server.executeCommand({
      type: "session.create",
      worktreeId: wt2.id,
      providerId: "mock",
      title: "Demo 附加会话",
    })).session;

    writeFileSync(join(wt2.path, "demo-feature.ts"), "export const step = 1;\n");
    const firstPush = await server.executeCommand({
      type: "ticket.temp.pushBranch",
      projectId,
      tempTicketId: pushedDemo.tempTicket.id,
      autoCommit: true,
    });

    // Adding a newer unpushed commit must block non-force cleanup
    writeFileSync(join(wt2.path, "demo-feature.ts"), "export const step = 2;\n");
    execFileSync("git", ["add", "demo-feature.ts"], { cwd: wt2.path, windowsHide: true });
    execFileSync("git", ["-c", "commit.gpgSign=false", "commit", "-m", "demo: unpushed follow-up"], {
      cwd: wt2.path,
      windowsHide: true,
    });
    await expect(server.executeCommand({
      type: "ticket.temp.cleanup",
      projectId,
      tempTicketId: pushedDemo.tempTicket.id,
    })).rejects.toThrow(/尚未推送到远端的新提交/);

    // Re-push so remote matches HEAD -> non-force cleanup now succeeds!
    const finalPush = await server.executeCommand({
      type: "ticket.temp.pushBranch",
      projectId,
      tempTicketId: pushedDemo.tempTicket.id,
    });
    expect(finalPush.commitSha).not.toBe(firstPush.commitSha);

    const cleaned = await server.executeCommand({
      type: "ticket.temp.cleanup",
      projectId,
      tempTicketId: pushedDemo.tempTicket.id,
    });
    expect(new Set(cleaned.closedSessionIds)).toEqual(new Set([primarySession.id, extraSession.id]));
    expect(cleaned.removedWorktreeId).toBe(wt2.id);
    expect(cleaned.branch).toBe(wt2.branch);
    expect(existsSync(wt2.path)).toBe(false);
    expect(server.store.getWorktree(wt2.id)).toBeUndefined();
    expect(server.store.getAgentSession(primarySession.id)).toBeUndefined();
    expect(server.store.getAgentSession(extraSession.id)).toBeUndefined();

    // Demo record, branch, remote retention receipt, and attachments are all preserved
    expect(cleaned.tempTicket).toMatchObject({
      id: pushedDemo.tempTicket.id,
      branch: wt2.branch,
      pushedRemote: "origin",
      pushedBranch: wt2.branch,
      pushedCommit: finalPush.commitSha,
      pushedAt: finalPush.pushedAt,
    });
    expect(cleaned.tempTicket.worktreeId).toBeUndefined();
    expect(cleaned.tempTicket.sessionId).toBeUndefined();
    expect(cleaned.tempTicket.cleanedUpAt).toBeDefined();
    expect(cleaned.tempTicket.attachments).toHaveLength(2);
    expect(remoteGit("rev-parse", `refs/heads/${wt2.branch}`)).toBe(finalPush.commitSha);
    expect(git("rev-parse", "refs/heads/main")).toBe(mainHeadBefore);

    // Second cleanup call is safely idempotent
    const idempotent = await server.executeCommand({
      type: "ticket.temp.cleanup",
      projectId,
      tempTicketId: pushedDemo.tempTicket.id,
    });
    expect(idempotent.closedSessionIds).toEqual([]);
    expect(idempotent.removedWorktreeId).toBeUndefined();
    expect(idempotent.tempTicket.pushedCommit).toBe(finalPush.commitSha);

    // Mark Demo completed (pending_handoff) and spawnFormal after local worktree was cleaned up
    await server.executeCommand({
      type: "ticket.temp.update",
      projectId,
      tempTicketId: pushedDemo.tempTicket.id,
      status: "pending_handoff",
    });
    const spawned = await server.executeCommand({
      type: "ticket.temp.spawnFormal",
      projectId,
      tempTicketId: pushedDemo.tempTicket.id,
      title: "承接已留存远端 Demo 分支的正式实现",
      priority: "P1",
      useCase: "正式单可携带并查阅已清理本地工作树的 Demo 远端留存分支",
      assignee: server.tickets.currentMemberName,
      acceptance: ["正式单携带远端留存分支信息与附件"],
    });

    expect(spawned.formalTicket.linkedTempRef).toMatchObject({
      tempId: pushedDemo.tempTicket.id,
      branch: wt2.branch,
      pushedRemote: "origin",
      pushedBranch: wt2.branch,
      pushedCommit: finalPush.commitSha,
      pushedAt: finalPush.pushedAt,
      title: "远端留存后一键清理 Demo",
      summary: "推分支留存 -> 清理本地工作树与会话 -> 转正式单携带远端分支信息",
    });
    expect(spawned.formalTicket.attachments?.map(a => a.name)).toEqual([
      "retained-shot.png",
      "retained-note.txt",
    ]);
    expect(spawned.tempTicket).toMatchObject({
      id: pushedDemo.tempTicket.id,
      status: "done",
      linkedFormalTicketId: spawned.formalTicket.id,
      branch: wt2.branch,
      pushedRemote: "origin",
      pushedBranch: wt2.branch,
      pushedCommit: finalPush.commitSha,
      pushedAt: finalPush.pushedAt,
    });
  });
});
