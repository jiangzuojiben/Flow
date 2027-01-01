#!/usr/bin/env node
/**
 * Flow lightweight Playwright visual capture tool.
 *
 * Captures real page snapshots into FLOW_VISUAL_DIR (default: .flow/visual-review/<FLOW_TICKET_ID>/)
 * so Flow's auto-run and `uiReview.visualVerify.run` RPC can automatically mount them into UI Review.
 *
 * Works in two modes:
 * 1. Generic Web URL mode (--url=... or FLOW_VISUAL_URL=...): captures specified routes on any web app.
 * 2. Built-in Flow isolated worktree mode (default): boots an isolated Flow server + renderer in the
 *    current worktree (static dist or Vite dev server), imports the worktree, and captures snapshots.
 */

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { bindTestPort } from "./test-port.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const require = createRequire(import.meta.url);

const STATIC_MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".ico": "image/x-icon",
};

export function printUsage() {
  console.log([
    "Usage: node scripts/visual-capture.mjs [options]",
    "",
    "Options:",
    "  --url=<http(s)://...>      Target base URL (default: auto-boot isolated Flow worktree)",
    "  --routes=<r1,r2>           Comma-separated routes, e.g. /,/settings or home=/,review=/#review",
    "  --route=<spec>             Add a single route (repeatable)",
    "  --out=<dir>                Output directory (default: $FLOW_VISUAL_DIR or .flow/visual-review/<ticket>)",
    "  --ticket=<id>              Ticket ID used for default output dir (default: $FLOW_TICKET_ID or manual)",
    "  --suffix=<name>            Optional filename suffix, e.g. before or after (default: $FLOW_VISUAL_SUFFIX or $FLOW_VISUAL_PHASE)",
    "  --viewport=<WxH>           Viewport size (default: 1440x900)",
    "  --wait-ms=<ms>             Extra wait after page load (default: 600)",
    "  --selector=<css>           Optional CSS selector to wait for before capturing",
    "  --full-page                Capture full scrollable page",
    "  --timeout-ms=<ms>          Navigation and server startup timeout (default: 45000)",
    "  -h, --help                 Show this help message",
  ].join("\n"));
}

export function sanitizeSlug(raw, fallback = "page") {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/^[#/]+/, "")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned || fallback;
}

export function parseRouteSpec(spec, index = 0) {
  const trimmed = String(spec || "").trim();
  if (!trimmed) return null;
  const eqIdx = trimmed.indexOf("=");
  if (eqIdx > 0 && !trimmed.slice(0, eqIdx).includes("/")) {
    const label = sanitizeSlug(trimmed.slice(0, eqIdx), `page-${index + 1}`);
    const routePath = trimmed.slice(eqIdx + 1).trim() || "/";
    return { name: label, path: routePath };
  }
  const routePath = trimmed.startsWith("/") || trimmed.startsWith("#") || trimmed.startsWith("?")
    ? trimmed
    : `/${trimmed}`;
  const fallback = routePath === "/" ? "home" : `page-${index + 1}`;
  return { name: sanitizeSlug(routePath, fallback), path: routePath };
}

export function parseViewport(raw) {
  const match = /^(\d{2,5})x(\d{2,5})$/i.exec(String(raw || "").trim());
  if (!match) return { width: 1440, height: 900 };
  return {
    width: Math.max(320, Math.min(4096, Number(match[1]))),
    height: Math.max(240, Math.min(4096, Number(match[2]))),
  };
}

export function parseVisualPhase(raw) {
  const normalized = String(raw || "").trim().toLowerCase();
  return normalized === "before" || normalized === "after" ? normalized : "";
}

export function parseCaptureArgs(argv = process.argv.slice(2), env = process.env, cwd = process.cwd()) {
  const envSuffix = env.FLOW_VISUAL_SUFFIX?.trim() || parseVisualPhase(env.FLOW_VISUAL_PHASE);
  const opts = {
    help: false,
    url: env.FLOW_VISUAL_URL?.trim() || "",
    routes: [],
    outDir: env.FLOW_VISUAL_DIR?.trim() || "",
    ticketId: env.FLOW_TICKET_ID?.trim() || "manual",
    suffix: envSuffix,
    viewport: parseViewport(env.FLOW_VISUAL_VIEWPORT || "1440x900"),
    waitMs: Math.max(0, Number(env.FLOW_VISUAL_WAIT_MS ?? 600) || 600),
    selector: env.FLOW_VISUAL_SELECTOR?.trim() || "",
    fullPage: env.FLOW_VISUAL_FULL_PAGE === "1" || env.FLOW_VISUAL_FULL_PAGE === "true",
    timeoutMs: Math.max(5_000, Number(env.FLOW_VISUAL_TIMEOUT_MS ?? 45_000) || 45_000),
    cwd,
  };

  if (env.FLOW_VISUAL_ROUTES?.trim()) {
    for (const part of env.FLOW_VISUAL_ROUTES.split(",")) {
      if (part.trim()) opts.routes.push(part.trim());
    }
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--full-page") {
      opts.fullPage = true;
    } else if (arg.startsWith("--url=")) {
      opts.url = arg.slice("--url=".length).trim();
    } else if (arg.startsWith("--routes=")) {
      const items = arg.slice("--routes=".length).split(",").map(s => s.trim()).filter(Boolean);
      opts.routes = items;
    } else if (arg.startsWith("--route=")) {
      const item = arg.slice("--route=".length).trim();
      if (item) opts.routes.push(item);
    } else if (arg.startsWith("--out=")) {
      opts.outDir = arg.slice("--out=".length).trim();
    } else if (arg.startsWith("--ticket=")) {
      opts.ticketId = arg.slice("--ticket=".length).trim() || "manual";
    } else if (arg.startsWith("--suffix=")) {
      opts.suffix = arg.slice("--suffix=".length).trim();
    } else if (arg.startsWith("--viewport=")) {
      opts.viewport = parseViewport(arg.slice("--viewport=".length));
    } else if (arg.startsWith("--wait-ms=")) {
      const parsed = Number(arg.slice("--wait-ms=".length));
      if (Number.isFinite(parsed) && parsed >= 0) opts.waitMs = Math.round(parsed);
    } else if (arg.startsWith("--selector=")) {
      opts.selector = arg.slice("--selector=".length).trim();
    } else if (arg.startsWith("--timeout-ms=")) {
      const parsed = Number(arg.slice("--timeout-ms=".length));
      if (Number.isFinite(parsed) && parsed >= 1000) opts.timeoutMs = Math.round(parsed);
    }
  }

  const parsedRoutes = (opts.routes.length ? opts.routes : ["/"])
    .map((spec, idx) => parseRouteSpec(spec, idx))
    .filter(Boolean);

  const safeTicket = sanitizeSlug(opts.ticketId, "manual");
  const resolvedOutDir = opts.outDir
    ? resolve(cwd, opts.outDir)
    : resolve(cwd, ".flow", "visual-review", safeTicket);

  return {
    ...opts,
    routes: parsedRoutes,
    outDir: resolvedOutDir,
    suffix: opts.suffix ? sanitizeSlug(opts.suffix, "") : "",
  };
}

export function buildOutputFilename(routeName, suffix, usedNames) {
  const base = suffix ? `${routeName}-${suffix}` : routeName;
  let candidate = `${base}.png`;
  let counter = 2;
  while (usedNames.has(candidate.toLowerCase())) {
    candidate = `${base}-${counter}.png`;
    counter += 1;
  }
  usedNames.add(candidate.toLowerCase());
  return candidate;
}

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
      // Ignore already exited child
    }
  }
}

async function freePort(except) {
  const server = http.createServer();
  const port = await bindTestPort(server, except);
  await new Promise(res => server.close(res));
  return port;
}

function probeHttpOnce(url, timeoutMs = 1500) {
  return new Promise(resolveProbe => {
    const req = http.get(url, { agent: false, timeout: timeoutMs }, res => {
      res.resume();
      const status = res.statusCode ?? 0;
      resolveProbe({ ok: status > 0 && status < 500, status });
    });
    req.on("timeout", () => {
      req.destroy();
      resolveProbe({ ok: false, error: "timeout" });
    });
    req.on("error", err => {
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
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url} (${lastInfo})`);
}

async function startStaticRenderer(distDir, port) {
  const resolvedRoot = resolve(distDir);
  const server = http.createServer((req, res) => {
    const reqPath = decodeURIComponent((req.url || "/").split("?")[0]);
    const cleanRel = reqPath.replace(/^\/+/, "");
    let filePath = resolve(resolvedRoot, cleanRel || "index.html");
    if (!filePath.startsWith(resolvedRoot) || !existsSync(filePath) || statSync(filePath).isDirectory()) {
      filePath = join(resolvedRoot, "index.html");
    }
    try {
      const data = readFileSync(filePath);
      const mime = STATIC_MIME[extname(filePath).toLowerCase()] || "application/octet-stream";
      res.writeHead(200, { "Content-Type": mime });
      res.end(data);
    } catch {
      res.writeHead(404);
      res.end("Not Found");
    }
  });
  await new Promise((res, rej) => {
    server.once("error", rej);
    server.listen(port, "127.0.0.1", () => res());
  });
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise(res => {
      server.closeAllConnections?.();
      server.close(() => res());
    }),
  };
}

async function startFlowIsolatedEnvironment(cwd, timeoutMs) {
  const tempDir = mkdtempSync(join(tmpdir(), "flow-visual-capture-"));
  const dataDir = join(tempDir, "runtime");
  mkdirSync(dataDir, { recursive: true });
  const children = [];
  let inProcessServer = null;
  let staticServer = null;

  const cleanup = async () => {
    for (const child of children) killProcessTree(child);
    if (staticServer) await staticServer.close().catch(() => {});
    if (inProcessServer) await inProcessServer.close().catch(() => {});
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
  };

  try {
    const serverPort = await freePort();
    const rendererPort = await freePort(serverPort);
    const serverUrl = `http://127.0.0.1:${serverPort}`;

    const builtServerPath = resolve(cwd, "apps/server/dist/server.js");
    if (existsSync(builtServerPath)) {
      const mod = await import(pathToFileURL(builtServerPath).href);
      inProcessServer = await mod.createFlowServer({ port: serverPort, dataDir });
    } else {
      const tsxCli = resolve(cwd, "node_modules/tsx/dist/cli.mjs");
      if (!existsSync(tsxCli)) {
        throw new Error("未找到 apps/server/dist/server.js 或 tsx，请先在工作区安装依赖或执行 npm run build");
      }
      const serverChild = spawn(process.execPath, [tsxCli, "apps/server/src/index.ts"], {
        cwd,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          FLOW_SERVER_PORT: String(serverPort),
          FLOW_DATA_DIR: dataDir,
        },
      });
      children.push(serverChild);
      await waitForUrl(`${serverUrl}/api/health`, timeoutMs);
    }

    if (process.env.FLOW_VISUAL_IMPORT_WORKTREE !== "0") {
      try {
        await fetch(`${serverUrl}/api/command`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ type: "project.import", repoPath: cwd }),
          signal: AbortSignal.timeout(10_000),
        });
      } catch {
        // Non-fatal: still capture even if project import cannot run
      }
    }

    const builtRendererIndex = resolve(cwd, "apps/desktop/dist/index.html");
    let rendererUrl;
    if (existsSync(builtRendererIndex)) {
      staticServer = await startStaticRenderer(resolve(cwd, "apps/desktop/dist"), rendererPort);
      rendererUrl = staticServer.url;
    } else {
      const desktopRequire = createRequire(resolve(cwd, "apps/desktop/package.json"));
      const viteCli = resolve(dirname(desktopRequire.resolve("vite/package.json")), "bin/vite.js");
      const viteChild = spawn(
        process.execPath,
        [viteCli, "--host", "127.0.0.1", "--port", String(rendererPort), "--strictPort"],
        {
          cwd: resolve(cwd, "apps/desktop"),
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      children.push(viteChild);
      rendererUrl = `http://127.0.0.1:${rendererPort}`;
      await waitForUrl(rendererUrl, timeoutMs);
    }

    return { serverUrl, rendererUrl, tempDir, cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

async function launchBrowserSession({ viewport, serverUrl, tempDir, timeoutMs }) {
  const pw = await import("playwright-core");
  const launchAttempts = [];
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    launchAttempts.push({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, headless: true });
  }
  launchAttempts.push({ headless: true });
  if (process.platform === "win32") {
    launchAttempts.push({ channel: "msedge", headless: true }, { channel: "chrome", headless: true });
  } else {
    launchAttempts.push({ channel: "chrome", headless: true }, { channel: "msedge", headless: true });
  }

  for (const launchOpts of launchAttempts) {
    try {
      const browser = await pw.chromium.launch(launchOpts);
      const context = await browser.newContext({ viewport });
      const page = await context.newPage();
      if (serverUrl) {
        await page.addInitScript(url => {
          window.flowDesktop = window.flowDesktop || {
            getServerUrl: async () => url,
          };
        }, serverUrl);
      }
      return {
        page,
        close: async () => {
          await context.close().catch(() => {});
          await browser.close().catch(() => {});
        },
      };
    } catch {
      // Try next browser binary or Electron fallback
    }
  }

  // Fallback to Playwright Electron (always installed in Flow's devDependencies)
  const electronBinary = require("electron");
  const electronDir = tempDir || mkdtempSync(join(tmpdir(), "flow-visual-electron-"));
  const ownTemp = !tempDir;
  const entryPath = join(electronDir, "visual-capture-electron.cjs");
  writeFileSync(
    entryPath,
    [
      'const { app, BrowserWindow } = require("electron");',
      "app.whenReady().then(() => {",
      "  const win = new BrowserWindow({",
      `    width: ${viewport.width},`,
      `    height: ${viewport.height},`,
      "    show: false,",
      "    webPreferences: { contextIsolation: false, nodeIntegration: false },",
      "  });",
      '  win.loadURL("about:blank");',
      "});",
      'app.on("window-all-closed", () => app.quit());',
    ].join("\n"),
    "utf8",
  );
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await pw._electron.launch({
    executablePath: electronBinary,
    env,
    timeout: timeoutMs,
    args: [entryPath, `--user-data-dir=${join(electronDir, "profile")}`],
  });
  const page = await app.firstWindow();
  await app.evaluate(({ BrowserWindow }, size) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (win) win.setContentSize(size.width, size.height);
  }, viewport).catch(() => {});
  if (serverUrl) {
    await page.context().addInitScript(url => {
      window.flowDesktop = window.flowDesktop || {
        getServerUrl: async () => url,
      };
    }, serverUrl);
  }
  return {
    page,
    close: async () => {
      await app.close().catch(() => {});
      if (ownTemp) rmSync(electronDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
    },
  };
}

export async function runVisualCapture(rawOptions) {
  const opts = rawOptions;
  mkdirSync(opts.outDir, { recursive: true });

  let isolated = null;
  let browserSession = null;
  try {
    let baseUrl = opts.url;
    if (!baseUrl) {
      isolated = await startFlowIsolatedEnvironment(opts.cwd, opts.timeoutMs);
      baseUrl = isolated.rendererUrl;
    }

    browserSession = await launchBrowserSession({
      viewport: opts.viewport,
      serverUrl: isolated?.serverUrl,
      tempDir: isolated?.tempDir,
      timeoutMs: opts.timeoutMs,
    });
    const { page } = browserSession;
    page.setDefaultTimeout(opts.timeoutMs);

    const usedNames = new Set();
    const captured = [];
    for (const route of opts.routes) {
      const targetUrl = new URL(route.path, baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`).toString();
      await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: opts.timeoutMs });
      await page.waitForLoadState("networkidle", { timeout: Math.min(4_000, opts.timeoutMs) }).catch(() => {});
      if (opts.selector) {
        await page.locator(opts.selector).first().waitFor({ state: "visible", timeout: opts.timeoutMs });
      }
      if (opts.waitMs > 0) {
        await new Promise(r => setTimeout(r, opts.waitMs));
      }
      const filename = buildOutputFilename(route.name, opts.suffix, usedNames);
      const outputPath = join(opts.outDir, filename);
      await page.screenshot({ path: outputPath, fullPage: opts.fullPage, type: "png" });
      captured.push({ route: route.path, file: filename, path: outputPath });
      console.log(`[visual-capture] ${route.path} -> ${outputPath}`);
    }
    return { outDir: opts.outDir, captured };
  } finally {
    if (browserSession) await browserSession.close().catch(() => {});
    if (isolated) await isolated.cleanup().catch(() => {});
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === __filename;
if (isMain) {
  const opts = parseCaptureArgs();
  if (opts.help) {
    printUsage();
    process.exit(0);
  }
  runVisualCapture(opts).catch(err => {
    console.error("[visual-capture] Failed:", err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
