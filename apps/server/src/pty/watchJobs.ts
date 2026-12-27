import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as pause } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type { CmdJob } from "./cmdJob.js";

// A single observer for this shutdown, outside the PTYs and their jobs.
// There is no listener or command channel after handoff. It cannot assign
// or stop processes. Wait for the whole original group to become empty.
process.once("message", async ({ database, ids }: { database: string; ids: string[] }) => {
  const source = new URL(import.meta.url.endsWith(".ts") ? "./cmdJob.ts" : "./cmdJob.js", import.meta.url);
  const { observeCmdJob } = await import(source.href);
  const jobs = new Map<string, CmdJob>();
  const drained: string[] = [];
  for (const id of ids) {
    const job = observeCmdJob(id);
    if (!job) continue;
    // A normal shutdown can finish stopping the CLI while we start.
    // Return that proof to the still-open database. Never reopen it from
    // the observer after the caller has already been told it can clean up.
    if (job.empty()) {
      drained.push(id);
      job.release();
    } else jobs.set(id, job);
  }
  const file = pathToFileURL(database);
  file.searchParams.set("mode", "rw"); // Never recreate a removed runtime.
  try {
    const acknowledged = await new Promise<boolean>(resolve => {
      process.once("message", reply => resolve(reply === "observe"));
      process.once("disconnect", () => resolve(false));
      process.send?.({ opened: [...jobs.keys()], drained });
    });
    if (!acknowledged) return;
    while (jobs.size && existsSync(database)) {
      for (const [id, job] of jobs) {
        if (!job.empty()) continue;
        const db = new DatabaseSync(file.href, { timeout: 1500 });
        try {
          db.prepare("UPDATE cli_launches SET ended_at = ? WHERE terminal_id = ? AND observer_pid = ? AND ended_at IS NULL")
            .run(Date.now(), id, process.pid);
        } catch {
          continue; // The next pass can retry a busy database.
        } finally { db.close(); }
        job.release();
        jobs.delete(id);
      }
      if (jobs.size) await pause(500);
    }
  } finally {
    for (const job of jobs.values()) job.release();
  }
});
