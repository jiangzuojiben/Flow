import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { AgentSessionRecord, ChatImage, FlowCommand } from "@flow/shared";
import type { FlowSqliteStore } from "./sqliteStore.js";
import { linkReviews, queuedReviews } from "./reviewNotes.js";

export type QueueOperation = Extract<FlowCommand, { type: "session.queue" }>["operation"];

export function queuePreviews(db: DatabaseSync) {
  const result = new Map<string, NonNullable<AgentSessionRecord["queue"]>>();
  const rows = db.prepare(`SELECT session_id, id, paused, image_count, substr(content, 1, 180) AS preview
    FROM queued_prompts ORDER BY session_id, position`).all();
  for (const row of rows) {
    const key = String(row.session_id);
    const queue = result.get(key) ?? { paused: Boolean(row.paused), items: [] };
    queue.items.push({ id: String(row.id), preview: String(row.preview), imageCount: Number(row.image_count) });
    result.set(key, queue);
  }
  return result;
}

export function nextPrompt(db: DatabaseSync, sessionId: string) {
  const row = db.prepare(`SELECT id, content, images_json FROM queued_prompts
    WHERE session_id = ? AND paused = 0 ORDER BY position LIMIT 1`).get(sessionId);
  return row && { id: String(row.id), prompt: String(row.content), images: JSON.parse(String(row.images_json)) as ChatImage[],
    reviewRefs: queuedReviews(db, String(row.id)) };
}

export function changeQueue(store: FlowSqliteStore, sessionId: string, op: QueueOperation, working: boolean) {
  const { db } = store;
  const rows = db.prepare("SELECT id, position, paused, image_count FROM queued_prompts WHERE session_id = ? ORDER BY position").all(sessionId);
  if (op.action === "pause" && (!rows.length || rows[0].paused)) return {};
  let prompt: string | undefined;
  // Only log the operation. Message text and attachments stay out of the event journal.
  store.appendEvent("session.queue.changed", sessionId, { action: op.action }, () => {
    const pause = (value: boolean) => db.prepare("UPDATE queued_prompts SET paused = ? WHERE session_id = ?").run(+value, sessionId);
    if (op.action === "add") {
      if (rows.length >= 20) throw new Error("每个会话最多保留 20 条待发消息。");
      const images = op.images ?? [];
      const queuedId = randomUUID();
      db.prepare(`INSERT INTO queued_prompts (id, session_id, position, paused, image_count, content, images_json)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(queuedId, sessionId, Number(rows.at(-1)?.position ?? 0) + 1,
          Number(rows.length ? rows[0].paused : !working), images.length, op.prompt, JSON.stringify(images));
      linkReviews(db, sessionId, op.prompt, op.reviewRefs, { queuedId });
      return;
    }
    if (op.action === "pause" || op.action === "resume") {
      if (!rows.length) throw new Error("没有待发消息。");
      pause(op.action === "pause");
      return;
    }
    if (!("id" in op)) throw new Error("未知队列操作。");
    const index = rows.findIndex(row => row.id === op.id);
    if (index < 0) throw new Error("待发消息已移除或已经开始发送。");
    const row = rows[index];
    switch (op.action) {
      case "edit":
        pause(true);
        prompt = String(db.prepare("SELECT content FROM queued_prompts WHERE id = ?").get(op.id)!.content);
        break;
      case "save": {
        if (!row.paused) throw new Error("请先暂停队列。");
        if (!op.prompt.trim() && !row.image_count) throw new Error("消息不能为空。");
        const updated = db.prepare("UPDATE queued_prompts SET content = ? WHERE id = ? AND content = ?")
          .run(op.prompt, op.id, op.original);
        if (!updated.changes) throw new Error("消息已更新，请重新编辑。");
        linkReviews(db, sessionId, op.prompt, queuedReviews(db, op.id), { queuedId: op.id });
        break;
      }
      case "remove": db.prepare("DELETE FROM queued_prompts WHERE id = ?").run(op.id); break;
      case "up": case "down": {
        const other = rows[index + (op.action === "up" ? -1 : 1)];
        if (!other) break;
        const update = db.prepare("UPDATE queued_prompts SET position = ? WHERE id = ?");
        update.run(row.position, other.id);
        update.run(other.position, row.id);
        break;
      }
      default: throw new Error("未知队列操作。");
    }
  });
  return { prompt };
}
