import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { AgentSessionRecord, ChatImage, FlowCommand, QueuePauseReason, SessionReceipt } from "@flow/shared";
import type { FlowSqliteStore } from "./sqliteStore.js";
import { linkReviews, queuedReviews } from "./reviewNotes.js";

export type QueueOperation = Extract<FlowCommand, { type: "session.queue" }>["operation"];

export function queuePreviews(db: DatabaseSync) {
  const result = new Map<string, NonNullable<AgentSessionRecord["queue"]>>();
  const rows = db.prepare(`SELECT session_id, id, paused, pause_reason, revision, unconfirmed, image_count, substr(content, 1, 180) AS preview
    FROM queued_prompts ORDER BY session_id, position`).all();
  for (const row of rows) {
    const key = String(row.session_id);
    const queue = result.get(key) ?? {
      paused: Boolean(row.paused), pauseReason: (row.pause_reason as QueuePauseReason | null) ?? undefined, items: [],
    };
    queue.items.push({
      id: String(row.id), preview: String(row.preview), imageCount: Number(row.image_count),
      revision: Number(row.revision), unconfirmed: Boolean(row.unconfirmed) || undefined,
    });
    result.set(key, queue);
  }
  return result;
}

export function hasQueuedPrompt(db: DatabaseSync, sessionId: string) {
  return !!db.prepare("SELECT 1 FROM queued_prompts WHERE session_id = ? LIMIT 1").get(sessionId);
}

export function nextPrompt(db: DatabaseSync, sessionId: string, selectedId?: string) {
  const row = db.prepare(`SELECT id, revision, content, images_json FROM queued_prompts
    WHERE session_id = ? AND unconfirmed = 0 AND (CASE WHEN ? IS NULL THEN paused = 0 ELSE id = ? END)
    ORDER BY position LIMIT 1`).get(sessionId, selectedId ?? null, selectedId ?? null);
  return row && {
    id: String(row.id), revision: Number(row.revision),
    prompt: String(row.content), images: JSON.parse(String(row.images_json)) as ChatImage[],
    reviewRefs: queuedReviews(db, String(row.id)),
  };
}

// The receipt outlives the item, including after a user explicitly removes it.
// A lost HTTP response can be retried without replaying an add or an interrupt.
export function hasReceipt(db: DatabaseSync, sessionId: string, requestId: string) {
  if (typeof requestId !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(requestId))
    throw new Error("无效的消息标识。");
  return !!db.prepare("SELECT 1 FROM queue_receipts WHERE session_id = ? AND request_id = ?").get(sessionId, requestId);
}

export type Selection = { id: string; revision: number };

// Viewing an item is allowed even while a receipt is pending. No event,
// claim, image data or pause is needed to read a message body.
export function readQueuedPrompt(db: DatabaseSync, sessionId: string, id: string, revision?: number) {
  const row = db.prepare("SELECT content, revision, image_count FROM queued_prompts WHERE session_id = ? AND id = ?")
    .get(sessionId, id);
  if (!row || revision !== undefined && row.revision !== revision) throw new Error("待发消息已变更或已发送，请重新查看。");
  return { prompt: String(row.content), revision: Number(row.revision), imageCount: Number(row.image_count) };
}

// Persist the original input's identity only, even if a queued item is later
// edited, removed, steered into another turn or consumed after a restart.
function inputHash(prompt: string, images: ChatImage[]) {
  return createHash("sha256").update(JSON.stringify([prompt.trim() ? prompt : "", images.map(i => [i.name, i.mime, i.base64])])).digest("hex");
}

export function rememberSubmission(db: DatabaseSync, sessionId: string, token: string, prompt: string, images: ChatImage[],
  ids: { queuedId?: string; userMessageId?: string; replyId?: string }) {
  db.prepare(`INSERT INTO queue_receipts (session_id, request_id, queued_id, user_id, reply_id, input_hash)
    VALUES (?, ?, ?, ?, ?, ?)`).run(sessionId, token, ids.queuedId ?? null, ids.userMessageId ?? null,
      ids.replyId ?? null, inputHash(prompt, images));
}

export function findSubmission(db: DatabaseSync, query: { requestId: string; sessionId?: string; prompt?: string; images?: ChatImage[] }): SessionReceipt | undefined {
  const { requestId: id, sessionId, prompt, images } = query;
  const rows = db.prepare(`SELECT r.*, q.paused, q.unconfirmed, m.id AS present
    FROM queue_receipts r
    LEFT JOIN queued_prompts q ON q.session_id = r.session_id AND q.id = r.queued_id
    LEFT JOIN session_messages m ON m.session_id = r.session_id AND m.id = r.reply_id
    WHERE (r.request_id = ? OR r.queued_id = ? OR r.reply_id = ?) AND (? IS NULL OR r.session_id = ?)
    ORDER BY r.request_id = ? DESC, r.queued_id IS NULL DESC`).all(id, id, id, sessionId ?? null, sessionId ?? null, id);
  if (!rows.length) return;
  if (rows.some(r => r.session_id !== rows[0].session_id)) throw new Error("回执标识不唯一，请指定会话。");
  const hash = prompt === undefined ? undefined : inputHash(prompt, images ?? []);
  const row = hash ? rows.find(r => r.input_hash === hash) : rows[0];
  if (!row) throw new Error("请求标识与原消息内容不符，未重复发送。");
  const queuedId = row.queued_id ? String(row.queued_id) : undefined;
  const replyId = row.reply_id ? String(row.reply_id) : undefined;
  return {
    sessionId: String(row.session_id), token: String(row.request_id), requestId: queuedId ?? replyId ?? id,
    queuedId, replyId, userMessageId: row.user_id ? String(row.user_id) : undefined,
    delivery: replyId ? row.present ? "sent" : "replaced" :
      row.paused === null ? "removed" : row.unconfirmed ? "unconfirmed" : row.paused ? "paused" : "queued",
  };
}

// Persist the claim before writing to a live transport. On a crash the item is
// still recoverable but even an explicit queue resume cannot send it twice.
export function claimPrompt(store: FlowSqliteStore, sessionId: string, item: Selection, steer: boolean) {
  store.appendEvent("session.queue.changed", sessionId, { action: "sendNow" }, () => {
    const result = store.db.prepare(`UPDATE queued_prompts SET revision = revision + 1, unconfirmed = ?
      WHERE session_id = ? AND id = ? AND revision = ? AND unconfirmed = 0`)
      .run(+steer, sessionId, item.id, item.revision);
    if (!result.changes) throw new Error("待发消息已变更，请重新确认。");
    store.db.prepare("UPDATE queued_prompts SET pause_reason = 'changed' WHERE session_id = ? AND pause_reason = 'edit'").run(sessionId);
  });
  return { id: item.id, revision: item.revision + 1 };
}

// Run only inside the transaction consuming the selected item. Its siblings
// retain their positions and pause state even when this send overrides a pause.
export function allowSelected(db: DatabaseSync, sessionId: string, item: Selection) {
  const result = db.prepare(`UPDATE queued_prompts SET paused = 0, unconfirmed = 0
    WHERE session_id = ? AND id = ? AND revision = ?`).run(sessionId, item.id, item.revision);
  if (!result.changes) throw new Error("待发消息已变更，请重新确认。");
}

export function changeQueue(store: FlowSqliteStore, sessionId: string, op: QueueOperation, working: boolean,
  pauseReason: QueuePauseReason = "manual"): {
  prompt?: string; queuedId?: string; revision?: number; imageCount?: number; pausedForEdit?: boolean;
} {
  const { db } = store;
  const rows = db.prepare(`SELECT id, position, paused, pause_reason, unconfirmed, image_count, revision
    FROM queued_prompts WHERE session_id = ? ORDER BY position`).all(sessionId);
  let reason = rows[0]?.pause_reason as QueuePauseReason | null;
  if (op.action === "pause") {
    if (!rows.length || rows[0].paused && reason === pauseReason) return {};
    // Graceful shutdown and cold startup must preserve the same durable pause.
    if (pauseReason === "restart" && rows[0].paused && reason !== "edit") return {};
  }
  let edit: ReturnType<typeof readQueuedPrompt> | undefined;
  let pausedForEdit = false;
  let queuedId: string | undefined;
  // Only log the operation. Message text and attachments stay out of the event journal.
  store.appendEvent("session.queue.changed", sessionId, { action: op.action }, () => {
    const pause = (value: QueuePauseReason | null) => {
      reason = value;
      db.prepare("UPDATE queued_prompts SET paused = ?, pause_reason = ? WHERE session_id = ?").run(+(value !== null), value, sessionId);
    };
    const finish = op.action === "save" || op.action === "cancel";
    if (finish && op.resume === true && (!rows.length || rows.some(row => !row.paused || row.pause_reason !== "edit" || row.unconfirmed)))
      throw new Error("队列状态已变化，不能继续原队列。");
    // Even a reorder followed by its inverse, another editor, or a manual
    // pause while already paused must invalidate the temporary pause.
    if (!finish && reason === "edit" && op.action !== "pause" && op.action !== "resume") pause("changed");
    if (op.action === "add") {
      if (rows.length >= 20) throw new Error("每个会话最多保留 20 条待发消息。");
      const images = op.images ?? [];
      queuedId = randomUUID();
      if (op.requestId) rememberSubmission(db, sessionId, op.requestId, op.prompt, images, { queuedId });
      db.prepare(`INSERT INTO queued_prompts (id, session_id, position, paused, pause_reason, image_count, content, images_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(queuedId, sessionId, Number(rows.at(-1)?.position ?? 0) + 1,
          Number(rows.length ? rows[0].paused : !working), rows.length ? reason : working ? null : "idle",
          images.length, op.prompt, JSON.stringify(images));
      linkReviews(db, sessionId, op.prompt, op.reviewRefs, { queuedId });
      return;
    }
    if (op.action === "pause" || op.action === "resume") {
      if (!rows.length) throw new Error("没有待发消息。");
      if (op.action === "resume" && rows.some(row => row.unconfirmed)) throw new Error("请先核对未确认的补充指令。");
      pause(op.action === "pause" ? pauseReason : null);
      return;
    }
    if (!("id" in op)) throw new Error("未知队列操作。");
    const index = rows.findIndex(row => row.id === op.id);
    if (index < 0) throw new Error("待发消息已移除或已经开始发送。");
    const row = rows[index];
    if (row.unconfirmed && op.action !== "remove" && op.action !== "requeue") throw new Error("请先核对这条补充指令。");
    switch (op.action) {
      case "requeue": {
        if (op.confirmed !== true || !row.paused || !row.unconfirmed || !Number.isSafeInteger(op.revision))
          throw new Error("请先核对这条补充指令。");
        const result = db.prepare("UPDATE queued_prompts SET unconfirmed = 0, revision = revision + 1 WHERE id = ? AND revision = ?")
          .run(op.id, op.revision);
        if (!result.changes) throw new Error("待发消息已变更，请重新确认。");
        break;
      }
      case "edit":
        edit = readQueuedPrompt(db, sessionId, op.id, op.revision);
        if (!row.paused) {
          pausedForEdit = working && rows.every(r => !r.paused && !r.unconfirmed);
          pause("edit");
        }
        break;
      case "cancel":
        if (reason === "edit") pause(op.resume === true ? null : "manual");
        break;
      case "save": {
        if (!row.paused) throw new Error("请先暂停队列。");
        if (op.revision !== undefined && op.revision !== row.revision) throw new Error("消息已更新，请重新编辑。");
        if (!op.prompt.trim() && !row.image_count) throw new Error("消息不能为空。");
        const updated = db.prepare("UPDATE queued_prompts SET content = ?, revision = revision + 1 WHERE id = ? AND content = ?")
          .run(op.prompt, op.id, op.original);
        if (!updated.changes) throw new Error("消息已更新，请重新编辑。");
        linkReviews(db, sessionId, op.prompt, queuedReviews(db, op.id), { queuedId: op.id });
        if (reason === "edit") pause(op.resume === true ? null : "manual");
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
  return { ...edit, queuedId, pausedForEdit };
}
