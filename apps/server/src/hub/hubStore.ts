import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TeamMemberRecord, TeamTicketRecord, TicketAttachmentPayload } from "@flow/shared";
import { metadata, prepareAttachments } from "../tickets/attachments.js";
import { required, validateTicket, validateTicketData } from "../tickets/ticketData.js";
import type { TicketAttachmentDeletion, TicketData, TicketUpload } from "../tickets/ticketRepository.js";

export class HubError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const digest = (value: string) => createHash("sha256").update(value).digest();

export class HubStore {
  readonly db: DatabaseSync;
  readonly pairCode: string;
  readonly hubName: string;

  constructor(dataDir: string, name?: string, code?: string) {
    mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(join(dataDir, "hub.sqlite"));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS hub_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS hub_members (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, handle TEXT NOT NULL UNIQUE, avatar_index INTEGER,
        token_hash BLOB NOT NULL UNIQUE, created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
        member_key_hash BLOB UNIQUE
      );
      CREATE TABLE IF NOT EXISTS hub_epics (
        project_key TEXT NOT NULL, id TEXT NOT NULL, record_json TEXT NOT NULL,
        PRIMARY KEY(project_key, id)
      );
      CREATE TABLE IF NOT EXISTS hub_tickets (
        project_key TEXT NOT NULL, id TEXT NOT NULL, record_json TEXT NOT NULL,
        PRIMARY KEY(project_key, id)
      );
      CREATE TABLE IF NOT EXISTS hub_attachments (
        project_key TEXT NOT NULL, ticket_id TEXT NOT NULL, id TEXT NOT NULL,
        meta_json TEXT NOT NULL, payload_json TEXT NOT NULL,
        PRIMARY KEY(project_key, ticket_id, id),
        FOREIGN KEY(project_key, ticket_id) REFERENCES hub_tickets(project_key, id) ON DELETE CASCADE
      );
    `);
    this.pairCode = code?.trim() || this.meta("pair_code") || randomBytes(6).toString("hex").toUpperCase();
    this.hubName = name?.trim() || this.meta("hub_name") || "Flow Team Hub";
    this.setMeta("pair_code", this.pairCode);
    this.setMeta("hub_name", this.hubName);
  }

  private meta(key: string) {
    return this.db.prepare("SELECT value FROM hub_meta WHERE key=?").get(key)?.value as string | undefined;
  }

  private setMeta(key: string, value: string) {
    this.db.prepare("INSERT OR REPLACE INTO hub_meta VALUES (?,?)").run(key, value);
  }

  authenticate(token?: string) {
    return token ? this.db.prepare("SELECT id FROM hub_members WHERE token_hash=?").get(digest(token))?.id as string | undefined : undefined;
  }

  pair(input: { code: string; name?: string; memberName?: string; avatarIndex?: number; memberKey?: string }) {
    if (typeof input.code !== "string" || !timingSafeEqual(digest(input.code.trim()), digest(this.pairCode))) {
      throw new HubError(403, "配对码无效");
    }
    const name = required(input.memberName ?? input.name, "成员昵称");
    const avatar = input.avatarIndex ?? 0;
    if (name.length > 80 || !Number.isSafeInteger(avatar) || avatar < 0) throw new HubError(400, "昵称或头像无效");
    const token = randomBytes(32).toString("base64url");
    const now = new Date().toISOString();
    const key = input.memberKey ? digest(input.memberKey) : null;
    const previous = key && this.db.prepare("SELECT id FROM hub_members WHERE member_key_hash=?").get(key);
    const id = previous ? String(previous.id) : randomUUID();
    const handle = name.toLowerCase().replace(/[^\p{L}\p{N}_-]+/gu, "-") + "-" + id.slice(0, 6);
    this.db.prepare(`INSERT INTO hub_members VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name, avatar_index=excluded.avatar_index,
      token_hash=excluded.token_hash, last_seen_at=excluded.last_seen_at`)
      .run(id, name, handle, avatar, digest(token), now, now, key);
    return { id, token };
  }

  touch(id: string) {
    this.db.prepare("UPDATE hub_members SET last_seen_at=? WHERE id=?").run(new Date().toISOString(), id);
  }

  members(online: Set<string>): TeamMemberRecord[] {
    return this.db.prepare("SELECT id,name,handle,avatar_index,last_seen_at FROM hub_members ORDER BY created_at").all()
      .map(row => ({
        id: String(row.id), name: String(row.name), handle: String(row.handle), avatarIndex: Number(row.avatar_index),
        lastSeenAt: String(row.last_seen_at), online: online.has(String(row.id)),
      }));
  }

  load(key: string): TicketData {
    const records = (table: string) => this.db.prepare(`SELECT record_json FROM ${table} WHERE project_key=?`)
      .all(key).map(row => JSON.parse(String(row.record_json)));
    const tickets = (records("hub_tickets") as TeamTicketRecord[]).map(ticket =>
      ticket.kind === undefined ? { ...ticket, kind: "feature" as const } : ticket
    );
    return { epics: records("hub_epics"), tickets, revision: this.meta("rev:" + key) ?? "0" };
  }

  save(
    key: string,
    input: TicketData & {
      expectedRevision?: string;
      attachments?: TicketUpload[];
      deletedAttachments?: TicketAttachmentDeletion[];
    },
  ) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.meta("rev:" + key) ?? "0";
      if (String(input.expectedRevision ?? input.revision) !== current) {
        throw new HubError(409, "团队单子已更新，请同步后重试");
      }
      const { epics, tickets } = validateTicketData(input, key);
      const uploads = input.attachments ?? [];
      if (!Array.isArray(uploads)) throw new Error("附件列表无效");
      const pending = new Map<string, TicketUpload[]>();
      for (const upload of uploads) {
        const group = pending.get(upload.ticketId) ?? [];
        group.push(upload);
        pending.set(upload.ticketId, group);
      }
      const deletions = input.deletedAttachments ?? [];
      if (!Array.isArray(deletions)) throw new Error("待删除附件列表无效");
      const pendingDeletes = new Map<string, Set<string>>();
      for (const item of deletions) {
        if (!item || typeof item !== "object") throw new Error("待删除附件格式无效");
        const tid = required(item.ticketId, "附件所属单号");
        const aid = required(item.attachmentId, "待删除附件编号");
        const set = pendingDeletes.get(tid) ?? new Set<string>();
        set.add(aid);
        pendingDeletes.set(tid, set);
      }
      for (const ticket of tickets) required(ticket.assignee, "负责人");
      for (const [table, rows] of [["hub_epics", epics], ["hub_tickets", tickets]] as const) {
        const remove = this.db.prepare(`DELETE FROM ${table} WHERE project_key=? AND id=?`);
        const ids = new Set(rows.map(r => r.id));
        for (const row of this.db.prepare(`SELECT id FROM ${table} WHERE project_key=?`).all(key)) {
          if (!ids.has(String(row.id))) remove.run(key, row.id);
        }
        // REPLACE would cascade-delete the attachments on ordinary status changes.
        const upsert = this.db.prepare(`INSERT INTO ${table} VALUES (?,?,?)
          ON CONFLICT(project_key,id) DO UPDATE SET record_json=excluded.record_json
          WHERE record_json <> excluded.record_json`);
        for (const row of rows) upsert.run(key, row.id, JSON.stringify(row));
      }

      const removeAttachment = this.db.prepare(
        "DELETE FROM hub_attachments WHERE project_key=? AND ticket_id=? AND id=?"
      );
      const insert = this.db.prepare("INSERT INTO hub_attachments VALUES (?,?,?,?,?)");
      const list = this.db.prepare("SELECT id,meta_json FROM hub_attachments WHERE project_key=? AND ticket_id=?");
      for (const ticket of tickets) {
        const toDelete = pendingDeletes.get(ticket.id);
        if (toDelete) {
          pendingDeletes.delete(ticket.id);
          for (const attachmentId of toDelete) {
            if (!removeAttachment.run(key, ticket.id, attachmentId).changes) {
              throw new HubError(404, "找不到要删除的附件");
            }
          }
        }
        const files = pending.get(ticket.id);
        if (files) {
          pending.delete(ticket.id);
          const existingIds = new Set(list.all(key, ticket.id).map(row => String(row.id)));
          for (const file of prepareAttachments(files, files.map(f => f.id))) {
            if (existingIds.has(file.id)) throw new Error("附件编号重复");
            insert.run(key, ticket.id, file.id, JSON.stringify(metadata([file])[0]), JSON.stringify(file));
          }
        }
        const saved = list.all(key, ticket.id);
        const expected = ticket.attachments ?? [];
        if (saved.length !== expected.length || saved.some(row =>
          row.meta_json !== JSON.stringify(expected.find(a => a.id === row.id)))) {
          throw new Error("附件内容与单子不一致");
        }
      }
      if (pending.size) throw new Error("找不到附件所属单子");
      if (pendingDeletes.size) throw new Error("找不到待删除附件所属单子");
      const revision = String(Number(current) + 1);
      this.setMeta("rev:" + key, revision);
      this.db.exec("COMMIT");
      return { ok: true, revision };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  deleteAttachment(key: string, ticketId: string, attachmentId: string, expectedRevision?: string) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.meta("rev:" + key) ?? "0";
      if (expectedRevision !== undefined && String(expectedRevision) !== current) {
        throw new HubError(409, "团队单子已更新，请同步后重试");
      }
      const row = this.db.prepare("SELECT record_json FROM hub_tickets WHERE project_key=? AND id=?")
        .get(key, ticketId);
      if (!row) throw new HubError(404, `找不到单子 ${ticketId}`);
      const ticket = JSON.parse(String(row.record_json)) as TeamTicketRecord;
      const existing = ticket.attachments ?? [];
      if (!existing.some(a => a.id === attachmentId)) throw new HubError(404, "找不到附件");
      if (!this.db.prepare("DELETE FROM hub_attachments WHERE project_key=? AND ticket_id=? AND id=?")
        .run(key, ticketId, attachmentId).changes) {
        throw new HubError(404, "找不到附件");
      }
      const nextAttachments = existing.filter(a => a.id !== attachmentId);
      const updated = validateTicket({
        ...ticket,
        attachments: nextAttachments.length ? nextAttachments : undefined,
        updatedAt: new Date().toISOString(),
      });
      this.db.prepare("UPDATE hub_tickets SET record_json=? WHERE project_key=? AND id=?")
        .run(JSON.stringify(updated), key, ticketId);
      const revision = String(Number(current) + 1);
      this.setMeta("rev:" + key, revision);
      this.db.exec("COMMIT");
      return { ok: true, revision, deletedId: attachmentId, ticket: updated };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  attachment(key: string, ticket: string, id: string): TicketAttachmentPayload {
    const row = this.db.prepare("SELECT payload_json FROM hub_attachments WHERE project_key=? AND ticket_id=? AND id=?")
      .get(key, ticket, id);
    if (!row) throw new HubError(404, "找不到附件");
    return JSON.parse(String(row.payload_json));
  }
}
