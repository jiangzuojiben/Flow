import { execFileSync, spawn } from "node:child_process";
import http from "node:http";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");
const require = createRequire(import.meta.url);

const SERVER_PORT = process.env.FLOW_SERVER_PORT || "4317";
const RENDERER_PORT = process.env.FLOW_RENDERER_PORT || "5173";
const SERVER_URL = `http://127.0.0.1:${SERVER_PORT}`;
const RENDERER_URL = `http://127.0.0.1:${RENDERER_PORT}`;

const children = [];
let cleanedUp = false;

function killProcessTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform === "win32" && child.pid) {
      execFileSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    } else {
      child.kill("SIGTERM");
    }
  } catch {
    try {
      child.kill();
    } catch {
      // Already exited
    }
  }
}

function cleanup() {
  if (cleanedUp) return;
  cleanedUp = true;
  for (const child of children) {
    killProcessTree(child);
  }
}

function spawnManaged(label, cmd, args, opts = {}) {
  const child = spawn(cmd, args, {
    cwd: root,
    stdio: ["ignore", "inherit", "inherit"],
    shell: false,
    ...opts,
  });
  children.push(child);
  child.on("error", (err) => {
    console.error(`[dev] ${label} failed to start:`, err);
  });
  child.on("exit", (code, signal) => {
    if (signal) {
      console.log(`[dev] ${label} terminated by signal ${signal}`);
    } else if (code && code !== 0) {
      console.log(`[dev] ${label} exited with code ${code}`);
    }
  });
  return child;
}

function probeHttpOnce(url, timeoutMs = 1500) {
  return new Promise((resolveProbe) => {
    const req = http.get(url, { agent: false, timeout: timeoutMs }, (res) => {
      res.resume();
      const status = res.statusCode ?? 0;
      resolveProbe({ ok: status > 0 && status < 500, status });
    });
    req.on("timeout", () => {
      req.destroy();
      resolveProbe({ ok: false, error: "timeout" });
    });
    req.on("error", (err) => {
      resolveProbe({ ok: false, error: err.code || err.message });
    });
  });
}

async function waitForUrl(url, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  let lastInfo = "";
  while (Date.now() < deadline) {
    const res = await probeHttpOnce(url, 1500);
    if (res.ok) return;
    lastInfo = res.error ? `error=${res.error}` : `status=${res.status}`;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url} (last: ${lastInfo})`);
}

process.on("SIGINT", () => {
  cleanup();
  process.exit(0);
});
process.on("SIGTERM", () => {
  cleanup();
  process.exit(0);
});

try {
  console.log("[dev] Building Flow CLI and command schema...");
  await import("./build-cli.mjs");
  console.log("[dev] Building Electron main/preload bridge...");
  await new Promise((res, rej) => {
    const b = spawn(process.execPath, ["apps/desktop/scripts/build-electron.mjs"], {
      cwd: root,
      stdio: "inherit",
    });
    b.on("exit", (code) =>
      code === 0 ? res() : rej(new Error(`build-electron exited ${code}`))
    );
  });

  const tsxCli = resolve(root, "node_modules/tsx/dist/cli.mjs");
  const desktopRequire = createRequire(resolve(root, "apps/desktop/package.json"));
  const viteCli = resolve(dirname(desktopRequire.resolve("vite/package.json")), "bin/vite.js");

  console.log(`[dev] Starting @flow/server on ${SERVER_URL} ...`);
  spawnManaged("server", process.execPath, [tsxCli, "watch", "apps/server/src/index.ts"], {
    env: { ...process.env, FLOW_SERVER_PORT: SERVER_PORT },
  });
  await waitForUrl(`${SERVER_URL}/api/health`);

  console.log(`[dev] Starting Vite renderer on ${RENDERER_URL} ...`);
  spawnManaged(
    "renderer",
    process.execPath,
    [viteCli, "--host", "127.0.0.1", "--port", RENDERER_PORT, "--strictPort"],
    {
      cwd: resolve(root, "apps/desktop"),
    }
  );
  await waitForUrl(RENDERER_URL);

  // Launch local electron binary directly and strip ELECTRON_RUN_AS_NODE
  const electronBinary = require("electron");
  const electronEnv = {
    ...process.env,
    FLOW_SERVER_URL: SERVER_URL,
    FLOW_RENDERER_URL: RENDERER_URL,
  };
  delete electronEnv.ELECTRON_RUN_AS_NODE;

  const extraArgs = process.argv.slice(2);
  console.log(`[dev] Launching Electron Desktop Shell (${electronBinary})...`);
  const electronChild = spawnManaged(
    "electron",
    electronBinary,
    ["apps/desktop/dist-electron/main.cjs", ...extraArgs],
    {
      env: electronEnv,
    }
  );

  electronChild.on("exit", (code, signal) => {
    console.log(
      `[dev] Electron Desktop Shell exited (code=${code ?? "null"}, signal=${signal ?? "none"}). Cleaning up...`
    );
    cleanup();
    process.exit(code ?? 0);
  });
} catch (err) {
  console.error("[dev] Startup failed:", err);
  cleanup();
  process.exit(1);
}
