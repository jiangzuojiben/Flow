import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import type { ChatImage, UiReviewItemRecord, WsServerMessage } from "@flow/shared";
import { createFlowServer, type FlowServerHandle } from "./server.js";
import { autoCaptureTicketVisualReview } from "./uiReview/artifacts.js";
import { ensureVisualReviewGitExclude } from "./tickets/ticketService.js";

const png: ChatImage = {
  mime: "image/png", name: "截图.png",
  base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a+QAAAAASUVORK5CYII=",
};
const webp: ChatImage = {
  mime: "image/webp", name: "修改后.webp",
  base64: "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA",
};
const jpegBytes = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);
const jpeg: ChatImage = {
  mime: "image/jpeg", name: "渲染帧.jpg",
  base64: jpegBytes.toString("base64"),
};
const draft = { type: "uiReview.create", title: "搜索高亮", before: png, after: webp } as const;

describe("local UI reviews", () => {
  let root: string;
  let server: FlowServerHandle;
  let projectId: string;
  const start = () => createFlowServer({ dataDir: join(root, "data"), port: 0 });
  const addProject = async () => (await server.executeCommand({
    type: "project.import", repoPath: mkdtempSync(join(root, "project-")),
  })).project.id;
  const items = () => server.store.getSnapshot().uiReviewItems;
  const read = (item: UiReviewItemRecord, imageId: string) => server.executeCommand({
    type: "uiReview.image.read", projectId: item.projectId, itemId: item.id, ticketId: item.ticketId, imageId,
  });

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "flow-ui-review-"));
    server = await start();
    projectId = await addProject();
  });
  afterEach(async () => {
    await server?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  });

  it("broadcasts metadata, persists the decision and images, and invalidates a replaced image", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    const next = async (): Promise<WsServerMessage> => JSON.parse(String((await once(ws, "message"))[0]));
    expect(await next()).toMatchObject({ kind: "state.snapshot", snapshot: { uiReviewItems: [] } });
    const created = next();
    const { item } = await server.executeCommand({ ...draft, projectId, title: " 搜索高亮 " });
    const itemId = item.id;
    expect(item).toMatchObject({ projectId, kind: "compare", title: draft.title, decision: "pending", isDemo: false });
    expect(item.before).toBeDefined();
    expect(item.after).toBeDefined();
    expect(item.frames).toHaveLength(2);
    const message = await created;
    expect(message).toMatchObject({ kind: "domain.event", event: { type: "uiReview.created", entityId: itemId },
      snapshot: { uiReviewItems: [{ id: itemId, kind: "compare", before: { id: item.before!.id } }] } });
    expect(JSON.stringify(message)).not.toContain(png.base64);
    expect(JSON.stringify(message)).not.toContain(webp.base64);
    ws.close();

    const { item: decided } = await server.executeCommand({
      type: "uiReview.decide", projectId, itemId, decision: "changes_requested", note: " 保持整词 ",
    });
    expect(decided).toMatchObject({ decisionNote: "保持整词", decidedAt: expect.any(String) });
    await server.close();
    server = await start();
    expect(items()).toEqual([decided]);
    expect(await read(item, item.before!.id)).toEqual({ image: png });
    expect(await read(item, item.after!.id)).toEqual({ image: webp });

    const run = server.executeCommand;
    const events: string[] = [];
    server.store.subscribe(event => events.push(event.type));
    const { item: renamed } = await run({ type: "uiReview.update", projectId, itemId, title: "改名" });
    expect(renamed).toMatchObject({ title: "改名", decision: "changes_requested", decisionNote: "保持整词" });
    const { item: changed } = await run({ type: "uiReview.update", projectId, itemId, after: png });
    expect(changed).toMatchObject({ before: item.before, decision: "pending" });
    expect(changed.decidedAt).toBeUndefined();
    expect(changed.decisionNote).toBeUndefined();
    expect(changed.after!.id).not.toBe(item.after!.id);
    await expect(read(item, item.after!.id)).rejects.toThrow(/图片/);
    expect(await read(changed, changed.after!.id)).toEqual({ image: png });
    await run({ type: "uiReview.decide", projectId, itemId, decision: "approved" });
    expect(await run({ type: "uiReview.delete", projectId, itemId })).toEqual({ deletedId: itemId });
    expect(items()).toEqual([]);
    await expect(read(item, item.before!.id)).rejects.toThrow(/图片/);
    expect(events).toEqual(["uiReview.updated", "uiReview.updated", "uiReview.decided", "uiReview.deleted"]);
    expect(server.store.db.prepare("SELECT 1 FROM ui_review_images").get()).toBeUndefined();
  });

  it("checks project, item, current ticket and image together, and detaches deleted tickets", async () => {
    const run = server.executeCommand;
    const other = await addProject();
    const { ticket } = await run({ type: "ticket.create", projectId, title: "搜索", priority: "P1",
      useCase: "高亮", acceptance: ["整词换行"] });
    const ticketId = ticket.id;
    await expect(run({ ...draft, projectId: other, ticketId })).rejects.toThrow(/单子/);
    const { item } = await run({ ...draft, projectId, ticketId });
    const { item: second } = await run({ ...draft, projectId, ticketId });
    const itemId = item.id;
    expect(await read(item, item.before!.id)).toEqual({ image: png });
    await expect(read({ ...item, projectId: other }, item.before!.id)).rejects.toThrow(/图片/);
    await expect(read({ ...item, ticketId: undefined }, item.before!.id)).rejects.toThrow(/图片/);
    await expect(read({ ...item, ticketId: "wrong" }, item.before!.id)).rejects.toThrow(/图片/);
    await expect(read(second, item.before!.id)).rejects.toThrow(/图片/);
    await expect(run({ type: "uiReview.update", projectId, itemId, ticketId: "missing" })).rejects.toThrow(/单子/);
    await expect(run({ type: "uiReview.update", projectId: other, itemId, title: "改名" })).rejects.toThrow();
    await expect(run({ type: "uiReview.decide", projectId: other, itemId, decision: "approved" })).rejects.toThrow();
    await expect(run({ type: "uiReview.delete", projectId: other, itemId })).rejects.toThrow();
    expect(items()).toContainEqual(item);
    await run({ type: "ticket.delete", projectId, ticketId });
    expect(items().every(r => !r.ticketId)).toBe(true);
    await expect(read(item, item.before!.id)).rejects.toThrow(/图片/);
    const { tempTicket } = await run({ type: "ticket.temp.create", projectId, title: "搜索", summary: "换行" });
    const { item: linked } = await run({ type: "uiReview.update", projectId, itemId, ticketId: tempTicket.id });
    expect(linked.ticketId).toBe(tempTicket.id);
    expect(await read(linked, item.before!.id)).toEqual({ image: png });
    await run({ type: "uiReview.update", projectId, itemId, ticketId: null });
    expect(items().find(r => r.id === itemId)?.ticketId).toBeUndefined();
    await run({ type: "project.remove", projectId });
    expect(items()).toEqual([]);
    expect(server.store.db.prepare("SELECT 1 FROM ui_review_images").get()).toBeUndefined();
  });

  it("rejects invalid inputs without changing the pair, logging data or publishing a partial write", async () => {
    const run = server.executeCommand;
    const { item } = await run({ ...draft, projectId });
    const itemId = item.id;
    const initial = server.store.getSnapshot().recentEvents;
    const events: string[] = [];
    server.store.subscribe(event => events.push(event.type));
    await expect(run({ ...draft, projectId: "unknown" })).rejects.toThrow(/项目/);
    await expect(run({ ...draft, projectId, title: " " })).rejects.toThrow(/标题/);
    await expect(run({ ...draft, projectId, before: { ...png, mime: "image/jpeg" } })).rejects.toThrow(/格式/);
    await expect(run({ ...draft, projectId, before: { ...png, mime: "image/svg+xml" as never } })).rejects.toThrow(/PNG/);
    await expect(run({ type: "uiReview.decide", projectId, itemId, decision: "bogus" as never })).rejects.toThrow(/决定/);
    const update = { type: "uiReview.update", projectId, itemId } as const;
    await expect(run({ ...update, before: webp, after: { ...png, name: " " } })).rejects.toThrow(/图片/);
    const bytes = Buffer.alloc(6 * 1024 * 1024);
    bytes.write(png.base64, "base64");
    await expect(run({ ...update, after: { ...png, base64: bytes.toString("base64") } })).rejects.toThrow(/6 MB/);
    expect(events).toEqual([]);
    expect(items()).toEqual([item]);
    expect(await read(item, item.before!.id)).toEqual({ image: png });
    expect(server.store.getSnapshot().recentEvents).toEqual(initial);
  });

  it("keeps local reviews when switching ticket pools and never relinks a reused short ID", async () => {
    const run = server.executeCommand;
    const { ticket } = await run({ type: "ticket.create", projectId, title: "搜索", priority: "P1",
      useCase: "高亮", acceptance: ["整词换行"] });
    const { tempTicket } = await run({ type: "ticket.temp.create", projectId, title: "搜索", summary: "换行" });
    const { item } = await run({ ...draft, projectId, ticketId: ticket.id });
    const { item: local } = await run({ ...draft, projectId, ticketId: tempTicket.id });
    server.store.setHubConfig({ serverUrl: "https://hub.invalid", hubName: "test", token: "",
      self: { id: "test", handle: "test", name: "test", lastSeenAt: ticket.createdAt } });
    server.store.replaceTickets(projectId, [], [{ ...ticket, title: "同号新单" }], "ticket.synced");
    expect(items().find(r => r.id === item.id)?.ticketId).toBeUndefined();
    await expect(read(item, item.before!.id)).rejects.toThrow(/图片/);
    expect(items()).toContainEqual(local);
    await run({ type: "ticket.temp.delete", projectId, tempTicketId: tempTicket.id });
    expect(items()).toHaveLength(2);
    expect(items().every(r => !r.ticketId)).toBe(true);
  });

  it("resets three offline comparisons in one snapshot without touching user items or other projects", async () => {
    const run = server.executeCommand;
    const { item } = await run({ ...draft, projectId });
    const other = await run({ type: "uiReview.seedDemo", projectId: await addProject() });
    const seed = { type: "uiReview.seedDemo", projectId } as const;
    const first = await run(seed);
    expect(first.items.length).toBeGreaterThanOrEqual(3);
    expect(first.items.some(r => r.title.includes("220px") && r.title.includes("高亮换行"))).toBe(true);
    for (const example of first.items) {
      const { image: before } = await read(example, example.before!.id);
      const { image: after } = await read(example, example.after!.id);
      expect(before.base64).not.toEqual(after.base64);
      for (const image of [before, after]) {
        expect(image.mime).toBe("image/png");
        expect(Buffer.from(image.base64, "base64").subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      }
    }
    await run({ type: "uiReview.decide", projectId, itemId: first.items[0].id, decision: "rejected" });
    await run({ type: "uiReview.delete", projectId, itemId: first.items[1].id });
    const snapshots: UiReviewItemRecord[][] = [];
    server.store.subscribe((_, snapshot) => snapshots.push(snapshot.uiReviewItems));
    const reset = await run(seed);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toHaveLength(other.items.length + reset.items.length + 1);
    expect(snapshots[0]).toEqual(expect.arrayContaining([item, ...other.items, ...reset.items]));
    expect(snapshots[0].filter(r => r.projectId === projectId && r.isDemo)).toEqual(reset.items);
    expect(reset.items.map(r => r.title)).toEqual(first.items.map(r => r.title));
    expect(reset.items.every(r => r.isDemo && r.decision === "pending")).toBe(true);
    await expect(read(first.items[0], first.items[0].before!.id)).rejects.toThrow(/图片/);
  });

  it("supports gallery CRUD, multi-frame reads, single-frame add/edit/remove/reorder, and persistence", async () => {
    const run = server.executeCommand;
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    const next = async (): Promise<WsServerMessage> => JSON.parse(String((await once(ws, "message"))[0]));
    await next(); // initial snapshot
    const createdEvent = next();

    const { item } = await run({
      type: "uiReview.create",
      projectId,
      kind: "gallery",
      title: "  多帧渲染验收  ",
      description: "检查三态渲染帧",
      frames: [
        { image: png, label: "初始态", sourcePath: "shots\\01-init.png" },
        { image: webp, label: "交互态", sourcePath: "shots/02-hover.webp" },
      ],
    });
    expect(item).toMatchObject({
      projectId,
      kind: "gallery",
      title: "多帧渲染验收",
      description: "检查三态渲染帧",
      decision: "pending",
      isDemo: false,
    });
    expect(item.before).toBeUndefined();
    expect(item.after).toBeUndefined();
    expect(item.frames).toHaveLength(2);
    expect(item.frames[0]).toMatchObject({ label: "初始态", sourcePath: "shots/01-init.png", mime: "image/png" });
    expect(item.frames[1]).toMatchObject({ label: "交互态", sourcePath: "shots/02-hover.webp", mime: "image/webp" });

    // WS snapshot never leaks base64 blobs
    const wsMsg = await createdEvent;
    expect(wsMsg).toMatchObject({ kind: "domain.event", event: { type: "uiReview.created", entityId: item.id } });
    expect(JSON.stringify(wsMsg)).not.toContain(png.base64);
    expect(JSON.stringify(wsMsg)).not.toContain(webp.base64);
    ws.close();

    // Single-frame read & multi-frame read (explicit subset and all frames)
    expect(await read(item, item.frames[0].id)).toEqual({ image: png });
    const allRead = await run({ type: "uiReview.image.read", projectId, itemId: item.id });
    expect(allRead.image).toEqual(png);
    expect(allRead.images).toEqual([
      { id: item.frames[0].id, label: "初始态", sourcePath: "shots/01-init.png", image: png },
      { id: item.frames[1].id, label: "交互态", sourcePath: "shots/02-hover.webp", image: webp },
    ]);
    const reversedRead = await run({
      type: "uiReview.image.read", projectId, itemId: item.id,
      imageIds: [item.frames[1].id, item.frames[0].id],
    });
    expect(reversedRead.images?.map(f => f.id)).toEqual([item.frames[1].id, item.frames[0].id]);
    await expect(run({
      type: "uiReview.image.read", projectId, itemId: item.id, imageIds: [item.frames[0].id, "missing-id"],
    })).rejects.toThrow(/图片/);
    await expect(run({
      type: "uiReview.image.read", projectId, itemId: item.id, imageId: item.frames[0].id, imageIds: [item.frames[0].id],
    })).rejects.toThrow(/imageId/);

    // Approve first so we can verify metadata-only edit preserves decision while image change resets it
    await run({ type: "uiReview.decide", projectId, itemId: item.id, decision: "approved", note: "效果达标" });

    // Metadata-only frame patch keeps frame ID and preserves decision
    const { item: relabeled } = await run({
      type: "uiReview.update",
      projectId,
      itemId: item.id,
      updateFrames: [{ frameId: item.frames[0].id, label: "首屏默认态", sourcePath: null }],
    });
    expect(relabeled.decision).toBe("approved");
    expect(relabeled.decisionNote).toBe("效果达标");
    expect(relabeled.frames[0].id).toBe(item.frames[0].id);
    expect(relabeled.frames[0].label).toBe("首屏默认态");
    expect(relabeled.frames[0].sourcePath).toBeUndefined();

    // Add a third frame (resets decision to pending)
    const { item: appended } = await run({
      type: "uiReview.update",
      projectId,
      itemId: item.id,
      addFrames: [{ image: jpeg, label: "结算弹窗", sourcePath: "shots/03-modal.jpg" }],
    });
    expect(appended.decision).toBe("pending");
    expect(appended.decisionNote).toBeUndefined();
    expect(appended.frames).toHaveLength(3);
    expect(appended.frames[2]).toMatchObject({ label: "结算弹窗", sourcePath: "shots/03-modal.jpg", mime: "image/jpeg" });

    // Replace second frame's image -> generates new ID, invalidates old ID
    const oldSecondId = appended.frames[1].id;
    const { item: replacedFrame } = await run({
      type: "uiReview.update",
      projectId,
      itemId: item.id,
      updateFrames: [{ frameId: oldSecondId, label: "交互态 v2", image: png }],
    });
    expect(replacedFrame.frames[1].id).not.toBe(oldSecondId);
    expect(replacedFrame.frames[1].label).toBe("交互态 v2");
    await expect(read(replacedFrame, oldSecondId)).rejects.toThrow(/图片/);
    expect(await read(replacedFrame, replacedFrame.frames[1].id)).toEqual({ image: png });

    // Reorder frames
    const reorderedIds = [replacedFrame.frames[2].id, replacedFrame.frames[0].id, replacedFrame.frames[1].id];
    const { item: reordered } = await run({
      type: "uiReview.update",
      projectId,
      itemId: item.id,
      frameOrder: reorderedIds,
    });
    expect(reordered.frames.map(f => f.id)).toEqual(reorderedIds);

    // Remove two frames (leaving 1), then reject removing the last remaining frame
    const { item: pruned } = await run({
      type: "uiReview.update",
      projectId,
      itemId: item.id,
      removeFrameIds: [reorderedIds[1], reorderedIds[2]],
    });
    expect(pruned.frames.map(f => f.id)).toEqual([reorderedIds[0]]);
    await expect(read(pruned, reorderedIds[1])).rejects.toThrow(/图片/);
    await expect(run({
      type: "uiReview.update", projectId, itemId: item.id, removeFrameIds: [reorderedIds[0]],
    })).rejects.toThrow(/至少/);

    // Reject cross-kind updates
    await expect(run({ type: "uiReview.update", projectId, itemId: item.id, before: png })).rejects.toThrow(/画廊/);
    const { item: compareItem } = await run({ ...draft, projectId });
    await expect(run({
      type: "uiReview.update", projectId, itemId: compareItem.id, addFrames: [{ image: png }],
    })).rejects.toThrow(/对比/);

    // Full frames replace + restart persistence
    const { item: fullReplaced } = await run({
      type: "uiReview.update",
      projectId,
      itemId: item.id,
      frames: [{ image: webp, label: "最终定稿" }],
    });
    expect(fullReplaced.frames).toHaveLength(1);
    expect(fullReplaced.frames[0].id).not.toBe(reorderedIds[0]);
    await server.close();
    server = await start();
    const persisted = items().find(r => r.id === item.id);
    expect(persisted).toEqual(fullReplaced);
    expect(await read(persisted!, persisted!.frames[0].id)).toEqual({ image: webp });

    await server.executeCommand({ type: "uiReview.delete", projectId, itemId: item.id });
    await expect(read(persisted!, persisted!.frames[0].id)).rejects.toThrow(/图片/);
  });

  it("migrates legacy Before/After SQLite tables without data loss and supports new gallery items", async () => {
    const legacyDir = mkdtempSync(join(root, "legacy-data-"));
    const legacyDbPath = join(legacyDir, "state.sqlite");
    const legacyRepo = mkdtempSync(join(root, "legacy-repo-"));
    const now = "2026-01-01T00:00:00.000Z";
    const legacyDb = new DatabaseSync(legacyDbPath);
    legacyDb.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        repo_path TEXT NOT NULL UNIQUE,
        default_branch TEXT NOT NULL,
        is_git_repo INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE ui_review_items (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        ticket_id TEXT,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        decision TEXT NOT NULL DEFAULT 'pending',
        decision_note TEXT,
        decided_at TEXT,
        is_demo INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE ui_review_images (
        item_id TEXT NOT NULL REFERENCES ui_review_items(id) ON DELETE CASCADE,
        side TEXT NOT NULL CHECK (side IN ('before', 'after')),
        id TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        mime TEXT NOT NULL,
        data BLOB NOT NULL,
        PRIMARY KEY (item_id, side)
      );
    `);
    legacyDb.prepare("INSERT INTO projects VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("proj-legacy", "legacy", legacyRepo, "main", 0, now, now);
    legacyDb.prepare("INSERT INTO ui_review_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run("item-legacy", "proj-legacy", null, "旧版对比项", "历史数据", "approved", "通过", now, 0, now, now);
    legacyDb.prepare("INSERT INTO ui_review_images VALUES (?, ?, ?, ?, ?, ?)")
      .run("item-legacy", "before", "img-before-old", png.name, png.mime, Buffer.from(png.base64, "base64"));
    legacyDb.prepare("INSERT INTO ui_review_images VALUES (?, ?, ?, ?, ?, ?)")
      .run("item-legacy", "after", "img-after-old", webp.name, webp.mime, Buffer.from(webp.base64, "base64"));
    legacyDb.close();

    const migrated = await createFlowServer({ dataDir: legacyDir, port: 0 });
    try {
      const legacyItems = migrated.store.getSnapshot().uiReviewItems;
      expect(legacyItems).toHaveLength(1);
      expect(legacyItems[0]).toMatchObject({
        id: "item-legacy",
        projectId: "proj-legacy",
        kind: "compare",
        title: "旧版对比项",
        decision: "approved",
        decisionNote: "通过",
        before: { id: "img-before-old", name: png.name, mime: png.mime },
        after: { id: "img-after-old", name: webp.name, mime: webp.mime },
      });
      expect(legacyItems[0].frames).toMatchObject([
        { id: "img-before-old", label: "Before", name: png.name },
        { id: "img-after-old", label: "After", name: webp.name },
      ]);
      expect(await migrated.executeCommand({
        type: "uiReview.image.read", projectId: "proj-legacy", itemId: "item-legacy", imageId: "img-before-old",
      })).toEqual({ image: png });
      expect(await migrated.executeCommand({
        type: "uiReview.image.read", projectId: "proj-legacy", itemId: "item-legacy", imageId: "img-after-old",
      })).toEqual({ image: webp });

      // Can now also insert multi-frame gallery items in the migrated DB
      const { item: gallery } = await migrated.executeCommand({
        type: "uiReview.create",
        projectId: "proj-legacy",
        kind: "gallery",
        title: "迁移后新建画廊",
        frames: [{ image: png, label: "帧 1" }, { image: jpeg, label: "帧 2" }],
      });
      expect(gallery.kind).toBe("gallery");
      expect(gallery.frames).toHaveLength(2);
    } finally {
      await migrated.close();
    }
  });

  it("scans workspace and session visual artifacts and captures them into new or existing ticket reviews", async () => {
    const run = server.executeCommand;
    const repoPath = mkdtempSync(join(root, "capture-repo-"));
    const imported = await run({ type: "project.import", repoPath });
    const pid = imported.project.id;
    const wtId = imported.mainWorktree.id;

    // Prepare workspace files
    mkdirSync(join(repoPath, "screenshots"), { recursive: true });
    mkdirSync(join(repoPath, "artifacts", "nested"), { recursive: true });
    mkdirSync(join(repoPath, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(repoPath, "screenshots", "01-home.png"), Buffer.from(png.base64, "base64"));
    writeFileSync(join(repoPath, "screenshots", "02-detail.webp"), Buffer.from(webp.base64, "base64"));
    writeFileSync(join(repoPath, "artifacts", "nested", "03-modal.jpg"), jpegBytes);
    writeFileSync(join(repoPath, "screenshots", "readme.txt"), "not an image");
    writeFileSync(join(repoPath, "screenshots", "icon.svg"), "<svg/>");
    writeFileSync(join(repoPath, "node_modules", "pkg", "ignored.png"), Buffer.from(png.base64, "base64"));
    // Oversized image (> 6 MB)
    const oversized = Buffer.alloc(6 * 1024 * 1024 + 64);
    Buffer.from(png.base64, "base64").copy(oversized);
    writeFileSync(join(repoPath, "screenshots", "huge.png"), oversized);

    // Create a ticket and a session referencing one workspace file + an embedded session image
    const { ticket } = await run({
      type: "ticket.create", projectId: pid, title: "视觉采集联调", priority: "P0",
      useCase: "扫描与导入", acceptance: ["能导入截图"],
    });
    const sessionId = "sess-visual-1";
    const msgId = "msg-visual-1";
    const now = new Date().toISOString();
    server.store.insertAgentSession({
      id: sessionId, projectId: pid, worktreeId: wtId, title: "截图会话", providerId: "codex",
      surface: "chat", policy: "worktree_write", status: "idle", createdAt: now, updatedAt: now,
    });
    server.store.insertSessionMessage({
      id: msgId, sessionId, role: "assistant", source: "chat",
      content: "已生成渲染截图 `artifacts/nested/03-modal.jpg` 请验收",
      toolEvents: [{
        id: "tool-1", name: "capture", summary: "save screenshot", status: "done",
        files: [{ path: "artifacts/nested/03-modal.jpg", action: "add" }],
      }],
      status: "completed", createdAt: now,
    }, [webp]);

    // Scan workspace + session artifacts
    const scan = await run({ type: "uiReview.artifacts.scan", projectId: pid, worktreeId: wtId, sessionId });
    expect(scan.worktreeId).toBe(wtId);
    const paths = scan.artifacts.filter(a => a.relativePath).map(a => a.relativePath);
    expect(paths).toContain("screenshots/01-home.png");
    expect(paths).toContain("screenshots/02-detail.webp");
    expect(paths).toContain("artifacts/nested/03-modal.jpg");
    expect(paths).toContain("screenshots/huge.png");
    expect(paths).not.toContain("screenshots/readme.txt");
    expect(paths).not.toContain("screenshots/icon.svg");
    expect(paths).not.toContain("node_modules/pkg/ignored.png");
    expect(scan.artifacts.find(a => a.relativePath === "screenshots/huge.png")?.tooLarge).toBe(true);
    // Session artifacts should be ranked first
    expect(scan.artifacts[0].source === "session_file" || scan.artifacts[0].source === "session_image").toBe(true);
    const sessionFile = scan.artifacts.find(a => a.relativePath === "artifacts/nested/03-modal.jpg");
    expect(sessionFile).toMatchObject({ source: "session_file", sessionId, messageId: msgId });
    const embedded = scan.artifacts.find(a => a.source === "session_image");
    expect(embedded).toMatchObject({ sessionId, messageId: msgId, imageIndex: 0, name: webp.name, mime: webp.mime });

    // Capture workspace files into a new gallery review linked to the ticket
    const captured = await run({
      type: "uiReview.capture",
      projectId: pid,
      worktreeId: wtId,
      ticketId: ticket.id,
      title: "工作区多帧采集",
      sources: [
        { relativePath: "screenshots/01-home.png", label: "首页" },
        { relativePath: "screenshots/02-detail.webp" },
      ],
    });
    expect(captured.capturedCount).toBe(2);
    expect(captured.item).toMatchObject({
      projectId: pid,
      ticketId: ticket.id,
      kind: "gallery",
      title: "工作区多帧采集",
    });
    expect(captured.item.frames).toMatchObject([
      { label: "首页", sourcePath: "screenshots/01-home.png", name: "01-home.png", mime: "image/png" },
      { label: "02-detail", sourcePath: "screenshots/02-detail.webp", name: "02-detail.webp", mime: "image/webp" },
    ]);
    expect(await read(captured.item, captured.item.frames[0].id)).toEqual({ image: { ...png, name: "01-home.png" } });

    // Approve, then append another workspace file + session embedded image to the existing gallery item
    await run({ type: "uiReview.decide", projectId: pid, itemId: captured.item.id, decision: "approved" });
    const appended = await run({
      type: "uiReview.capture",
      projectId: pid,
      worktreeId: wtId,
      ticketId: ticket.id,
      itemId: captured.item.id,
      sources: [
        { relativePath: "artifacts/nested/03-modal.jpg", label: "弹窗" },
        { sessionImage: { sessionId, messageId: msgId, imageIndex: 0 }, label: "会话证据" },
      ],
    });
    expect(appended.capturedCount).toBe(2);
    expect(appended.item.decision).toBe("pending");
    expect(appended.item.frames).toHaveLength(4);
    expect(appended.item.frames[2]).toMatchObject({ label: "弹窗", sourcePath: "artifacts/nested/03-modal.jpg", mime: "image/jpeg" });
    expect(appended.item.frames[3]).toMatchObject({
      label: "会话证据", sourcePath: `session://${sessionId}/${msgId}#0`, mime: "image/webp",
    });
    expect(await read(appended.item, appended.item.frames[2].id)).toEqual({ image: { ...jpeg, name: "03-modal.jpg" } });
    expect(await read(appended.item, appended.item.frames[3].id)).toEqual({ image: webp });

    // Capture 2 workspace paths into a compare item
    const compareCaptured = await run({
      type: "uiReview.capture",
      projectId: pid,
      worktreeId: wtId,
      ticketId: ticket.id,
      kind: "compare",
      title: "前后对比采集",
      sources: [
        { relativePath: "screenshots/01-home.png", label: "改造前" },
        { relativePath: "screenshots/02-detail.webp", label: "改造后" },
      ],
    });
    expect(compareCaptured.item.kind).toBe("compare");
    expect(compareCaptured.item.before?.name).toBe("01-home.png");
    expect(compareCaptured.item.after?.name).toBe("02-detail.webp");
    expect(compareCaptured.item.frames).toMatchObject([
      { label: "改造前", sourcePath: "screenshots/01-home.png" },
      { label: "改造后", sourcePath: "screenshots/02-detail.webp" },
    ]);
  });

  it("blocks path traversal, symlinks, disguised files, oversized files, and cross-project captures", async () => {
    const run = server.executeCommand;
    const repoPath = mkdtempSync(join(root, "secure-repo-"));
    const outsidePng = join(root, "secret-outside.png");
    writeFileSync(outsidePng, Buffer.from(png.base64, "base64"));

    const imported = await run({ type: "project.import", repoPath });
    const pid = imported.project.id;
    const wtId = imported.mainWorktree.id;
    const otherPid = await addProject();

    mkdirSync(join(repoPath, ".git"), { recursive: true });
    writeFileSync(join(repoPath, ".git", "hidden.png"), Buffer.from(png.base64, "base64"));
    writeFileSync(join(repoPath, "fake.png"), "not actually png bytes at all");
    writeFileSync(join(repoPath, "empty.png"), Buffer.alloc(0));
    writeFileSync(join(repoPath, "vector.svg"), "<svg/>");
    writeFileSync(join(repoPath, "valid.png"), Buffer.from(png.base64, "base64"));
    const huge = Buffer.alloc(6 * 1024 * 1024 + 10);
    Buffer.from(png.base64, "base64").copy(huge);
    writeFileSync(join(repoPath, "huge.png"), huge);

    let symlinkCreated = false;
    try {
      symlinkSync(outsidePng, join(repoPath, "escape-link.png"));
      symlinkCreated = true;
    } catch {
      // Unprivileged Windows environments may disallow file symlinks
    }

    const beforeCount = items().length;
    const attempt = (relativePath: string) => run({
      type: "uiReview.capture", projectId: pid, worktreeId: wtId, sources: [{ relativePath }],
    });

    // Traversal, absolute path, .git segment, symlink escape
    await expect(attempt("../secret-outside.png")).rejects.toThrow(/工作区/);
    await expect(attempt("sub/../../secret-outside.png")).rejects.toThrow(/工作区/);
    await expect(attempt(outsidePng)).rejects.toThrow(/工作区/);
    await expect(attempt(".git/hidden.png")).rejects.toThrow(/工作区/);
    if (symlinkCreated) {
      await expect(attempt("escape-link.png")).rejects.toThrow(/符号链接|工作区/);
    }

    // Unsupported format, disguised magic bytes, empty file, oversized file, missing file
    await expect(attempt("vector.svg")).rejects.toThrow(/PNG/);
    await expect(attempt("fake.png")).rejects.toThrow(/格式/);
    await expect(attempt("empty.png")).rejects.toThrow(/空/);
    await expect(attempt("huge.png")).rejects.toThrow(/6 MB/);
    await expect(attempt("missing.png")).rejects.toThrow(/找不到/);

    // Atomic batch: if second file is invalid/oversized, nothing is created
    await expect(run({
      type: "uiReview.capture",
      projectId: pid,
      worktreeId: wtId,
      sources: [{ relativePath: "valid.png" }, { relativePath: "huge.png" }],
    })).rejects.toThrow(/6 MB/);

    // Cross-project worktree rejection
    await expect(run({
      type: "uiReview.capture",
      projectId: otherPid,
      worktreeId: wtId,
      sources: [{ relativePath: "valid.png" }],
    })).rejects.toThrow(/工作区/);

    // Safe single-artifact read for workspace thumbnails & lightbox previews
    expect(await run({
      type: "uiReview.artifact.read",
      projectId: pid,
      worktreeId: wtId,
      source: { relativePath: "valid.png" },
    })).toEqual({
      sourcePath: "valid.png",
      image: { ...png, name: "valid.png" },
    });
    await expect(run({
      type: "uiReview.artifact.read",
      projectId: pid,
      worktreeId: wtId,
      source: { relativePath: "../secret-outside.png" },
    })).rejects.toThrow(/工作区/);
    await expect(run({
      type: "uiReview.artifact.read",
      projectId: pid,
      worktreeId: wtId,
      source: { relativePath: "fake.png" },
    })).rejects.toThrow(/格式/);

    expect(items()).toHaveLength(beforeCount);
  });

  it("excludes unchanged static assets by default in Git repos, detects committed branch images, and allows explicit includeAllWorkspace", async () => {
    const run = server.executeCommand;
    const repoPath = mkdtempSync(join(root, "git-artifacts-repo-"));
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      windowsHide: true,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Flow Test",
        GIT_AUTHOR_EMAIL: "test@flow.local",
        GIT_COMMITTER_NAME: "Flow Test",
        GIT_COMMITTER_EMAIL: "test@flow.local",
      },
    });

    // Initialize Git repo with historical static images on main
    git(repoPath, "init", "-b", "main");
    mkdirSync(join(repoPath, "assets"), { recursive: true });
    mkdirSync(join(repoPath, "demo"), { recursive: true });
    writeFileSync(join(repoPath, "assets", "bot-avatar.png"), Buffer.from(png.base64, "base64"));
    writeFileSync(join(repoPath, "demo", "builtin.webp"), Buffer.from(webp.base64, "base64"));
    git(repoPath, "add", ".");
    git(repoPath, "commit", "-m", "initial static assets");

    const imported = await run({ type: "project.import", repoPath });
    const pid = imported.project.id;
    const mainWt = imported.mainWorktree;

    // 1. Clean main checkout: default scan must NOT return unchanged historical static images
    const cleanMainScan = await run({ type: "uiReview.artifacts.scan", projectId: pid, worktreeId: mainWt.id });
    expect(cleanMainScan.artifacts).toEqual([]);

    // 2. Explicit includeAllWorkspace=true on clean repo browses all historical static images
    const fullMainScan = await run({
      type: "uiReview.artifacts.scan",
      projectId: pid,
      worktreeId: mainWt.id,
      includeAllWorkspace: true,
    });
    expect(fullMainScan.artifacts.map(a => a.relativePath).sort()).toEqual([
      "assets/bot-avatar.png",
      "demo/builtin.webp",
    ]);
    expect(fullMainScan.artifacts.every(a => a.changedInWorktree === false)).toBe(true);

    // 3. Create an isolated branch worktree
    const { worktree: isoWt } = await run({
      type: "worktree.create",
      projectId: pid,
      name: "epic-visual-scan",
      baseRef: "main",
    });

    // Clean isolated worktree still excludes historical static images
    const cleanIsoScan = await run({ type: "uiReview.artifacts.scan", projectId: pid, worktreeId: isoWt.id });
    expect(cleanIsoScan.artifacts).toEqual([]);

    // 4. Add a new screenshot and modify one historical image, then commit on the isolated branch (clean working tree)
    mkdirSync(join(isoWt.path, "shots"), { recursive: true });
    writeFileSync(join(isoWt.path, "shots", "committed-after.png"), Buffer.from(png.base64, "base64"));
    writeFileSync(join(isoWt.path, "assets", "bot-avatar.png"), Buffer.concat([Buffer.from(png.base64, "base64"), Buffer.from([0])]));
    git(isoWt.path, "add", "shots/committed-after.png", "assets/bot-avatar.png");
    git(isoWt.path, "commit", "-m", "add ticket screenshot and update avatar");

    // Also add an uncommitted untracked screenshot
    writeFileSync(join(isoWt.path, "shots", "untracked-preview.jpg"), jpegBytes);

    const branchScan = await run({ type: "uiReview.artifacts.scan", projectId: pid, worktreeId: isoWt.id });
    expect(branchScan.artifacts.map(a => a.relativePath).sort()).toEqual([
      "assets/bot-avatar.png",
      "shots/committed-after.png",
      "shots/untracked-preview.jpg",
    ]);
    expect(branchScan.artifacts.every(a => a.changedInWorktree === true)).toBe(true);
    expect(branchScan.artifacts.some(a => a.relativePath === "demo/builtin.webp")).toBe(false);

    // 5. Commit the untracked screenshot too (fully clean working tree, like auto-run commit) -> all branch images remain detected
    git(isoWt.path, "add", "shots/untracked-preview.jpg");
    git(isoWt.path, "commit", "-m", "commit preview shot");
    const postCommitScan = await run({ type: "uiReview.artifacts.scan", projectId: pid, worktreeId: isoWt.id });
    expect(postCommitScan.artifacts.map(a => a.relativePath).sort()).toEqual([
      "assets/bot-avatar.png",
      "shots/committed-after.png",
      "shots/untracked-preview.jpg",
    ]);
    expect(postCommitScan.artifacts.every(a => a.changedInWorktree === true)).toBe(true);

    // 6. Session-referenced unchanged file + embedded session image are included in default scan
    const sessionId = "sess-git-visual";
    const msgId = "msg-git-visual";
    const now = new Date().toISOString();
    server.store.insertAgentSession({
      id: sessionId, projectId: pid, worktreeId: mainWt.id, title: "验收会话", providerId: "codex",
      surface: "chat", policy: "worktree_write", status: "idle", createdAt: now, updatedAt: now,
    });
    server.store.insertSessionMessage({
      id: msgId, sessionId, role: "assistant", source: "chat",
      content: "请核对 `demo/builtin.webp` 的效果",
      toolEvents: [],
      status: "completed", createdAt: now,
    }, [png]);

    const sessionScan = await run({
      type: "uiReview.artifacts.scan",
      projectId: pid,
      worktreeId: mainWt.id,
      sessionId,
    });
    expect(sessionScan.artifacts.map(a => a.source).sort()).toEqual(["session_file", "session_image"]);
    expect(sessionScan.artifacts.find(a => a.source === "session_file")?.relativePath).toBe("demo/builtin.webp");
    expect(sessionScan.artifacts.some(a => a.relativePath === "assets/bot-avatar.png")).toBe(false);

    // 7. Explicit includeAllWorkspace on isolated branch returns both changed and unchanged images, ranking changed first
    const fullIsoScan = await run({
      type: "uiReview.artifacts.scan",
      projectId: pid,
      worktreeId: isoWt.id,
      includeAllWorkspace: true,
    });
    expect(fullIsoScan.artifacts.map(a => a.relativePath).sort()).toEqual([
      "assets/bot-avatar.png",
      "demo/builtin.webp",
      "shots/committed-after.png",
      "shots/untracked-preview.jpg",
    ]);
    const unchangedIdx = fullIsoScan.artifacts.findIndex(a => a.relativePath === "demo/builtin.webp");
    expect(unchangedIdx).toBe(fullIsoScan.artifacts.length - 1);
    expect(fullIsoScan.artifacts[unchangedIdx].changedInWorktree).toBe(false);
  });

  it("auto-captures .flow/visual-review/<ticketId>/ and current-round session images with Before/After pairing, gallery grouping, cross-ticket isolation, and idempotency", async () => {
    const run = server.executeCommand;
    const repoPath = mkdtempSync(join(root, "auto-capture-repo-"));
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      windowsHide: true,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Flow Test",
        GIT_AUTHOR_EMAIL: "test@flow.local",
        GIT_COMMITTER_NAME: "Flow Test",
        GIT_COMMITTER_EMAIL: "test@flow.local",
      },
    });

    git(repoPath, "init", "-b", "main");
    writeFileSync(join(repoPath, "README.md"), "# auto capture\n");
    git(repoPath, "add", ".");
    git(repoPath, "commit", "-m", "init");

    const imported = await run({ type: "project.import", repoPath });
    const pid = imported.project.id;
    const mainWt = imported.mainWorktree;

    const { ticket: ticketA } = await run({
      type: "ticket.create",
      projectId: pid,
      title: "弹窗视觉改造",
      priority: "P0",
      useCase: "自动挂载视觉验收图",
      acceptance: ["自动配对对比图与画廊"],
    });
    const { ticket: ticketB } = await run({
      type: "ticket.create",
      projectId: pid,
      epicId: ticketA.epicId,
      title: "另一张子单",
      priority: "P1",
      useCase: "隔离不同子单的截图目录",
      acceptance: ["不串图"],
    });

    // Populate .flow/visual-review/<ticketA>/ and <ticketB>/ and exclude it in .git/info/exclude
    const dirA = join(repoPath, ".flow", "visual-review", ticketA.id);
    const dirANested = join(dirA, "modal");
    const dirB = join(repoPath, ".flow", "visual-review", ticketB.id);
    mkdirSync(dirANested, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    mkdirSync(join(repoPath, "shots"), { recursive: true });

    writeFileSync(join(dirA, "header-before.png"), Buffer.from(png.base64, "base64"));
    writeFileSync(join(dirA, "header-after.webp"), Buffer.from(webp.base64, "base64"));
    writeFileSync(join(dirANested, "login-before.png"), Buffer.from(png.base64, "base64"));
    writeFileSync(join(dirANested, "login-after.png"), Buffer.from(png.base64, "base64"));
    writeFileSync(join(dirA, "overview.jpg"), jpegBytes);
    writeFileSync(join(dirA, "lonely-before.png"), Buffer.from(png.base64, "base64"));
    writeFileSync(join(dirA, "corrupt.png"), "not-a-valid-png");
    writeFileSync(join(dirB, "other-ticket.png"), Buffer.from(png.base64, "base64"));
    writeFileSync(join(repoPath, "shots", "old-round.png"), Buffer.from(png.base64, "base64"));
    writeFileSync(join(repoPath, "shots", "session-viewed.png"), Buffer.from(png.base64, "base64"));

    ensureVisualReviewGitExclude(repoPath);
    expect(git(repoPath, "status", "--porcelain")).not.toContain(".flow/visual-review");

    // Manual scan must still discover .flow/visual-review/<ticketA.id>/ even when git-excluded
    const manualScan = await run({
      type: "uiReview.artifacts.scan",
      projectId: pid,
      worktreeId: mainWt.id,
      ticketId: ticketA.id,
    });
    const manualPaths = manualScan.artifacts.map(a => a.relativePath).filter(Boolean);
    expect(manualPaths).toContain(`.flow/visual-review/${ticketA.id}/header-before.png`);
    expect(manualPaths).toContain(`.flow/visual-review/${ticketA.id}/header-after.webp`);
    expect(manualPaths).not.toContain(`.flow/visual-review/${ticketB.id}/other-ticket.png`);

    // Create session with one prior-round message and one current-round message
    const sessionId = "sess-auto-capture";
    const priorMsgId = "msg-prior";
    const currentMsgId = "msg-current";
    const now = new Date().toISOString();
    server.store.insertAgentSession({
      id: sessionId,
      projectId: pid,
      worktreeId: mainWt.id,
      title: "自动挂载测试",
      providerId: "codex",
      surface: "chat",
      policy: "worktree_write",
      status: "idle",
      createdAt: now,
      updatedAt: now,
    });
    server.store.insertSessionMessage(
      {
        id: priorMsgId,
        sessionId,
        role: "assistant",
        source: "chat",
        content: "历史消息图片 `shots/old-round.png`",
        toolEvents: [],
        status: "completed",
        createdAt: now,
      },
      [png],
    );
    server.store.insertSessionMessage(
      {
        id: currentMsgId,
        sessionId,
        role: "assistant",
        source: "chat",
        content: `已核对截图 \`.flow/visual-review/${ticketB.id}/other-ticket.png\` 与 \`shots/session-viewed.png\``,
        toolEvents: [
          {
            id: "tool-view",
            name: "read_file",
            summary: "查看截图",
            status: "done",
            files: [{ path: "shots/session-viewed.png", action: "read" }],
          },
        ],
        status: "completed",
        createdAt: now,
      },
      [webp],
    );

    const priorMessageIds = new Set([priorMsgId]);
    const first = await autoCaptureTicketVisualReview(server.store, {
      projectId: pid,
      ticketId: ticketA.id,
      worktreeId: mainWt.id,
      sessionId,
      priorMessageIds,
    });

    expect(first.createdItems).toHaveLength(3); // 2 compare items + 1 gallery item
    expect(first.updatedItems).toHaveLength(0);
    expect(first.capturedCount).toBe(8); // 2*2 compare + 4 gallery
    expect(first.skippedCount).toBe(0);

    const ticketAReviews = items().filter(r => r.ticketId === ticketA.id);
    const compares = ticketAReviews.filter(r => r.kind === "compare");
    const galleries = ticketAReviews.filter(r => r.kind === "gallery");
    expect(compares).toHaveLength(2);
    expect(galleries).toHaveLength(1);

    const headerCompare = compares.find(c => c.frames[0]?.sourcePath?.endsWith("/header-before.png"));
    expect(headerCompare).toBeDefined();
    expect(headerCompare!.before?.name).toBe("header-before.png");
    expect(headerCompare!.after?.name).toBe("header-after.webp");
    expect(await read(headerCompare!, headerCompare!.before!.id)).toEqual({
      image: { ...png, name: "header-before.png" },
    });
    expect(await read(headerCompare!, headerCompare!.after!.id)).toEqual({
      image: { ...webp, name: "header-after.webp" },
    });

    const modalCompare = compares.find(c => c.frames[0]?.sourcePath?.endsWith("/modal/login-before.png"));
    expect(modalCompare).toBeDefined();
    expect(modalCompare!.frames[1]?.sourcePath).toBe(`.flow/visual-review/${ticketA.id}/modal/login-after.png`);

    const gallerySources = galleries[0].frames.map(f => f.sourcePath);
    expect(gallerySources).toEqual([
      `.flow/visual-review/${ticketA.id}/lonely-before.png`,
      `.flow/visual-review/${ticketA.id}/overview.jpg`,
      "shots/session-viewed.png",
      `session://${sessionId}/${currentMsgId}#0`,
    ]);
    expect(gallerySources.some(s => s?.includes("other-ticket.png"))).toBe(false);
    expect(gallerySources.some(s => s?.includes("old-round.png"))).toBe(false);
    expect(gallerySources.some(s => s?.includes(priorMsgId))).toBe(false);
    expect(gallerySources.some(s => s?.includes("corrupt.png"))).toBe(false);

    // Idempotency: re-running must not duplicate any compare or gallery item/frame
    const second = await autoCaptureTicketVisualReview(server.store, {
      projectId: pid,
      ticketId: ticketA.id,
      worktreeId: mainWt.id,
      sessionId,
      priorMessageIds,
    });
    expect(second.createdItems).toEqual([]);
    expect(second.updatedItems).toEqual([]);
    expect(second.capturedCount).toBe(0);
    expect(second.skippedCount).toBe(8);
    expect(items().filter(r => r.ticketId === ticketA.id)).toHaveLength(3);

    // Incremental capture: adding one new image appends to the existing gallery item only
    writeFileSync(join(dirA, "extra-state.png"), Buffer.from(png.base64, "base64"));
    const third = await autoCaptureTicketVisualReview(server.store, {
      projectId: pid,
      ticketId: ticketA.id,
      worktreeId: mainWt.id,
      sessionId,
      priorMessageIds,
    });
    expect(third.createdItems).toEqual([]);
    expect(third.updatedItems).toHaveLength(1);
    expect(third.capturedCount).toBe(1);
    expect(third.skippedCount).toBe(8);
    const updatedGallery = items().find(r => r.id === galleries[0].id);
    expect(updatedGallery?.frames).toHaveLength(5);
    expect(updatedGallery?.frames.at(-1)?.sourcePath).toBe(`.flow/visual-review/${ticketA.id}/extra-state.png`);
  });
});
