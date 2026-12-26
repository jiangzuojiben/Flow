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

export async function syncCopies(current: Map<string, Attachment>, ownsIndex: () => boolean) {
  if (!current.size && (typeof indexedDB === "undefined" ||
      indexedDB.databases && !(await indexedDB.databases()).some(db => db.name === database))) {
    return new Set<Attachment>();
  }
  const db = await open();
  try {
    const existing = await transact(db, "readwrite", files => {
      const keys = files.getAllKeys();
      keys.onsuccess = () => {
        // Opening the database is asynchronous. A newer index may already
        // reference a file this older cleanup was going to delete.
        if (!ownsIndex()) { files.transaction.abort(); return; }
        for (const key of keys.result) if (typeof key !== "string" || !current.has(key)) files.delete(key);
      };
      return keys;
    });
    // Keys are immutable. Commit new files independently so one full-volume
    // failure doesn't undo a removal or lose the other, smaller files.
    const saved = new Set(existing);
    const failed = new Set<Attachment>();
    for (const [key, file] of current) {
      if (saved.has(key) || file.unavailable) continue;
      try { await transact(db, "readwrite", files => files.put(file, key)); }
      catch { failed.add(file); }
    }
    return failed;
  } finally { db.close(); }
}
