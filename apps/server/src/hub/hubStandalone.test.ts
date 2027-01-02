import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { WebSocket } from "ws";
import { afterAll, describe, expect, it } from "vitest";
import { createFlowHubServer, HUB_SCHEMA_VERSION, parseHubCliArgs } from "./hubServer.js";

const repoRoot = resolve(import.meta.dirname, "../../../..");
const rootPkg = JSON.parse(readFileSync(resolve(repoRoot, "package.json"), "utf8")) as { version: string };

async function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createNetServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to allocate free port")));
        return;
      }
      const { port } = addr;
      srv.close(err => (err ? reject(err) : resolvePort(port)));
    });
  });
}

async function waitForHealth(
  url: string,
  opts: { timeoutMs?: number; expectedVersion?: string } = {},
): Promise<{ ok: boolean; hubName: string; version?: string; schemaVersion?: number }> {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2_000) });
      if (res.ok) {
        const json = (await res.json()) as { ok: boolean; hubName: string; version?: string; schemaVersion?: number };
        if (json.ok && (!opts.expectedVersion || json.version === opts.expectedVersion)) {
          return json;
        }
      }
    } catch (err) {
      lastError = err;
    }
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for Hub health at ${url}: ${String(lastError)}`);
}

async function stopProcess(proc: ChildProcess | undefined) {
  if (!proc || proc.exitCode !== null || proc.killed) return;
  const exited = new Promise<void>(resolveExit => {
    proc.once("exit", () => resolveExit());
  });
  proc.kill("SIGTERM");
  const timedOut = await Promise.race([
    exited.then(() => false),
    new Promise<boolean>(r => setTimeout(() => r(true), 4_000)),
  ]);
  if (timedOut && proc.exitCode === null) {
    proc.kill("SIGKILL");
    await exited.catch(() => {});
  }
}

function killPortListenerOnWindows(port: number) {
  if (process.platform !== "win32") return;
  try {
    execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }`,
      ],
      { stdio: "ignore", windowsHide: true },
    );
  } catch {
    // Best-effort cleanup
  }
}

describe("Team Hub version metadata, CLI arg parsing, standalone bundle, and Windows updater", () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "flow-hub-e27-"));

  afterAll(() => {
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 });
  });

  it("exposes version and schemaVersion on /api/hub/health, /api/hub/pair, and /api/hub/roster", async () => {
    const dataDir = join(tempRoot, "direct-hub-data");
    const hub = await createFlowHubServer({
      dataDir,
      host: "127.0.0.1",
      port: 0,
      hubName: "Direct Meta Hub",
      pairCode: "META-2026",
    });
    try {
      const base = `http://127.0.0.1:${hub.port}`;
      expect(hub.version).toBe(rootPkg.version);
      expect(hub.schemaVersion).toBe(HUB_SCHEMA_VERSION);

      const healthRes = await fetch(`${base}/api/hub/health`);
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toEqual({
        ok: true,
        hubName: "Direct Meta Hub",
        version: rootPkg.version,
        schemaVersion: HUB_SCHEMA_VERSION,
      });

      const pairRes = await fetch(`${base}/api/hub/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: "META-2026", memberName: "Tester" }),
      });
      expect(pairRes.status).toBe(200);
      const paired = (await pairRes.json()) as {
        ok: boolean;
        token: string;
        version: string;
        schemaVersion: number;
      };
      expect(paired.ok).toBe(true);
      expect(paired.version).toBe(rootPkg.version);
      expect(paired.schemaVersion).toBe(HUB_SCHEMA_VERSION);

      const rosterRes = await fetch(`${base}/api/hub/roster`, {
        headers: { Authorization: `Bearer ${paired.token}` },
      });
      expect(rosterRes.status).toBe(200);
      const roster = (await rosterRes.json()) as {
        hubName: string;
        version: string;
        schemaVersion: number;
        self: { name: string };
        members: unknown[];
      };
      expect(roster.hubName).toBe("Direct Meta Hub");
      expect(roster.version).toBe(rootPkg.version);
      expect(roster.schemaVersion).toBe(HUB_SCHEMA_VERSION);
      expect(roster.self.name).toBe("Tester");
      expect(roster.members).toHaveLength(1);
    } finally {
      await hub.close();
    }
  });

  it("parses FLOW_HUB_* environment variables and CLI arguments with proper precedence", () => {
    const fromEnv = parseHubCliArgs([], {
      FLOW_HUB_HOST: "127.0.0.1",
      FLOW_HUB_PORT: "4418",
      FLOW_HUB_DATA_DIR: "/tmp/env-hub",
      FLOW_HUB_NAME: "Env Hub",
      FLOW_HUB_PAIR_CODE: "ENV-CODE",
    });
    expect(fromEnv).toMatchObject({
      host: "127.0.0.1",
      port: 4418,
      dataDir: "/tmp/env-hub",
      hubName: "Env Hub",
      pairCode: "ENV-CODE",
      rotateCode: false,
    });

    const cliOverride = parseHubCliArgs(
      [
        "--host", "0.0.0.0",
        "--port=4518",
        "--data-dir", "/tmp/cli-hub",
        "--name=CLI Hub",
        "--pair-code", "CLI-CODE",
      ],
      {
        FLOW_HUB_HOST: "127.0.0.1",
        FLOW_HUB_PORT: "4418",
        FLOW_HUB_DATA_DIR: "/tmp/env-hub",
        FLOW_HUB_NAME: "Env Hub",
        FLOW_HUB_PAIR_CODE: "ENV-CODE",
      },
    );
    expect(cliOverride).toMatchObject({
      host: "0.0.0.0",
      port: 4518,
      dataDir: "/tmp/cli-hub",
      hubName: "CLI Hub",
      pairCode: "CLI-CODE",
      rotateCode: false,
    });

    const rotated = parseHubCliArgs(["--rotate-code"], { FLOW_HUB_PAIR_CODE: "ENV-CODE" });
    expect(rotated.rotateCode).toBe(true);
    expect(rotated.pairCode).toMatch(/^[0-9A-F]{12}$/);
    expect(rotated.pairCode).not.toBe("ENV-CODE");

    expect(() => parseHubCliArgs(["--port", "99999"])).toThrow(/out of range/i);
    expect(() => parseHubCliArgs(["--unknown-flag"])).toThrow(/Unknown option/i);
  });

  it("builds a zero-dependency standalone bundle, starts cleanly, and preserves all E-14 ticket fields across restart", async () => {
    const isolatedDir = join(tempRoot, "standalone-run");
    const dataDir = join(isolatedDir, "data");
    mkdirSync(isolatedDir, { recursive: true });
    const bundlePath = join(isolatedDir, "flow-hub-standalone.mjs");

    // 1. Build standalone bundle via scripts/build-hub.mjs
    execFileSync(process.execPath, [resolve(repoRoot, "scripts/build-hub.mjs"), "--out", bundlePath], {
      cwd: repoRoot,
      encoding: "utf8",
      windowsHide: true,
    });
    expect(existsSync(bundlePath)).toBe(true);

    // Ensure no external non-node:* ES imports remain in the standalone file
    const bundleSource = readFileSync(bundlePath, "utf8");
    const externalImports = [...bundleSource.matchAll(/^\s*import\s+[^;]*?from\s+["']([^"']+)["']/gm)]
      .map(m => m[1])
      .filter(spec => !spec.startsWith("node:"));
    expect(externalImports).toEqual([]);

    // Verify --version output from isolated cwd (outside repo, no node_modules)
    const versionOut = execFileSync(process.execPath, [bundlePath, "--version"], {
      cwd: isolatedDir,
      encoding: "utf8",
      windowsHide: true,
    }).trim();
    expect(versionOut).toBe(`flow-hub ${rootPkg.version} (schema v${HUB_SCHEMA_VERSION})`);

    // 2. Start standalone bundle using CLI flags
    const port1 = await getFreePort();
    let proc1: ChildProcess | undefined;
    let proc2: ChildProcess | undefined;
    let ws: WebSocket | undefined;

    try {
      proc1 = spawn(
        process.execPath,
        [
          bundlePath,
          "--host", "127.0.0.1",
          "--port", String(port1),
          "--data-dir", dataDir,
          "--name", "Standalone E27 Hub",
          "--pair-code", "E27-PAIR-01",
        ],
        { cwd: isolatedDir, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
      );

      const base1 = `http://127.0.0.1:${port1}`;
      const health1 = await waitForHealth(`${base1}/api/hub/health`);
      expect(health1).toEqual({
        ok: true,
        hubName: "Standalone E27 Hub",
        version: rootPkg.version,
        schemaVersion: HUB_SCHEMA_VERSION,
      });

      // Pair & verify /api/hub/roster
      const pairRes = await fetch(`${base1}/api/hub/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: "E27-PAIR-01", memberName: "Alice", memberKey: "alice-key" }),
      });
      expect(pairRes.status).toBe(200);
      const paired = (await pairRes.json()) as { token: string; version: string; schemaVersion: number };
      expect(paired.version).toBe(rootPkg.version);
      expect(paired.schemaVersion).toBe(HUB_SCHEMA_VERSION);

      const rosterRes = await fetch(`${base1}/api/hub/roster`, {
        headers: { Authorization: `Bearer ${paired.token}` },
      });
      expect(rosterRes.status).toBe(200);
      const roster = (await rosterRes.json()) as { version: string; schemaVersion: number; hubName: string };
      expect(roster.version).toBe(rootPkg.version);
      expect(roster.schemaVersion).toBe(HUB_SCHEMA_VERSION);
      expect(roster.hubName).toBe("Standalone E27 Hub");

      // Verify WebSocket roster push also includes version & schemaVersion
      ws = new WebSocket(`ws://127.0.0.1:${port1}/ws`, {
        headers: { Authorization: `Bearer ${paired.token}` },
      });
      const wsMsg = await new Promise<Record<string, unknown>>((resolveMsg, rejectMsg) => {
        ws!.once("error", rejectMsg);
        ws!.once("message", raw => resolveMsg(JSON.parse(String(raw))));
      });
      expect(wsMsg).toMatchObject({
        kind: "hub.roster",
        version: rootPkg.version,
        schemaVersion: HUB_SCHEMA_VERSION,
      });
      ws.close();
      ws = undefined;

      // Write epic + ticket with all E-14 fields: kind, reporter, reviewer, tags, comments, branchSlug
      const now = "2026-10-01T10:00:00.000Z";
      const projectKey = "github.com/jiangzuojiben/flow";
      const epicPayload = {
        id: "E-27",
        projectId: projectKey,
        title: "Team Hub 自动发版与安全热更",
        summary: "验证单文件打包与协议字段完整读写",
        branchSlug: "flow-team-hub-windows",
        createdBy: "Alice",
        createdAt: now,
        updatedAt: now,
      };
      const ticketPayload = {
        id: "E-27-T1",
        epicId: "E-27",
        projectId: projectKey,
        title: "固化 Hub 单文件打包与自动更新",
        kind: "bug",
        branchSlug: "hub-standalone-updater",
        assignee: "Alice",
        reporter: "Bob",
        reviewer: "Charlie",
        priority: "P1",
        status: "in_progress",
        useCase: "验证新字段在单文件 Hub 中的完整读写与持久化。",
        description: "完整正文描述，支持多行\n用于验证 description 与新字段落库。",
        tags: ["hub", "release", "windows"],
        dependsOn: [],
        acceptance: [{ id: "acc-1", text: "单文件健康检查返回版本号与协议版本", checked: true }],
        comments: [
          { id: "cmt-1", author: "Bob", body: "请确认 SHA-256 校验和回滚", kind: "comment", createdAt: now },
          { id: "cmt-2", author: "Charlie", body: "需补充 schemaVersion 字段", kind: "reject", createdAt: now },
        ],
        createdAt: now,
        updatedAt: now,
      };

      const saveRes = await fetch(`${base1}/api/hub/projects/${encodeURIComponent(projectKey)}/tickets`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${paired.token}`,
        },
        body: JSON.stringify({
          revision: "0",
          epics: [epicPayload],
          tickets: [ticketPayload],
        }),
      });
      expect(saveRes.status).toBe(200);
      expect(await saveRes.json()).toEqual({ ok: true, revision: "1" });

      const readRes = await fetch(`${base1}/api/hub/projects/${encodeURIComponent(projectKey)}/tickets`, {
        headers: { Authorization: `Bearer ${paired.token}` },
      });
      expect(readRes.status).toBe(200);
      const readData = (await readRes.json()) as {
        revision: string;
        epics: Array<Record<string, unknown>>;
        tickets: Array<Record<string, unknown>>;
      };
      expect(readData.revision).toBe("1");
      expect(readData.epics[0]).toMatchObject({
        id: "E-27",
        branchSlug: "flow-team-hub-windows",
      });
      expect(readData.tickets[0]).toMatchObject({
        id: "E-27-T1",
        kind: "bug",
        reporter: "Bob",
        reviewer: "Charlie",
        tags: ["hub", "release", "windows"],
        branchSlug: "hub-standalone-updater",
        description: ticketPayload.description,
        comments: ticketPayload.comments,
      });

      await stopProcess(proc1);
      proc1 = undefined;

      // 3. Restart using FLOW_HUB_* env vars + --rotate-code against same dataDir
      const port2 = await getFreePort();
      let stdout2 = "";
      proc2 = spawn(process.execPath, [bundlePath, "--rotate-code"], {
        cwd: isolatedDir,
        env: {
          ...process.env,
          FLOW_HUB_HOST: "127.0.0.1",
          FLOW_HUB_PORT: String(port2),
          FLOW_HUB_DATA_DIR: dataDir,
          FLOW_HUB_NAME: "Standalone E27 Hub",
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      proc2.stdout?.on("data", chunk => { stdout2 += String(chunk); });

      const base2 = `http://127.0.0.1:${port2}`;
      const health2 = await waitForHealth(`${base2}/api/hub/health`);
      expect(health2.version).toBe(rootPkg.version);
      expect(health2.schemaVersion).toBe(HUB_SCHEMA_VERSION);

      // Old pair code must be rejected after --rotate-code
      const oldCodeRes = await fetch(`${base2}/api/hub/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: "E27-PAIR-01", memberName: "Dave" }),
      });
      expect(oldCodeRes.status).toBe(403);

      // New rotated pair code printed on stdout must work
      const codeMatch = /code=([0-9A-F]{12})/.exec(stdout2);
      expect(codeMatch).not.toBeNull();
      const rotatedPairRes = await fetch(`${base2}/api/hub/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: codeMatch![1], memberName: "Dave" }),
      });
      expect(rotatedPairRes.status).toBe(200);
      const rotatedPaired = (await rotatedPairRes.json()) as { token: string };

      // Persisted new fields remain completely intact after restart
      const persistedRes = await fetch(`${base2}/api/hub/projects/${encodeURIComponent(projectKey)}/tickets`, {
        headers: { Authorization: `Bearer ${rotatedPaired.token}` },
      });
      expect(persistedRes.status).toBe(200);
      const persisted = (await persistedRes.json()) as {
        epics: Array<Record<string, unknown>>;
        tickets: Array<Record<string, unknown>>;
      };
      expect(persisted.epics[0].branchSlug).toBe("flow-team-hub-windows");
      expect(persisted.tickets[0]).toMatchObject({
        kind: "bug",
        reporter: "Bob",
        reviewer: "Charlie",
        tags: ["hub", "release", "windows"],
        branchSlug: "hub-standalone-updater",
        comments: ticketPayload.comments,
      });
    } finally {
      ws?.terminate();
      await stopProcess(proc1);
      await stopProcess(proc2);
    }
  });

  it.runIf(process.platform === "win32")(
    "validates scripts/update-hub.ps1 upgrade, SHA-256 verification, rolling 5 SQLite backups, and automatic rollback",
    async () => {
      const workDir = join(tempRoot, "win-updater");
      const installDir = join(workDir, "install");
      const dataDir = join(installDir, "data");
      const sqliteBackupDir = join(installDir, "backups", "sqlite");
      mkdirSync(sqliteBackupDir, { recursive: true });
      mkdirSync(dataDir, { recursive: true });

      // Build old (0.1.0) and new (0.9.9) standalone bundles
      const oldBundleSourcePath = join(workDir, "bundle-0.1.0.mjs");
      const newBundleSourcePath = join(workDir, "bundle-0.9.9.mjs");
      execFileSync(
        process.execPath,
        [resolve(repoRoot, "scripts/build-hub.mjs"), "--out", oldBundleSourcePath, "--version", "0.1.0"],
        { cwd: repoRoot, encoding: "utf8", windowsHide: true },
      );
      execFileSync(
        process.execPath,
        [resolve(repoRoot, "scripts/build-hub.mjs"), "--out", newBundleSourcePath, "--version", "0.9.9"],
        { cwd: repoRoot, encoding: "utf8", windowsHide: true },
      );

      // Copy old bundle into installDir as initial deployed bundle
      const installedBundle = join(installDir, "flow-hub-standalone.mjs");
      writeFileSync(installedBundle, readFileSync(oldBundleSourcePath));

      // Seed 6 historical backups so rolling backup pruning must cap total at 5
      for (let i = 1; i <= 6; i += 1) {
        writeFileSync(join(sqliteBackupDir, `hub-2025010${i}-000000-000.sqlite`), `old-backup-${i}`);
      }

      const hubPort = await getFreePort();
      const mockPort = await getFreePort();

      let currentMockRelease = {
        tag: "v0.9.9",
        bundleBytes: readFileSync(newBundleSourcePath),
        checksumOverride: "",
      };

      const mockServer: Server = createServer((req, res) => {
        const url = new URL(req.url ?? "/", `http://127.0.0.1:${mockPort}`);
        if (url.pathname === "/releases/latest") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              tag_name: currentMockRelease.tag,
              assets: [
                {
                  name: "flow-hub-standalone.mjs",
                  browser_download_url: `http://127.0.0.1:${mockPort}/assets/flow-hub-standalone.mjs`,
                },
                {
                  name: "SHA256SUMS.txt",
                  browser_download_url: `http://127.0.0.1:${mockPort}/assets/SHA256SUMS.txt`,
                },
              ],
            }),
          );
          return;
        }
        if (url.pathname === "/assets/flow-hub-standalone.mjs") {
          res.writeHead(200, { "Content-Type": "application/javascript" });
          res.end(currentMockRelease.bundleBytes);
          return;
        }
        if (url.pathname === "/assets/SHA256SUMS.txt") {
          const digest =
            currentMockRelease.checksumOverride ||
            createHash("sha256").update(currentMockRelease.bundleBytes).digest("hex");
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end(`${digest}  flow-hub-standalone.mjs\n`);
          return;
        }
        res.writeHead(404);
        res.end("not found");
      });

      await new Promise<void>(resolveListen => mockServer.listen(mockPort, "127.0.0.1", resolveListen));

      const updaterScript = resolve(repoRoot, "scripts/update-hub.ps1");
      const runUpdater = async (extraArgs: string[] = []) => {
        return new Promise<{ exitCode: number }>((resolveExit, rejectExit) => {
          const child = spawn(
            "powershell.exe",
            [
              "-NoProfile",
              "-NonInteractive",
              "-ExecutionPolicy",
              "Bypass",
              "-File",
              updaterScript,
              "-InstallDir",
              installDir,
              "-DataDir",
              dataDir,
              "-HubBindHost",
              "127.0.0.1",
              "-Port",
              String(hubPort),
              "-ReleaseApiUrl",
              `http://127.0.0.1:${mockPort}/releases/latest`,
              "-NodePath",
              process.execPath,
              "-HealthTimeoutSec",
              "15",
              "-Silent",
              "-SkipScheduledTask",
              ...extraArgs,
            ],
            { stdio: "ignore", windowsHide: true },
          );
          child.once("error", rejectExit);
          child.once("exit", code => resolveExit({ exitCode: code ?? 1 }));
        });
      };

      let initialProc: ChildProcess | undefined;
      try {
        // Start initial v0.1.0 Hub and create SQLite data
        initialProc = spawn(
          process.execPath,
          [
            installedBundle,
            "--host", "127.0.0.1",
            "--port", String(hubPort),
            "--data-dir", dataDir,
            "--name", "Updater Test Hub",
            "--pair-code", "UPD-1234",
          ],
          { cwd: installDir, stdio: "ignore", windowsHide: true },
        );
        const healthUrl = `http://127.0.0.1:${hubPort}/api/hub/health`;
        const initialHealth = await waitForHealth(healthUrl, { expectedVersion: "0.1.0" });
        expect(initialHealth.version).toBe("0.1.0");
        expect(existsSync(join(dataDir, "hub.sqlite"))).toBe(true);

        // Case A: SHA-256 mismatch must abort without stopping running v0.1.0 Hub
        const logPath = join(installDir, "logs", "update-hub.log");
        currentMockRelease.checksumOverride = "0".repeat(64);
        const badHashRun = await runUpdater();
        expect(badHashRun.exitCode).not.toBe(0);
        expect(readFileSync(logPath, "utf8")).toMatch(/SHA-256 mismatch/i);
        const stillOld = await waitForHealth(healthUrl, { expectedVersion: "0.1.0", timeoutMs: 3_000 });
        expect(stillOld.version).toBe("0.1.0");

        // Case B: Valid SHA-256 upgrade 0.1.0 -> 0.9.9, rolling SQLite backup keeps 5
        currentMockRelease.checksumOverride = "";
        const upgradeRun = await runUpdater();
        const updaterLog = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
        expect(upgradeRun.exitCode, `updater failed:\nlog=${updaterLog}`).toBe(0);

        const upgradedHealth = await waitForHealth(healthUrl, { expectedVersion: "0.9.9" });
        expect(upgradedHealth.version).toBe("0.9.9");
        expect(upgradedHealth.schemaVersion).toBe(HUB_SCHEMA_VERSION);

        const sqliteBackups = readdirSync(sqliteBackupDir).filter(f => /^hub-.*\.sqlite$/.test(f));
        expect(sqliteBackups).toHaveLength(5);
        const bundleBackups = readdirSync(join(installDir, "backups", "bundles")).filter(f =>
          f.endsWith(".mjs"),
        );
        expect(bundleBackups.length).toBeGreaterThanOrEqual(1);

        // Case C: Already up to date exits 0 without changing version
        const noopRun = await runUpdater();
        expect(noopRun.exitCode).toBe(0);
        const stillUpgraded = await waitForHealth(healthUrl, { expectedVersion: "0.9.9", timeoutMs: 3_000 });
        expect(stillUpgraded.version).toBe("0.9.9");

        // Case D: Broken v1.0.0 bundle (valid JS syntax + valid SHA-256, crashes on boot) -> auto rollback to 0.9.9
        currentMockRelease = {
          tag: "v1.0.0",
          bundleBytes: Buffer.from('console.error("simulated startup crash"); process.exit(2);\n', "utf8"),
          checksumOverride: "",
        };
        const rollbackRun = await runUpdater();
        expect(rollbackRun.exitCode).not.toBe(0);

        const rolledBackHealth = await waitForHealth(healthUrl, { expectedVersion: "0.9.9" });
        expect(rolledBackHealth.version).toBe("0.9.9");
      } finally {
        await stopProcess(initialProc);
        killPortListenerOnWindows(hubPort);
        await new Promise<void>(resolveClose => mockServer.close(() => resolveClose()));
      }
    },
    60_000,
  );
});
