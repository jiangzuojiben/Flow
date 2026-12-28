import type { DatabaseSync } from "node:sqlite";
import { hasReviewBody, hasReviewSource, type ReviewNote, type ReviewOperation, type ReviewRef, type ReviewSource } from "@flow/shared";
import type { FlowSqliteStore } from "./sqliteStore.js";

export function initReviewNotes(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS review_notes (
      id TEXT PRIMARY KEY,
      worktree_id TEXT NOT NULL REFERENCES worktrees(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL DEFAULT 1,
      path TEXT NOT NULL, side TEXT, from_line INTEGER NOT NULL, to_line INTEGER NOT NULL,
      excerpt TEXT NOT NULL, body TEXT NOT NULL,
      queued_id TEXT REFERENCES queued_prompts(id) ON DELETE SET NULL,
      reply_id TEXT REFERENCES session_messages(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS review_owner ON review_notes(worktree_id);
    CREATE INDEX IF NOT EXISTS review_queue ON review_notes(queued_id);
    CREATE INDEX IF NOT EXISTS review_reply ON review_notes(reply_id);
  `);
}

function validateSource(source: ReviewSource) {
  if (!source || typeof source.path !== "string" || source.path.length > 4096 || /[:\0\r\n]/.test(source.path) ||
      source.path.split(/[\\/]/).some(p => !p || p === "." || p === ".." || /^\.git[. ]*$/i.test(p)) ||
      !Number.isSafeInteger(source.from) || !Number.isSafeInteger(source.to) || source.from < 1 || source.to < source.from ||
      source.side !== undefined && source.side !== "before" && source.side !== "after" ||
      typeof source.excerpt !== "string" || source.excerpt.length > 4000 || source.excerpt.includes("\0")) {
    throw new Error("评审位置或原文无效，请重新选择工作区中的代码。");
  }
}

function delivery(row: Record<string, unknown>): ReviewNote["delivery"] {
  if (row.queued_session) return { sessionId: String(row.queued_session), status: "queued" };
  if (!row.reply_session) return;
  const sessionId = String(row.reply_session);
  switch (row.status) {
    case "streaming": return { sessionId, status: "sending" };
    case "completed": return { sessionId, status: "delivered" };
    case "aborted": return { sessionId, status: "aborted" };
    default: return { sessionId, status: "failed" };
  }
}

function readNotes(db: DatabaseSync, wtId: string, id?: string): ReviewNote[] {
  const rows = db.prepare(`SELECT n.*, q.session_id AS queued_session, m.session_id AS reply_session, m.status
    FROM review_notes n LEFT JOIN queued_prompts q ON n.queued_id = q.id
    LEFT JOIN session_messages m ON n.reply_id = m.id
    WHERE n.worktree_id = ? AND (? IS NULL OR n.id = ?) ORDER BY n.rowid`).all(wtId, id ?? null, id ?? null);
  return rows.map(row => ({
    wtId, id: String(row.id), revision: Number(row.revision), path: String(row.path),
    side: row.side === "before" || row.side === "after" ? row.side : undefined,
    from: Number(row.from_line), to: Number(row.to_line), excerpt: String(row.excerpt), text: String(row.body),
    delivery: delivery(row),
  }));
}

const validId = (id: string) => typeof id === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id);
const validRevision = (revision: number) => Number.isSafeInteger(revision) && revision > 0;

export function reviewNotes(store: FlowSqliteStore, wtId: string, op: ReviewOperation) {
  const { db } = store;
  if (!store.getWorktree(wtId)) throw new Error("找不到这个工作区。");
  if (!op || !["list", "add", "edit", "remove"].includes(op.action)) throw new Error("无效的评审操作。");
  if (op.action === "list") return { notes: readNotes(db, wtId) };
  if (!validId(op.id) || op.action !== "add" && !validRevision(op.revision)) throw new Error("无效的评审意见。");
  const text = op.action === "remove" || typeof op.text !== "string" ? "" : op.text.trim();
  if (op.action !== "remove" && (!text || text.length > 5000 || text.includes("\0"))) {
    throw new Error("请填写 5,000 个字符以内的评审意见。");
  }
  return store.runInTx(() => {
    const current = readNotes(db, wtId, op.id)[0];
    if (op.action === "add") {
      const s = op.source;
      validateSource(s);
      // A lost HTTP response can be retried with the same form id.
      if (current && current.text === text && current.path === s.path && current.side === s.side &&
          current.from === s.from && current.to === s.to && current.excerpt === s.excerpt) {
        return { notes: readNotes(db, wtId) };
      }
      if (current) throw new Error("评审意见已更新，请重新查看。");
      db.prepare(`INSERT INTO review_notes (id, worktree_id, path, side, from_line, to_line, excerpt, body)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(op.id, wtId, s.path, s.side ?? null, s.from, s.to, s.excerpt, text);
    } else if (!current || current.revision !== op.revision) {
      throw new Error("评审意见已更新或移除，请重新查看。");
    } else if (op.action === "edit") {
      // The draft or pending turn owns the previous revision only.
      if (text !== current.text) db.prepare(`UPDATE review_notes SET body = ?, revision = revision + 1,
        queued_id = NULL, reply_id = NULL WHERE worktree_id = ? AND id = ?`).run(text, wtId, op.id);
    } else if (op.action === "remove") {
      db.prepare("DELETE FROM review_notes WHERE worktree_id = ? AND id = ?").run(wtId, op.id);
    }
    // Excerpts and opinions stay out of the global event journal and snapshots.
    store.appendEvent("review.changed", wtId, { action: op.action });
    return { notes: readNotes(db, wtId) };
  });
}

// Keep queued, in-flight and delivered notes bound to the path already written
// into their queue item or prompt so linkReviews/hasReviewSource and duplicate
// delivery guards stay intact. Only draftable notes follow file/folder renames.
export function renameReviewNotes(
  store: FlowSqliteStore,
  wtId: string,
  wtPath: string,
  change: { from: string; path: string; directory: boolean },
) {
  const from = change.from.replaceAll("\\", "/");
  const to = change.path.replaceAll("\\", "/");
  if (!from) return 0;
  const ignoreCase = process.platform === "win32" || /^(?:[a-z]:|\\\\)/i.test(wtPath);
  const before = ignoreCase ? from.toLowerCase() : from;
  return store.runInTx(() => {
    const update = store.db.prepare("UPDATE review_notes SET path = ? WHERE worktree_id = ? AND id = ?");
    let changed = 0;
    for (const note of readNotes(store.db, wtId)) {
      if (note.delivery && note.delivery.status !== "failed" && note.delivery.status !== "aborted") continue;
      const normalized = note.path.replaceAll("\\", "/");
      const candidate = ignoreCase ? normalized.toLowerCase() : normalized;
      const matched = change.directory ? candidate.startsWith(before + "/") : candidate === before;
      if (!matched) continue;
      const next = to + normalized.slice(from.length);
      if (next === note.path) continue;
      update.run(next, wtId, note.id);
      changed++;
    }
    if (changed) store.appendEvent("review.changed", wtId, { action: "rename" });
    return changed;
  });
}

export function queuedReviews(db: DatabaseSync, queuedId: string): ReviewRef[] {
  return db.prepare("SELECT worktree_id, id, revision FROM review_notes WHERE queued_id = ?").all(queuedId)
    .map(r => ({ wtId: String(r.worktree_id), id: String(r.id), revision: Number(r.revision) }));
}

// Run inside the queue/message transaction. Explicit references identify the
// draft's notes, then verify what was actually sent, including the original code.
export function linkReviews(db: DatabaseSync, sessionId: string, prompt: string, refs: ReviewRef[] | undefined,
  target: { queuedId: string } | { replyId: string }) {
  if (refs === undefined) return;
  if (!Array.isArray(refs) || refs.length > 20) throw new Error("无效的评审引用。");
  if (!refs.length) return;
  const owner = db.prepare("SELECT worktree_id FROM agent_sessions WHERE id = ?").get(sessionId);
  for (const ref of refs) {
    if (!ref || !owner || ref.wtId !== owner.worktree_id || !validId(ref.id) || !validRevision(ref.revision)) {
      throw new Error("评审意见与当前工作区不匹配。");
    }
    const note = readNotes(db, ref.wtId, ref.id)[0];
    if (!note || note.revision !== ref.revision) continue;
    const included = hasReviewBody(prompt, note) && hasReviewSource(prompt, note);
    if ("queuedId" in target && db.prepare("SELECT 1 FROM review_notes WHERE id = ? AND queued_id = ?").get(ref.id, target.queuedId)) {
      if (!included) db.prepare("UPDATE review_notes SET queued_id = NULL WHERE id = ?").run(ref.id);
      continue;
    }
    if (!included) continue;
    if (note.delivery?.status === "delivered") throw new Error("这条评审意见已经发送。");
    if (note.delivery?.status === "queued" || note.delivery?.status === "sending") {
      throw new Error("这条评审意见已在队列中或正在发送。");
    }
    db.prepare("UPDATE review_notes SET queued_id = ?, reply_id = ? WHERE worktree_id = ? AND id = ?")
      .run("queuedId" in target ? target.queuedId : null, "replyId" in target ? target.replyId : null, ref.wtId, ref.id);
  }
}

export function finishReviews(db: DatabaseSync, replyId: string) {
  // A cleanup fault must not turn a successful agent reply into a failed turn.
  // A retained row still points to the completed reply and cannot be requeued.
  try {
    db.prepare("DELETE FROM review_notes WHERE reply_id = ?").run(replyId);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ERR_SQLITE_ERROR") throw error;
  }
}
