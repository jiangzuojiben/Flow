import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import type { ChatImage, UiReviewItemRecord, WsServerMessage } from "@flow/shared";
import { createFlowServer, type FlowServerHandle } from "./server.js";

const png: ChatImage = {
  mime: "image/png", name: "截图.png",
  base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a+QAAAAASUVORK5CYII=",
};
const webp: ChatImage = {
  mime: "image/webp", name: "修改后.webp",
  base64: "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA",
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
    expect(item).toMatchObject({ projectId, title: draft.title, decision: "pending", isDemo: false });
    const message = await created;
    expect(message).toMatchObject({ kind: "domain.event", event: { type: "uiReview.created", entityId: itemId },
      snapshot: { uiReviewItems: [{ id: itemId, before: { id: item.before.id } }] } });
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
    expect(await read(item, item.before.id)).toEqual({ image: png });
    expect(await read(item, item.after.id)).toEqual({ image: webp });

    const run = server.executeCommand;
    const events: string[] = [];
    server.store.subscribe(event => events.push(event.type));
    const { item: renamed } = await run({ type: "uiReview.update", projectId, itemId, title: "改名" });
    expect(renamed).toMatchObject({ title: "改名", decision: "changes_requested", decisionNote: "保持整词" });
    const { item: changed } = await run({ type: "uiReview.update", projectId, itemId, after: png });
    expect(changed).toMatchObject({ before: item.before, decision: "pending" });
    expect(changed.decidedAt).toBeUndefined();
    expect(changed.decisionNote).toBeUndefined();
    expect(changed.after.id).not.toBe(item.after.id);
    await expect(read(item, item.after.id)).rejects.toThrow(/图片/);
    expect(await read(changed, changed.after.id)).toEqual({ image: png });
    await run({ type: "uiReview.decide", projectId, itemId, decision: "approved" });
    expect(await run({ type: "uiReview.delete", projectId, itemId })).toEqual({ deletedId: itemId });
    expect(items()).toEqual([]);
    await expect(read(item, item.before.id)).rejects.toThrow(/图片/);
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
    expect(await read(item, item.before.id)).toEqual({ image: png });
    await expect(read({ ...item, projectId: other }, item.before.id)).rejects.toThrow(/图片/);
    await expect(read({ ...item, ticketId: undefined }, item.before.id)).rejects.toThrow(/图片/);
    await expect(read({ ...item, ticketId: "wrong" }, item.before.id)).rejects.toThrow(/图片/);
    await expect(read(second, item.before.id)).rejects.toThrow(/图片/);
    await expect(run({ type: "uiReview.update", projectId, itemId, ticketId: "missing" })).rejects.toThrow(/单子/);
    await expect(run({ type: "uiReview.update", projectId: other, itemId, title: "改名" })).rejects.toThrow();
    await expect(run({ type: "uiReview.decide", projectId: other, itemId, decision: "approved" })).rejects.toThrow();
    await expect(run({ type: "uiReview.delete", projectId: other, itemId })).rejects.toThrow();
    expect(items()).toContainEqual(item);
    await run({ type: "ticket.delete", projectId, ticketId });
    expect(items().every(r => !r.ticketId)).toBe(true);
    await expect(read(item, item.before.id)).rejects.toThrow(/图片/);
    const { tempTicket } = await run({ type: "ticket.temp.create", projectId, title: "搜索", summary: "换行" });
    const { item: linked } = await run({ type: "uiReview.update", projectId, itemId, ticketId: tempTicket.id });
    expect(linked.ticketId).toBe(tempTicket.id);
    expect(await read(linked, item.before.id)).toEqual({ image: png });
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
    expect(await read(item, item.before.id)).toEqual({ image: png });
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
    await expect(read(item, item.before.id)).rejects.toThrow(/图片/);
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
      const { image: before } = await read(example, example.before.id);
      const { image: after } = await read(example, example.after.id);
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
    await expect(read(first.items[0], first.items[0].before.id)).rejects.toThrow(/图片/);
  });
});
