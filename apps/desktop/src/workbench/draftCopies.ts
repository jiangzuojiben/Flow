import type { Attachment } from "./desk";

// Keep large, opt-in copies outside the synchronous preferences/text quota.
// This database belongs exclusively to drafts, never to sessions or their queues.
const database = "flow.prompt-attachments.v1";
const store = "files";

function open() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(database, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(store);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

function transact<T>(db: IDBDatabase, mode: IDBTransactionMode, start: (files: IDBObjectStore) => IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(store, mode);
    tx.onabort = () => reject(tx.error);
    const request = start(tx.objectStore(store));
    // A successful put can still be rolled back at commit (e.g. quota).
    tx.oncomplete = () => resolve(request.result);
  });
}

export async function readCopies(keys: string[]) {
  const db = await open();
  try {
    const values = await Promise.all(keys.map(key =>
      transact<unknown>(db, "readonly", files => files.get(key)).catch(() => undefined)));
    return new Map(keys.map((key, i) => [key, values[i]]));
  } finally { db.close(); }
}

// Staging is append-only. An interrupted save must leave the last committed
// files readable, even if one of the new puts is refused at transaction commit.
export async function stageCopies(current: Map<string, Attachment>, canWrite: () => boolean) {
  const db = await open();
  try {
    // A superseded batch can stop between files. Unstarted writes must not
    // receive credit for an earlier transaction's successful completion.
    const unwritten = new Set(current.values());
    for (const [key, file] of current) {
      // Consent can be withdrawn while opening the DB or committing a put.
      if (!canWrite()) break;
      try {
        await transact(db, "readwrite", files => files.put(file, key));
        unwritten.delete(file);
      } catch { /* Keep the missing slot and try the next file. */ }
    }
    return unwritten;
  } finally { db.close(); }
}

export async function pruneCopies(keep: Set<string>, ownsIndex: () => boolean) {
  if (typeof indexedDB === "undefined") throw new Error("无法访问本机草稿附件");
  if (indexedDB.databases && !(await indexedDB.databases()).some(db => db.name === database)) return;
  const db = await open();
  try {
    await transact(db, "readwrite", files => {
      const keys = files.getAllKeys();
      keys.onsuccess = () => {
        // Opening the database is asynchronous. A newer index may already
        // reference a file this older cleanup was going to delete.
        if (!ownsIndex()) { files.transaction.abort(); return; }
        try {
          for (const key of keys.result) if (typeof key !== "string" || !keep.has(key)) files.delete(key);
        } catch { files.transaction.abort(); }
      };
      return keys;
    });
  } finally { db.close(); }
}
