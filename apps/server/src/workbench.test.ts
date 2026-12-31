import { execFileSync } from "node:child_process";
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatImage, FlowCommand } from "@flow/shared";
import { createFlowServer, type FlowServerHandle } from "./server.js";
import { createFile, readOrSaveFile } from "./git/workspaceFiles.js";
import { validateImages, withImagePaths } from "./sessions/chatImages.js";
import * as cliHealth from "./adapters/cliHealth.js";
import { CodexCliAdapter, MockAgentAdapter } from "./adapters/cliAdapters.js";
import { TranscriptResolver } from "./sessions/transcriptResolver.js";
import { GitTicketRepository } from "./tickets/ticketRepository.js";

const image: ChatImage = {
  mime: "image/png", name: "截图.png",
  base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a+QAAAAASUVORK5CYII=",
};
const roots: string[] = [];
let server: FlowServerHandle | undefined;
function temp() {
  const path = mkdtempSync(join(tmpdir(), "flow-workbench-"));
  roots.push(path);
  return path;
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await server?.close();
  server = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 4 });
});

describe("local Git staging", () => {
  async function prepare() {
    const dir = temp();
    const git = (...args: string[]) => execFileSync("git", args, {
      cwd: dir, windowsHide: true, stdio: "pipe", encoding: "utf8",
    }).trim();
    git("init", "-b", "main");
    git("config", "user.name", "Flow Test");
    git("config", "user.email", "test@flow.local");
    git("config", "commit.gpgSign", "false");
    server = await createFlowServer({ port: 0, dataDir: temp() });
    const run = server.executeCommand;
    const { mainWorktree } = await run({ type: "project.import", repoPath: dir });
    const worktreeId = mainWorktree.id;
    const read = () => run({ type: "worktree.index", worktreeId });
    const stage = (revision: string, path: string, staged: boolean) =>
      run({ type: "worktree.stage", worktreeId, revision, path, staged });
    const commit = (revision: string) => run({ type: "worktree.commit", worktreeId, revision, message: "局部修改\n\n只提交所选文件" });
    const changes = () => server!.worktrees.getDiffSnapshot(mainWorktree);
    return { dir, git, read, stage, commit, changes };
  }

  it("handles an unborn index, literal paths, mixed staged files and a local-only commit", async () => {
    const { dir, git, read, stage, commit, changes } = await prepare();
    const file = "测试 [12].txt";
    writeFileSync(join(dir, file), "initial\n");
    writeFileSync(join(dir, "测试 1.txt"), "unrelated\n");
    const start = await read();
    expect((await changes()).changedFiles).toHaveLength(2);
    await expect(stage(start.revision, "*", true)).rejects.toThrow(/文件/);
    await expect(stage(start.revision, "../outside", true)).rejects.toThrow(/文件/);
    await expect(commit(start.revision)).rejects.toThrow(/暂存/);
    await stage(start.revision, file, true);
    const preview = await read();
    expect(preview.stagedDiff).toContain("+initial");
    expect(preview.stagedDiff).not.toContain("unrelated");
    expect(preview.files.filter(f => f.staged).map(f => f.path)).toEqual([file]);
    await stage(preview.revision, file, false);
    expect(git("ls-files")).toBe("");
    expect(readFileSync(join(dir, file), "utf8")).toBe("initial\n");
    await stage((await read()).revision, file, true);
    writeFileSync(join(dir, file), "later\n");
    const partial = await read();
    expect((await changes()).unifiedDiff).toContain("+later");
    expect(partial.stagedDiff).toContain("+initial");
    expect(partial.stagedDiff).not.toContain("+later");
    expect(partial.files.find(f => f.path === file)).toMatchObject({ staged: true, unstaged: true });
    await expect(stage(partial.revision, file, false)).rejects.toThrow(/部分暂存/);
    const { commitSha } = await commit(partial.revision);
    expect((await changes()).headCommit).toBe(commitSha);
    expect(git("rev-parse", "HEAD")).toBe(commitSha);
    expect(git("show", "HEAD:" + file)).toBe("initial");
    expect(readFileSync(join(dir, file), "utf8")).toBe("later\n");
    expect(git("log", "-1", "--format=%B")).toContain("只提交所选文件");
    expect((await read()).files.every(f => !f.staged)).toBe(true);
  }, 25000);

  it("rejects stale confirmations even when staged paths and status letters stay identical", async () => {
    const { dir, git, read, stage, commit } = await prepare();
    const path = join(dir, "a.txt");
    writeFileSync(path, "base\n");
    git("add", "a.txt");
    git("commit", "-m", "init");
    const head = git("rev-parse", "HEAD");
    writeFileSync(path, "first\n");
    await stage((await read()).revision, "a.txt", true);
    const before = await read();
    writeFileSync(path, "external\n");
    git("add", "a.txt");
    await expect(commit(before.revision)).rejects.toThrow(/重新核对/);
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(git("show", ":a.txt")).toBe("external");
    const now = await read();
    git("switch", "-c", "another");
    await expect(commit(now.revision)).rejects.toThrow(/分支/);
    expect(git("rev-parse", "HEAD")).toBe(head);
  }, 25000);
});

describe("ticket-linked UI review", () => {
  it("keeps decisions reversible and independent from explicit, status-checked ticket updates", async () => {
    server = await createFlowServer({ port: 0, dataDir: temp() });
    const run = server.executeCommand;
    const { project } = await run({ type: "project.import", repoPath: temp() });
    const projectId = project.id;
    const { ticket } = await run({ type: "ticket.create", projectId, title: "对比按钮", priority: "P1",
      useCase: "检查焦点", acceptance: ["焦点可见"], uiVerify: { mode: "split_preview" } });
    const ticketId = ticket.id;
    const update = { type: "ticket.update", projectId, ticketId } as const;
    await run({ ...update, status: "in_review" });
    const { item } = await run({ type: "uiReview.create", projectId, ticketId, title: ticket.title,
      before: image, after: { ...image, name: "焦点.png" } });
    const itemId = item.id;
    await run({ type: "uiReview.update", projectId, itemId, description: "键盘导航" });
    const decide = { type: "uiReview.decide", projectId, itemId } as const;
    await run({ ...decide, decision: "rejected", note: "缺少轮廓" });
    expect(server.store.getSnapshot()).toMatchObject({
      teamTickets: [{ id: ticketId, status: "in_review" }],
      uiReviewItems: [{ id: itemId, ticketId, description: "键盘导航", decision: "rejected", decisionNote: "缺少轮廓" }],
    });
    const { item: undone } = await run({ ...decide, decision: "pending" });
    expect(undone.decisionNote).toBeUndefined();
    expect(undone.decidedAt).toBeUndefined();
    await run({ ...decide, decision: "changes_requested" });
    await run({ ...update, expectedStatus: "in_review", status: "in_progress" });
    await run({ ...decide, decision: "approved" });
    await expect(run({ ...update, expectedStatus: "in_review", status: "done" })).rejects.toThrow(/状态已更新/);
    expect(server.store.getSnapshot().teamTickets[0].status).toBe("in_progress");
    await run({ ...update, expectedStatus: "in_progress", status: "done" });
    await run({ type: "uiReview.delete", projectId, itemId });
    expect(server.store.getSnapshot()).toMatchObject({
      uiReviewItems: [], teamTickets: [{ id: ticketId, status: "done", acceptance: ticket.acceptance }],
    });
  });
});

describe("workflow edits", () => {
  it("keeps separate Chinese names, preserves external changes and rejects stale saves and runs", async () => {
    const dir = temp();
    server = await createFlowServer({ port: 0, dataDir: temp() });
    const run = server.executeCommand;
    const { project, mainWorktree } = await run({ type: "project.import", repoPath: dir });
    const command: Extract<FlowCommand, { type: "workflow.save" }> = {
      type: "workflow.save", projectId: project.id, kind: "json_dag", name: "本地检查",
      nodes: [{ id: "check", title: "检查", kind: "decision_gate", dependsOn: [], config: {}, worktreeStrategy: "inherit" }],
    };
    const { workflow: first } = await run(command);
    expect(first.filePath).toBe(join(dir, ".flow", "workflows", "本地检查.dag.json"));
    const save = { ...command, id: first.id, expectedVersion: first.version };
    const { workflow: second } = await run(save);
    expect(second.filePath).toBe(first.filePath);
    expect(JSON.parse(readFileSync(second.filePath!, "utf8")).version).toBe(2);
    await expect(run(save)).rejects.toThrow(/其他窗口/);
    await expect(run({
      type: "workflow.run.start", workflowId: first.id, worktreeId: mainWorktree.id, expectedVersion: first.version,
    })).rejects.toThrow(/核对最新版本/);
    expect(server.store.getSnapshot().workflowRuns).toHaveLength(0);
    writeFileSync(first.filePath!, "external edits");
    const { workflow: third } = await run({ ...save, expectedVersion: second.version });
    expect(third.filePath).not.toBe(second.filePath);
    const { workflow: duplicate } = await run(command);
    expect(duplicate.filePath).not.toBe(third.filePath);
    expect(readFileSync(first.filePath!, "utf8")).toBe("external edits");
    const other = temp();
    const outside = temp();
    symlinkSync(outside, join(other, ".flow"), "junction");
    const added = await run({ type: "project.import", repoPath: other });
    const { workflow: linked } = await run({ ...command, projectId: added.project.id });
    expect(linked.filePath).toBeUndefined();
    expect(existsSync(join(outside, "workflows"))).toBe(false);
  });
});

describe("workspace editor", () => {
  it("preserves UTF-8, CRLF and version checks without following links", async () => {
    const dir = temp();
    const outside = temp();
    const path = "例子 1.ts";
    writeFileSync(join(dir, path), "你好\r\nworld\r\n");
    const file = await readOrSaveFile(dir, path);
    const updated = await readOrSaveFile(dir, path, { ...file, text: "再见\n" });
    expect(updated.text).toBe("再见\r\n");
    await expect(readOrSaveFile(dir, path, file)).rejects.toThrow(/改动/);
    expect(readFileSync(join(dir, path), "utf8")).toBe("再见\r\n");
    await expect(readOrSaveFile(dir, "../outside")).rejects.toThrow();
    await expect(readOrSaveFile(dir, ".git/config")).rejects.toThrow();
    writeFileSync(join(outside, "test.txt"), "outside");
    symlinkSync(outside, join(dir, "outside"), "junction");
    await expect(createFile(dir, "outside/禁止.md")).rejects.toThrow();
    await expect(createFile(dir, ".git/config")).rejects.toThrow();
    await expect(createFile(dir, path)).rejects.toThrow(/已存在/);
    expect(readFileSync(join(dir, path), "utf8")).toBe("再见\r\n");
    mkdirSync(join(dir, "文档"));
    const created = await createFile(dir, "文档\\空白.md");
    expect(created).toEqual(await readOrSaveFile(dir, "文档/空白.md"));
    await expect(readOrSaveFile(dir, "outside/test.txt")).rejects.toThrow();
    linkSync(join(outside, "test.txt"), join(dir, "hardlink.txt"));
    await expect(readOrSaveFile(dir, "hardlink.txt")).rejects.toThrow();
    writeFileSync(join(dir, "binary"), Buffer.of(1, 0, 2));
    await expect(readOrSaveFile(dir, "binary")).rejects.toThrow();
    writeFileSync(join(dir, "oversize"), Buffer.alloc(1048577));
    await expect(readOrSaveFile(dir, "oversize")).rejects.toThrow();
  });

  it("accepts a single writer when two editors started from the same revision", async () => {
    const dir = temp();
    writeFileSync(join(dir, "edit.md"), "initial");
    const file = await readOrSaveFile(dir, "edit.md");
    const results = await Promise.allSettled(["left", "right"].map(text =>
      readOrSaveFile(dir, "edit.md", { ...file, text })));
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    const conflict = results.find(r => r.status === "rejected");
    expect(conflict?.reason.message).toContain("改动");
    const saved = results.find(r => r.status === "fulfilled");
    expect(await readOrSaveFile(dir, "edit.md")).toEqual(saved?.value);
  });

  it("handles non-ASCII diffs, ignored paths and branch changes with uncommitted work", async () => {
    const dir = temp();
    const path = "代码 样例.txt";
    const git = (...args: string[]) => execFileSync("git", args, {
      cwd: dir, windowsHide: true, stdio: "pipe", encoding: "utf8",
    }).trim();
    git("init", "-b", "main");
    git("config", "user.name", "Flow Test");
    git("config", "user.email", "test@flow.local");
    writeFileSync(join(dir, path), "initial\n");
    writeFileSync(join(dir, ".gitignore"), "ignored.log\n");
    git("add", ".");
    git("commit", "-m", "init");
    git("branch", "feature/test");
    server = await createFlowServer({ port: 0, dataDir: temp() });
    const run = server.executeCommand;
    const { mainWorktree } = await run({ type: "project.import", repoPath: dir });
    const worktreeId = mainWorktree.id;
    const result = await run({ type: "worktree.switchBranch", worktreeId, branch: "feature/test" });
    expect(result.worktree.branch).toBe("feature/test");
    expect(git("branch", "--show-current")).toBe("feature/test");
    writeFileSync(join(dir, "ignored.log"), "needle");
    writeFileSync(join(dir, "新文件.md"), "first\nsecond\n");
    const { file } = await run({ type: "files.read", worktreeId, path });
    await run({ type: "files.save", worktreeId, file: { ...file, text: "needle\n" } });
    const found = await run({ type: "files.search", worktreeId, query: "NEEDLE" });
    expect(found.matches).toEqual([{ path, line: 1, preview: "needle" }]);
    const diff = await server.worktrees.getDiffSnapshot(result.worktree);
    expect(diff.error).toBeUndefined();
    expect(diff.changedFiles).toEqual(expect.arrayContaining([
      { path, status: "M", additions: 1, deletions: 1 },
      { path: "新文件.md", status: "?", additions: 2, deletions: 0 },
    ]));
    expect(diff.unifiedDiff).toContain(" b/" + path);
    await expect(run({ type: "worktree.switchBranch", worktreeId, branch: "main" })).rejects.toThrow(/未提交/);
    expect(git("branch", "--show-current")).toBe("feature/test");
    expect(server.store.getWorktree(worktreeId)?.branch).toBe("feature/test");
    await expect(run({ type: "worktree.switchBranch", worktreeId, branch: "missing" })).rejects.toThrow();
    const url = "http://127.0.0.1:" + server.port + "/api/health";
    expect((await fetch(url, { headers: { Origin: "https://example.invalid" } })).status).toBe(403);
    expect((await fetch(url, { headers: { Origin: "http://localhost:5173" } })).ok).toBe(true);
  });
});

describe("moderated conversations", () => {
  async function setup(dataDir = temp()) {
    const runtime = server = await createFlowServer({ port: 0, dataDir });
    const run = runtime.executeCommand;
    const { mainWorktree, project } = await run({ type: "project.import", repoPath: temp() });
    const { room } = await run({
      type: "team.room.create", name: "方案评审", topic: "验证恢复行为", worktreeId: mainWorktree.id,
      projectId: project.id, moderatorBotId: "bot-coordinator", memberBotIds: ["bot-reviewer", "bot-qa"],
      deliverableKind: "decision_gate", maxRounds: 1,
    });
    const send = (message: string, triggerRounds = true) =>
      run({ type: "team.room.send", roomId: room.id, message, triggerRounds });
    return { runtime, run, roomId: room.id, send, worktreeId: mainWorktree.id };
  }

  it("allows notes without model calls, stops active rounds and resolves a retry gate", async () => {
    const { runtime, run, roomId, send } = await setup();
    const spy = vi.spyOn(MockAgentAdapter.prototype, "runTurn");
    const { messages } = await send("补充材料", false);
    expect(messages.at(-1)?.content).toBe("补充材料");
    expect((await run({ type: "messages.search", query: "补充材" })).matches).toEqual([{
      kind: "room", conversationId: roomId, messageId: messages.at(-1)?.id, preview: "补充材料",
    }]);
    expect(spy).not.toHaveBeenCalled();
    const pending = send("@reviewer 检查");
    await expect(send("重复")).rejects.toThrow(/正在讨论/);
    await expect(run({ type: "team.room.delete", roomId })).rejects.toThrow(/停止/);
    expect((await run({ type: "team.room.stop", roomId })).stopped).toBe(true);
    const interrupted = await pending;
    expect(interrupted.room).toMatchObject({ status: "idle", currentRound: 0 });
    expect(interrupted.messages.at(-1)?.content).toContain("已停止");
    const first = await send("@reviewer 再试");
    expect(first.messages.filter(m => m.senderType === "bot").map(m => m.senderBotId))
      .toEqual(["bot-reviewer", "bot-coordinator"]);
    expect(first.room.status).toBe("escalated_gate");
    await expect(send("还未审批")).rejects.toThrow(/待决/);
    await run({ type: "gate.resolve", gateId: first.room.deliverableGateId!, optionId: "request_another_round" });
    expect(runtime.store.getTeamRoom(roomId)).toMatchObject({ status: "idle", currentRound: 0 });
    const second = await send("@qa 补充测试");
    expect(second.room.deliverableGateId).not.toBe(first.room.deliverableGateId);
    await run({ type: "gate.resolve", gateId: second.room.deliverableGateId!, optionId: "approve_consensus" });
    expect(runtime.store.getTeamRoom(roomId)?.status).toBe("converged");
    expect((await send("@qa 新任务")).room.status).toBe("escalated_gate");
  });

  it("drains room turns on shutdown and repairs interrupted streams on restart", async () => {
    const dataDir = temp();
    const { runtime, run, roomId, send, worktreeId } = await setup(dataDir);
    const { session } = await run({ type: "session.create", worktreeId, providerId: "mock" });
    runtime.store.updateAgentSession(session.id, { status: "running" });
    runtime.store.insertSessionMessage({
      id: "partial", sessionId: session.id, role: "assistant", source: "chat", status: "streaming",
      content: "保留部分结果", toolEvents: [], createdAt: new Date().toISOString(),
    });
    const pending = send("处理中关闭");
    await runtime.close();
    expect((await pending).room.status).toBe("idle");
    server = undefined;
    server = await createFlowServer({ port: 0, dataDir });
    expect(server.store.getAgentSession(session.id)?.status).toBe("idle");
    expect(server.sessions.listMessages(session.id)[0]).toMatchObject({ status: "aborted", content: "保留部分结果" });
    expect(server.store.getTeamRoom(roomId)?.status).toBe("idle");
  });
});

describe("follow-up queue", () => {
  async function setup() {
    const dataDir = temp();
    server = await createFlowServer({ port: 0, dataDir });
    const { mainWorktree } = await server.executeCommand({ type: "project.import", repoPath: temp() });
    const { session: { id: sessionId } } = await server.executeCommand({
      type: "session.create", worktreeId: mainWorktree.id, providerId: "mock",
    });
    const state = () => server!.store.getSnapshot().agentSessions[0];
    const manage = (operation: Extract<FlowCommand, { type: "session.queue" }>["operation"]) =>
      server!.executeCommand({ type: "session.queue", sessionId, operation });
    const send = (prompt: string) => server!.executeCommand({ type: "session.send", sessionId, prompt });
    return { dataDir, sessionId, state, manage, send };
  }

  it("serializes turns, supports editing and reordering, and consumes image attachments once", async () => {
    const { sessionId, state, manage, send } = await setup();
    let release!: () => void;
    const first = new Promise<void>(resolve => { release = resolve; });
    const spy = vi.spyOn(MockAgentAdapter.prototype, "runTurn").mockImplementation(async req => {
      if (req.prompt === "start") await first;
      return { outputText: "ok", exitCode: 0, durationMs: 10, providerSessionId: "one-thread" };
    });
    await send("start");
    await manage({ action: "add", prompt: "after" });
    await manage({ action: "add", prompt: "before", images: [image] });
    await manage({ action: "add", prompt: "discard" });
    const [, second, remove] = state().queue!.items;
    expect(second).toMatchObject({ preview: "before", imageCount: 1 });
    expect(JSON.stringify(server!.store.getSnapshot())).not.toContain(image.base64);
    await manage({ action: "remove", id: remove.id });
    await manage({ action: "up", id: second.id });
    const { prompt } = await manage({ action: "edit", id: second.id });
    expect(prompt).toBe("before");
    await manage({ action: "save", id: second.id, prompt: "edited", original: prompt! });
    await expect(manage({ action: "save", id: second.id, prompt: "oops", original: prompt! })).rejects.toThrow(/更新/);
    release();
    await vi.waitFor(() => expect(state().status).toBe("idle"));
    expect(state().queue?.paused).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    await manage({ action: "resume" });
    await vi.waitFor(() => {
      expect(state().status).toBe("idle");
      expect(state().queue).toBeUndefined();
    });
    expect(spy.mock.calls.map(([req]) => req.prompt)).toEqual(["start", "edited", "after"]);
    expect(spy.mock.calls[1][0]).toMatchObject({ providerSessionId: "one-thread", images: [image] });
    const sent = server!.store.listSessionMessages(sessionId).find(m => m.content === "edited")!;
    expect(server!.store.getMessageImages(sent.id)).toEqual([image]);
    await expect(manage({ action: "resume" })).rejects.toThrow(/没有待发/);
  });

  it("pauses after stop, error and restart, never sends on startup, and cascades deleted conversations", async () => {
    const { dataDir, sessionId, state, manage, send } = await setup();
    const spy = vi.spyOn(MockAgentAdapter.prototype, "runTurn")
      .mockImplementationOnce((_req, _onEvent, signal) => new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("stop")));
      }))
      .mockRejectedValueOnce(new Error("offline"));
    await send("start");
    await manage({ action: "add", prompt: "first" });
    await manage({ action: "add", prompt: "second" });
    expect(state().queue?.paused).toBe(false);
    await server!.executeCommand({ type: "session.abort", sessionId });
    await vi.waitFor(() => expect(state().status).toBe("idle"));
    expect(state().queue?.paused).toBe(true);
    await manage({ action: "resume" });
    await vi.waitFor(() => expect(state().status).toBe("error"));
    expect(state().queue?.paused).toBe(true);
    expect(state().queue?.items[0].preview).toBe("second");
    await server!.close();
    server = await createFlowServer({ port: 0, dataDir });
    expect(state().queue).toMatchObject({ paused: true, items: [{ preview: "second" }] });
    expect(spy).toHaveBeenCalledTimes(2);
    await server.executeCommand({ type: "session.delete", sessionId });
    expect(server.store.db.prepare("SELECT count(*) AS total FROM queued_prompts").get()?.total).toBe(0);
  });
});

describe("project memory and ticket assignments", () => {
  it("keeps normalized rules across restart and reimport, and clears them for the next chat turn", async () => {
    const dataDir = temp();
    const repoPath = temp();
    server = await createFlowServer({ port: 0, dataDir });
    const { project } = await server.executeCommand({ type: "project.import", repoPath });
    const projectId = project.id;
    await server.executeCommand({
      type: "project.update", projectId, memoryRules: [" Use cents. ", "", "Use cents.", "Keep UTC."],
    });
    await server.close();
    server = await createFlowServer({ port: 0, dataDir });
    const run = server.executeCommand;
    const reimported = await run({ type: "project.import", repoPath });
    expect(reimported.project).toMatchObject({ id: projectId, memoryRules: ["Use cents.", "Keep UTC."] });

    const { session } = await run({
      type: "session.create", worktreeId: reimported.mainWorktree.id, providerId: "mock", surface: "chat",
    });
    const turn = vi.spyOn(MockAgentAdapter.prototype, "runTurn").mockResolvedValue({
      outputText: "ok", exitCode: 0, durationMs: 1,
    });
    await run({ type: "session.send", sessionId: session.id, prompt: "Plan" });
    expect(turn.mock.calls[0][0].systemPrompt).toContain("Use cents.");
    expect(turn.mock.calls[0][0].systemPrompt).toContain("Keep UTC.");
    await server.sessions.waitForTurnIdle(session.id);
    await run({ type: "project.update", projectId, memoryRules: [] });
    await run({ type: "session.send", sessionId: session.id, prompt: "Revise" });
    expect(turn.mock.calls[1][0].systemPrompt ?? "").not.toContain("Use cents.");
  });

  it("recovers the local assignment when a published ticket lacks it and applies it to the claimed turn", async () => {
    vi.spyOn(cliHealth, "detectInstalledAgentClis").mockResolvedValue([{
      providerId: "codex", displayName: "Codex", installed: true, supportsStructuredChat: true,
      supportsInteractiveCli: false, supportsSessionResume: true,
    }]);
    const turn = vi.spyOn(CodexCliAdapter.prototype, "runTurn").mockResolvedValue({
      outputText: "ok", exitCode: 0, durationMs: 1,
    });
    server = await createFlowServer({ port: 0, dataDir: temp() });
    const run = server.executeCommand;
    const { project } = await run({ type: "project.import", repoPath: temp() });
    const projectId = project.id;
    await run({ type: "project.update", projectId, memoryRules: ["Use cents.", "Keep UTC."] });
    const { bot } = await run({
      type: "bot.save", name: "Check", role: "custom", providerId: "codex", policy: "plan_readonly",
      systemPrompt: "Check totals.", memoryRules: ["Use cents."],
    });
    const agentSpec = { providerId: "codex", model: "test-model", effort: "high", fast: true, botId: bot.id } as const;
    const { epic, tickets: [ticket] } = await run({
      type: "ticket.split.publish", projectId, epicTitle: "Invoices", epicSummary: "Check invoice totals",
      tickets: [{ tempKey: "T1", title: "Check tax", priority: "P0", useCase: "Review tax",
        dependsOn: [], acceptance: ["Totals match"], agentSpec }],
    });
    expect(ticket.agentSpec).toEqual(agentSpec);
    // Simulate a ticket source that does not round-trip the local assignment.
    vi.spyOn(GitTicketRepository.prototype, "load").mockResolvedValueOnce({
      epics: [epic], tickets: [{ ...ticket, agentSpec: undefined }],
    });
    const { session } = await run({ type: "ticket.claim", projectId, ticketId: ticket.id });
    expect(session).toMatchObject(agentSpec);
    await run({ type: "session.send", sessionId: session!.id, prompt: "Start" });
    const request = turn.mock.calls[0][0];
    expect(request).toMatchObject({ model: agentSpec.model, effort: "high", fast: true, policy: "plan_readonly" });
    expect(request.systemPrompt).toContain("Check totals.");
    expect(request.systemPrompt).toContain("Keep UTC.");
    expect(request.systemPrompt?.match(/Use cents\./g)).toHaveLength(1);
  });
});

describe("chat attachments", () => {
  it("keeps images out of snapshots, applies the selected bot, persists and cascades on deletion", async () => {
    const dataDir = temp();
    const runtime = server = await createFlowServer({ port: 0, dataDir });
    const { executeCommand: run } = runtime;
    const { mainWorktree, project } = await run({ type: "project.import", repoPath: temp() });
    const { bot } = await run({
      type: "bot.save", name: "Check", role: "custom", providerId: "mock", policy: "plan_readonly",
      systemPrompt: "Review carefully.", memoryRules: ["Be concise."],
    });
    const { session } = await run({
      type: "session.create", worktreeId: mainWorktree.id, providerId: "mock", botId: bot.id,
    });
    const sessionId = session.id;
    expect(session.policy).toBe("plan_readonly");
    const spy = vi.spyOn(MockAgentAdapter.prototype, "runTurn");
    const { userMessage } = await run({ type: "session.send", sessionId, prompt: "Inspect this.", images: [image] });
    expect(spy.mock.calls[0][0]).toMatchObject({
      systemPrompt: "Review carefully.\nBe concise.", images: [image], policy: "plan_readonly",
    });
    await expect(run({ type: "project.remove", projectId: project.id })).rejects.toThrow(/正在进行/);
    await expect(run({ type: "session.update", sessionId, model: "other" })).rejects.toThrow();
    await vi.waitFor(() => expect(runtime.store.getAgentSession(sessionId)?.status).toBe("idle"), { timeout: 4000 });
    await expect(run({ type: "session.update", sessionId, policy: "worktree_write" })).rejects.toThrow(/权限上限/);
    await run({ ...bot, type: "bot.save", policy: "worktree_write" });
    await run({ type: "session.update", sessionId, title: "审查", model: "local-test", policy: "worktree_write" });
    expect(JSON.stringify(runtime.store.getSnapshot())).not.toContain(image.base64);
    expect(runtime.sessions.listMessages(sessionId)[0].imageCount).toBe(1);
    expect(runtime.store.searchMessages("INSPECT")[0]?.kind).toBe("session");
    expect(runtime.store.searchMessages("%_")).toHaveLength(0);
    expect(runtime.store.searchMessages("  ")).toHaveLength(0);
    await runtime.close();
    server = await createFlowServer({ port: 0, dataDir });
    expect(server.store.getAgentSession(sessionId)).toMatchObject({
      title: "审查", model: "local-test", policy: "worktree_write", botId: bot.id,
    });
    const getImages = { type: "session.images", messageId: userMessage.id } as const;
    expect((await server.executeCommand(getImages)).images).toEqual([image]);
    await server.executeCommand({ type: "session.delete", sessionId });
    expect(server.store.searchMessages("inspect")).toHaveLength(0);
    expect((await server.executeCommand(getImages)).images).toEqual([]);
  });

  it("validates the bytes and removes temporary CLI inputs when a turn fails", async () => {
    expect(() => validateImages([{ ...image, mime: "image/jpeg" }])).toThrow();
    expect(() => validateImages(Array(5).fill(image))).toThrow();
    validateImages([image]);
    let temporary = "";
    await expect(withImagePaths([{ ...image, name: "../outside.png" }], async paths => {
      temporary = paths[0];
      expect(temporary).not.toContain("outside.png");
      expect(readFileSync(temporary).toString("base64")).toBe(image.base64);
      throw new Error("interrupted");
    })).rejects.toThrow("interrupted");
    expect(temporary).toBeTruthy();
    expect(existsSync(temporary)).toBe(false);
  });
});

describe("local CLI integration", () => {
  it("recovers only exact legacy replies and imports phased Codex messages once", async () => {
    const home = temp(), cwd = temp();
    vi.stubEnv("CODEX_HOME", home);
    mkdirSync(join(home, "sessions"));
    const transcriptPath = join(home, "sessions", "rollout-demo-thread.jsonl");
    const runtime = server = await createFlowServer({ port: 0, dataDir: temp() });
    const { mainWorktree } = await runtime.executeCommand({ type: "project.import", repoPath: cwd });
    const { session } = await runtime.executeCommand({
      type: "session.create", worktreeId: mainWorktree.id, providerId: "codex",
    });
    runtime.store.updateAgentSession(session.id, { providerSessionId: "demo-thread", transcriptPath });
    for (const [id, content] of [["old", "准备\n完成"], ["unmatched", "准备\n其他"]]) {
      runtime.store.insertSessionMessage({
        id, sessionId: session.id, status: "completed", role: "assistant", source: "chat", content,
        toolEvents: [], createdAt: new Date().toISOString(),
      });
    }
    writeFileSync(transcriptPath, [
      { type: "session_meta", payload: { id: "demo-thread", cwd } },
      ...["准备", "完成", "核对", "结果"].map((text, i) => ({ type: "response_item", payload: {
        type: "message", role: "assistant", phase: i % 2 ? "final_answer" : "commentary", content: [{ text }],
      } })),
    ].map(row => JSON.stringify(row)).join("\n"));
    const [old, untouched] = runtime.sessions.listMessages(session.id);
    expect(old.replyParts?.map(p => p.offset)).toEqual([0, 2]);
    expect(untouched.replyParts).toBeUndefined();
    const first = runtime.sessions.syncTranscriptFromDisk(session.id);
    expect(first.importedCount).toBe(1);
    expect(first.messages.at(-1)?.content).toBe("核对\n结果");
    expect(first.messages.at(-1)?.replyParts?.map(p => p.phase)).toEqual(["commentary", "final_answer"]);
    expect(runtime.sessions.syncTranscriptFromDisk(session.id).importedCount).toBe(0);
    expect(runtime.store.listSessionMessages(session.id)[0].replyParts).toEqual(old.replyParts);
  });

  it("imports repeated CLI prompts exactly once each, without launcher metadata or prior chat echoes", async () => {
    const home = temp();
    vi.stubEnv("CODEX_HOME", home);
    const dir = join(home, "sessions");
    mkdirSync(dir);
    const cwd = temp();
    const runtime = server = await createFlowServer({ port: 0, dataDir: temp() });
    const { mainWorktree } = await runtime.executeCommand({ type: "project.import", repoPath: cwd });
    const { session } = await runtime.executeCommand({
      type: "session.create", worktreeId: mainWorktree.id, providerId: "codex",
    });
    runtime.store.updateAgentSession(session.id, { providerSessionId: "demo-thread" });
    runtime.store.insertSessionMessage({
      id: "original", sessionId: session.id, status: "completed", role: "user", source: "chat", content: "继续",
      toolEvents: [], createdAt: new Date().toISOString(),
    });
    const contents = [
      "<environment_context>internal</environment_context>",
      "# AGENTS.md instructions for D:/Test\n\n<INSTRUCTIONS>internal</INSTRUCTIONS>", "继续", "继续", "继续",
    ];
    writeFileSync(join(dir, "rollout-demo-thread.jsonl"), [
      { type: "session_meta", payload: { id: "demo-thread", cwd } },
      ...contents.map(text => ({ type: "response_item", payload: { type: "message", role: "user", content: [{ text }] } })),
    ].map(row => JSON.stringify(row)).join("\n"));
    const first = runtime.sessions.syncTranscriptFromDisk(session.id);
    expect(first.importedCount).toBe(2);
    expect(first.messages.map(m => m.content)).toEqual(["继续", "继续", "继续"]);
    expect(runtime.sessions.syncTranscriptFromDisk(session.id).importedCount).toBe(0);
  });

  it("only exposes model labels and supported settings", async () => {
    const home = temp();
    writeFileSync(join(home, "config.toml"), 'model = "local"\nmodel_reasoning_effort = "high"\n[projects.demo]\nmodel = "other"');
    writeFileSync(join(home, "models_cache.json"), JSON.stringify({ models: [
      { slug: "local", display_name: "Local", visibility: "list", base_instructions: "not for UI",
        supported_reasoning_levels: [{ effort: "high", description: "private" }] },
      { slug: "hidden", visibility: "hide" },
    ] }));
    expect(await cliHealth.readCodexModels(home)).toEqual({
      defaultModel: "local", defaultEffort: "high", models: [{ id: "local", label: "Local", efforts: ["high"] }],
    });
  });
  it("only adopts a fresh, unambiguous Codex log for the current checkout", () => {
    const cwd = temp();
    const home = temp();
    const dir = join(home, "sessions");
    mkdirSync(dir);
    vi.stubEnv("CODEX_HOME", home);
    const create = (id: string, path: string) => writeFileSync(join(dir, id + ".jsonl"), [
      { type: "session_meta", payload: { id, cwd: path } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ text: "test " + id }] } },
    ].map(row => JSON.stringify(row)).join("\n"));
    const resolver = new TranscriptResolver(home);
    const opts = { providerId: "codex" as const, cwd, cliStartedAt: new Date().toISOString() };
    create("unrelated", temp());
    expect(resolver.resolveAndParse(opts)).toBeNull();
    create("local", cwd);
    expect(resolver.resolveAndParse({ cwd, providerId: "codex" })).toBeNull();
    expect(resolver.resolveAndParse(opts)?.providerSessionId).toBe("local");
    create("another", cwd);
    expect(resolver.resolveAndParse(opts)).toBeNull();
    expect(resolver.resolveAndParse({ ...opts, providerSessionId: "local" })?.turns[0].content).toBe("test local");
  });
});
