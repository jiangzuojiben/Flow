import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFlowServer, type FlowServerHandle } from "./server.js";
import { sessionScratchDir } from "./sessions/chatImages.js";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const origin = "file://";

describe("server T5 integration wiring", () => {
  let root: string;
  let repo: string;
  let dataDir: string;
  let server: FlowServerHandle;
  let worktreeId: string;
  let sessionId: string;
  let probeServer: Server;
  let probeUrl: string;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "flow-t5-wiring-"));
    repo = join(root, "repo");
    dataDir = join(root, "data");
    mkdirSync(repo);
    writeFileSync(join(repo, "scene.glb"), (() => {
      const buf = Buffer.alloc(20);
      buf.write("glTF", 0, "latin1");
      buf.writeUInt32LE(2, 4);
      buf.writeUInt32LE(20, 8);
      return buf;
    })());

    probeServer = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("pong");
    });
    await new Promise<void>(resolve => probeServer.listen(0, "127.0.0.1", resolve));
    const probePort = (probeServer.address() as AddressInfo).port;
    probeUrl = `http://127.0.0.1:${probePort}/ping`;

    server = await createFlowServer({ port: 0, dataDir });
    const imported = await server.executeCommand({ type: "project.import", repoPath: repo });
    worktreeId = imported.mainWorktree.id;
    const created = await server.executeCommand({
      type: "session.create",
      worktreeId,
      providerId: "mock",
      surface: "chat",
    });
    sessionId = created.session.id;
  }, 30000);

  afterAll(async () => {
    await server?.close();
    if (probeServer) await new Promise<void>(resolve => probeServer.close(() => resolve()));
    if (root) rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  });

  it("exposes network.proxy.get/update/test and injects redacted networkProxy into snapshots", async () => {
    const initial = await server.executeCommand({ type: "network.proxy.get" });
    expect(initial.proxy.mode).toBe("system");
    expect(server.store.getSnapshot().networkProxy?.mode).toBe("system");

    const updated = await server.executeCommand({
      type: "network.proxy.update",
      settings: {
        mode: "manual",
        httpProxy: "http://alice:secret123@127.0.0.1:7890",
        httpsProxy: "http://alice:secret123@127.0.0.1:7890",
        noProxy: "corp.local",
      },
    });
    expect(updated.proxy.mode).toBe("manual");
    expect(updated.proxy.httpProxy).toBe("http://alice:***@127.0.0.1:7890");
    expect(updated.proxy.hasCredentials).toBe(true);
    expect(updated.proxy.noProxy).toContain("127.0.0.1");
    expect(updated.proxy.noProxy).toContain("corp.local");
    expect(server.store.getSnapshot().networkProxy?.httpProxy).toBe("http://alice:***@127.0.0.1:7890");

    // Loopback target bypasses manual proxy and succeeds directly.
    const testResult = await server.executeCommand({
      type: "network.proxy.test",
      targetUrl: probeUrl,
    });
    expect(testResult.ok).toBe(true);
    expect(testResult.statusCode).toBe(200);
    expect(testResult.proxyUsed).toBeUndefined();

    // Restore default system mode.
    await server.executeCommand({ type: "network.proxy.update", settings: { mode: "system" } });
  });

  it("stages session attachments for both persisted sessions and draft scopes", async () => {
    const payload = Buffer.from("hello staged attachment", "utf8").toString("base64");
    const staged = await server.executeCommand({
      type: "session.attachments.stage",
      sessionId,
      files: [{ name: "notes.txt", mime: "text/plain", base64: payload }],
    });
    expect(staged.files).toHaveLength(1);
    expect(staged.files[0].name).toBe("notes.txt");
    expect(readFileSync(staged.files[0].path, "utf8")).toBe("hello staged attachment");

    const draftStaged = await server.executeCommand({
      type: "session.attachments.stage",
      sessionId: "draft:test-scope-1",
      files: [{ name: "clip.png", mime: "image/png", base64: png }],
    });
    expect(draftStaged.files).toHaveLength(1);
    expect(draftStaged.files[0].mime).toBe("image/png");

    await expect(server.executeCommand({
      type: "session.attachments.stage",
      sessionId: "nonexistent-session",
      files: [{ name: "a.txt", base64: payload }],
    })).rejects.toThrow("找不到这个会话");
  });

  it("reads session visuals via RPC and serves scratch media on /api/session-media and /api/media", async () => {
    const scratch = sessionScratchDir(dataDir, sessionId);
    mkdirSync(join(scratch, "charts"), { recursive: true });
    writeFileSync(join(scratch, "report.html"), "<!doctype html><h1>Visual Report</h1>");
    writeFileSync(join(scratch, "charts", "shot.png"), Buffer.from(png, "base64"));

    const visual = await server.executeCommand({
      type: "session.visual.read",
      sessionId,
      file: "report.html",
    });
    expect(visual.file).toBe("report.html");
    expect(visual.html).toContain("Visual Report");

    await expect(server.executeCommand({
      type: "session.visual.read",
      sessionId: "unknown-session",
      file: "report.html",
    })).rejects.toThrow("找不到这个会话");

    const sessionRouteRes = await fetch(
      `http://127.0.0.1:${server.port}/api/session-media?` + new URLSearchParams({ sessionId, path: "report.html" }),
      { headers: { origin } },
    );
    expect(sessionRouteRes.status).toBe(200);
    expect(sessionRouteRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await sessionRouteRes.text()).toContain("Visual Report");

    const unifiedRouteRes = await fetch(
      `http://127.0.0.1:${server.port}/api/media?` + new URLSearchParams({ sessionId, path: "charts/shot.png" }),
      { headers: { origin } },
    );
    expect(unifiedRouteRes.status).toBe(200);
    expect(unifiedRouteRes.headers.get("content-type")).toBe("image/png");

    // Electron file:// renderer fetch() sends sec-fetch-dest: empty with cors mode and no Origin.
    const electronGlbRes = await fetch(
      `http://127.0.0.1:${server.port}/api/media?` + new URLSearchParams({ worktreeId, path: "scene.glb" }),
      { headers: { "sec-fetch-dest": "empty" }, mode: "cors" },
    );
    expect(electronGlbRes.status).toBe(200);
    expect(electronGlbRes.headers.get("content-type")).toBe("model/gltf-binary");

    // Unknown session is rejected.
    const missingRes = await fetch(
      `http://127.0.0.1:${server.port}/api/session-media?` + new URLSearchParams({ sessionId: "unknown", path: "report.html" }),
      { headers: { origin } },
    );
    expect(missingRes.status).toBe(404);
  });
});
