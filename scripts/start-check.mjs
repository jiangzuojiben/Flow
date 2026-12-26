import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindTestPort } from "./test-port.mjs";

const dir = mkdtempSync(join(tmpdir(), "flow-start-"));
async function freePort(except) {
  const server = createServer();
  const port = await bindTestPort(server, except);
  await new Promise(resolve => server.close(resolve));
  return String(port);
}

try {
  const dev = process.argv.includes("--dev");
  const serverPort = await freePort();
  const env = {
    ...process.env, ELECTRON_RUN_AS_NODE: "1", FLOW_SERVER_PORT: serverPort,
    FLOW_RENDERER_PORT: await freePort(Number(serverPort)), FLOW_DATA_DIR: join(dir, "runtime"),
  };
  delete env.FLOW_SERVER_URL;
  delete env.FLOW_RENDERER_URL;
  delete env.FLOW_E2E;
  const child = spawn(process.execPath, [
    dev ? "scripts/dev.mjs" : "scripts/start.mjs", "--smoke-test", "--user-data-dir=" + join(dir, "profile"),
  ], { env, windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; process.stdout.write(chunk); });
  const [code] = await once(child, "close");
  assert.equal(code, 0);
  assert.ok(output.includes("SMOKE_TEST_OK"));
  assert.ok(output.includes("127.0.0.1:" + env.FLOW_SERVER_PORT));
  if (!dev) assert.ok(output.includes("SERVER_CLOSED code=0"));
  assert.ok(existsSync(join(env.FLOW_DATA_DIR, "state.sqlite")));
  const url = "http://127.0.0.1:" + env.FLOW_SERVER_PORT;
  await assert.rejects(fetch(url + "/api/health", { signal: AbortSignal.timeout(1200) }));
  console.log("Flow startup and shutdown checks passed");
} finally {
  rmSync(dir, { force: true, recursive: true, maxRetries: 8, retryDelay: 180 });
}
