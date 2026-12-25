import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");

const SERVER_PORT = process.env.FLOW_SERVER_PORT || "4317";
const RENDERER_PORT = process.env.FLOW_RENDERER_PORT || "5173";
const SERVER_URL = `http://127.0.0.1:${SERVER_PORT}`;
const RENDERER_URL = `http://127.0.0.1:${RENDERER_PORT}`;

const children = [];

function spawnManaged(label, cmd, args, opts = {}) {
  const child = spawn(cmd, args, {
    cwd: root,
    stdio: "inherit",
    shell: process.platform === "win32",
    ...opts,
  });
  children.push(child);
  child.on("exit", (code) => {
    if (code && code !== 0) {
      console.log(`[dev] ${label} exited with code ${code}`);
    }
  });
  return child;
}

async function waitForUrl(url, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok || res.status < 500) return;
    } catch {
      // Waiting
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function cleanup() {
  for (const child of children) {
    if (!child.killed) {
      try {
        child.kill();
      } catch {
        // Ignore
      }
    }
  }
}

process.on("SIGINT", () => {
  cleanup();
  process.exit(0);
});
process.on("SIGTERM", () => {
  cleanup();
  process.exit(0);
});

console.log("[dev] Building Electron main/preload bridge...");
await new Promise((res, rej) => {
  const b = spawn("node", ["apps/desktop/scripts/build-electron.mjs"], {
    cwd: root,
    stdio: "inherit",
  });
  b.on("exit", (code) => (code === 0 ? res() : rej(new Error(`build-electron exited ${code}`))));
});

console.log(`[dev] Starting @flow/server on ${SERVER_URL} ...`);
spawnManaged("server", "npx", ["tsx", "watch", "apps/server/src/index.ts"], {
  env: { ...process.env, FLOW_SERVER_PORT: SERVER_PORT },
});
await waitForUrl(`${SERVER_URL}/api/health`);

console.log(`[dev] Starting Vite renderer on ${RENDERER_URL} ...`);
spawnManaged("renderer", "npm", ["run", "dev:renderer", "-w", "@flow/desktop"]);
await waitForUrl(RENDERER_URL);

console.log("[dev] Launching Electron Desktop Shell...");
const electronChild = spawnManaged("electron", "npx", ["electron", "apps/desktop/dist-electron/main.cjs"], {
  env: {
    ...process.env,
    FLOW_SERVER_URL: SERVER_URL,
    FLOW_RENDERER_URL: RENDERER_URL,
  },
});

electronChild.on("exit", () => {
  cleanup();
  process.exit(0);
});
