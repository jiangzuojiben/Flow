import { homedir } from "node:os";
import { join } from "node:path";
import { createFlowServer } from "./server.js";

export * from "./server.js";
export * from "./db/sqliteStore.js";
export * from "./git/worktreeManager.js";
export * from "./pty/ptyManager.js";

const isMain =
  process.argv[1] &&
  (process.argv[1].endsWith("index.ts") || process.argv[1].endsWith("index.js"));

if (isMain) {
  const port = Number(process.env.FLOW_SERVER_PORT || 4317);
  const dataDir = process.env.FLOW_DATA_DIR || join(homedir(), ".flow-ade");

  createFlowServer({ dataDir, port })
    .then((srv) => {
      console.log(`[flow-server] listening on http://${srv.host}:${srv.port} (data: ${dataDir})`);
      let closing = false;
      const shutdown = async () => {
        if (closing) return;
        closing = true;
        await srv.close();
        process.exit(0);
      };
      if (process.env.FLOW_MANAGED_SERVER === "1") {
        process.on("message", msg => { if (msg === "flow:shutdown") void shutdown(); });
        process.once("disconnect", shutdown);
        if (!process.connected) void shutdown();
      }
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
    })
    .catch((err) => {
      console.error("[flow-server] failed to start:", err);
      process.exit(1);
    });
}
