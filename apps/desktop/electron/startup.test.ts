import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkNodeRuntime,
  classifyStartupFailure,
  extractLaunchDirectory,
  formatDiagnosticsReport,
  isAllowedStartupUrl,
  parseNodeMajorVersion,
  probeServerEndpoint,
  redactDiagnosticLine,
  resolveNodeCandidatePaths,
  StartupLogBuffer,
  type StartupState,
} from "./startup.js";

const tempDirs: string[] = [];

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "flow-startup-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("electron startup diagnostics and helpers", () => {
  it("extracts launch directory from --open flag or positional argument", () => {
    const dir = makeTempDir();
    expect(extractLaunchDirectory(["electron.exe", "main.cjs", `--open=${dir}`])).toBe(dir);
    expect(extractLaunchDirectory(["electron.exe", "main.cjs", "--open", dir])).toBe(dir);
    expect(extractLaunchDirectory(["electron.exe", "main.cjs", "--user-data-dir=foo", dir])).toBe(dir);
    expect(extractLaunchDirectory(["electron.exe", "main.cjs", "--smoke-test"])).toBeNull();
    expect(extractLaunchDirectory(["electron.exe", "main.cjs", join(dir, "does-not-exist")])).toBeNull();
  });

  it("redacts secrets and caps startup log buffer lines", () => {
    expect(redactDiagnosticLine("Authorization: Bearer secret_token_12345")).toContain("Bearer [REDACTED]");
    expect(redactDiagnosticLine("key=sk-abcdef1234567890")).toContain("[REDACTED_KEY]");
    expect(redactDiagnosticLine("api_key=my_secret_value")).toContain("api_key=[REDACTED]");

    const buf = new StartupLogBuffer();
    for (let i = 0; i < 150; i++) {
      buf.push("server", `line ${i}`);
    }
    const lines = buf.snapshot();
    expect(lines.length).toBe(120);
    expect(lines[0]).toContain("line 30");
    expect(lines[lines.length - 1]).toContain("line 149");
  });

  it("classifies startup failures and upgrades EADDRINUSE logs to PORT_IN_USE", () => {
    const missing = classifyStartupFailure({ code: "MISSING_BUILD", serverUrl: "http://127.0.0.1:4317" });
    expect(missing.code).toBe("MISSING_BUILD");
    expect(missing.suggestions.length).toBeGreaterThan(0);

    const addrInUse = classifyStartupFailure({
      code: "SERVER_EXITED",
      serverUrl: "http://127.0.0.1:4399",
      exitCode: 1,
      logs: ["Error: listen EADDRINUSE: address already in use 127.0.0.1:4399"],
    });
    expect(addrInUse.code).toBe("PORT_IN_USE");
    expect(addrInUse.title).toContain("4399");
  });

  it("probes healthy Flow server, non-Flow occupied port, and closed port accurately", async () => {
    const flowServer = createServer((req, res) => {
      if (req.url === "/api/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, service: "flow-server", pid: 12345, dataDir: "C:\\flow" }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>(resolve => flowServer.listen(0, "127.0.0.1", resolve));
    const flowPort = (flowServer.address() as { port: number }).port;

    const foreignServer = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("not flow");
    });
    await new Promise<void>(resolve => foreignServer.listen(0, "127.0.0.1", resolve));
    const foreignPort = (foreignServer.address() as { port: number }).port;

    const freeServer = createServer();
    await new Promise<void>(resolve => freeServer.listen(0, "127.0.0.1", resolve));
    const freePort = (freeServer.address() as { port: number }).port;
    await new Promise<void>(resolve => freeServer.close(() => resolve()));

    try {
      const flowProbe = await probeServerEndpoint(`http://127.0.0.1:${flowPort}`);
      expect(flowProbe.status).toBe("flow");
      expect(flowProbe.health?.pid).toBe(12345);

      const occupiedProbe = await probeServerEndpoint(`http://127.0.0.1:${foreignPort}`);
      expect(occupiedProbe.status).toBe("occupied");

      const closedProbe = await probeServerEndpoint(`http://127.0.0.1:${freePort}`);
      expect(closedProbe.status).toBe("closed");
    } finally {
      await new Promise<void>(resolve => flowServer.close(() => resolve()));
      await new Promise<void>(resolve => foreignServer.close(() => resolve()));
    }
  });

  it("formats a readable diagnostics report for clipboard copy", () => {
    const state: StartupState = {
      phase: "error",
      progress: 100,
      stepLabel: "本地端口 4317 已被占用",
      serverUrl: "http://127.0.0.1:4317",
      logs: ["[12:00:00] [startup] Probing http://127.0.0.1:4317/api/health"],
      attempt: 2,
      error: classifyStartupFailure({ code: "PORT_IN_USE", serverUrl: "http://127.0.0.1:4317" }),
    };
    const report = formatDiagnosticsReport(state, { appVersion: "0.1.0", electronVersion: "35.1.5", platform: "win32" });
    expect(report).toContain("Flow Startup Diagnostics");
    expect(report).toContain("PORT_IN_USE");
    expect(report).toContain("attempt 2");
    expect(report).toContain("Probing http://127.0.0.1:4317/api/health");
  });

  it("validates allowed download URLs, parses Node versions, and checks Node 24+ runtime", async () => {
    expect(isAllowedStartupUrl("https://nodejs.org/")).toBe(true);
    expect(isAllowedStartupUrl("https://nodejs.org/en/download")).toBe(true);
    expect(isAllowedStartupUrl("http://nodejs.org/")).toBe(false);
    expect(isAllowedStartupUrl("https://example.com/")).toBe(false);

    expect(parseNodeMajorVersion("v24.13.1\n")).toBe(24);
    expect(parseNodeMajorVersion("22.14.0")).toBe(22);
    expect(parseNodeMajorVersion("not-a-version")).toBeNull();

    expect(resolveNodeCandidatePaths({ FLOW_NODE_BINARY: "C:\\custom\\node.exe" }, "win32")).toEqual([
      "C:\\custom\\node.exe",
    ]);

    const current = await checkNodeRuntime({ minMajor: 24, env: { FLOW_NODE_BINARY: process.execPath } });
    expect(current.ok).toBe(true);

    const missing = await checkNodeRuntime({
      minMajor: 24,
      env: { FLOW_NODE_BINARY: join(makeTempDir(), "missing-node.exe") },
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe("NODE_MISSING");

    const tooOld = await checkNodeRuntime({ minMajor: 99, env: { FLOW_NODE_BINARY: process.execPath } });
    expect(tooOld.ok).toBe(false);
    if (!tooOld.ok) {
      expect(tooOld.code).toBe("NODE_VERSION_UNSUPPORTED");
      expect(tooOld.version).toBe(process.version);
    }

    const missingDiag = classifyStartupFailure({ code: "NODE_MISSING", serverUrl: "http://127.0.0.1:4317" });
    expect(missingDiag.actionUrl?.url).toBe("https://nodejs.org/");
    const oldDiag = classifyStartupFailure({ code: "NODE_VERSION_UNSUPPORTED", serverUrl: "http://127.0.0.1:4317" });
    expect(oldDiag.actionUrl?.url).toBe("https://nodejs.org/");
  });
});
