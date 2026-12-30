import { createServer as createHttpServer, type RequestListener, type Server as HttpServer } from "node:http";
import { createServer as createNetServer, type Server as NetServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_NETWORK_PROXY, type AgentCliHealth } from "@flow/shared";
import { FlowSqliteStore } from "../db/sqliteStore.js";
import { AgentSettingsService } from "../adapters/agentSettings.js";
import { resolveProgram } from "../adapters/agentLaunch.js";
import { CliUpdates } from "../adapters/cliUpdates.js";
import { QuotaService } from "../adapters/quotaService.js";
import {
  isLoopbackHostname,
  NETWORK_PROXY_SETTING_KEY,
  ProxySettingsService,
  shouldBypassProxy,
} from "./proxySettings.js";

const tempDirs: string[] = [];
const closeables: Array<() => Promise<void>> = [];

function createTempStore() {
  const dir = mkdtempSync(join(tmpdir(), "flow-proxy-test-"));
  tempDirs.push(dir);
  const store = new FlowSqliteStore(join(dir, "state.sqlite"));
  closeables.push(async () => {
    store.db.close();
  });
  return { dir, store };
}

async function startHttpServer(handler: RequestListener): Promise<{ server: HttpServer; port: number }> {
  const server = createHttpServer(handler);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Failed to bind test HTTP server");
  closeables.push(() => new Promise<void>(resolve => server.close(() => resolve())));
  return { server, port: address.port };
}

async function startMockSocks5Proxy(expectedUser: string, expectedPass: string): Promise<{ server: NetServer; port: number; seenAuth: string[] }> {
  const seenAuth: string[] = [];
  const server = createNetServer(socket => {
    let stage: "greeting" | "auth" | "connect" | "http" = "greeting";
    let buffer = Buffer.alloc(0);

    socket.on("data", chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length > 0) {
        if (stage === "greeting") {
          if (buffer.length < 2) return;
          const nMethods = buffer[1];
          if (buffer.length < 2 + nMethods) return;
          buffer = buffer.subarray(2 + nMethods);
          stage = "auth";
          socket.write(Buffer.from([0x05, 0x02]));
        } else if (stage === "auth") {
          if (buffer.length < 2) return;
          const uLen = buffer[1];
          if (buffer.length < 2 + uLen + 1) return;
          const pLen = buffer[2 + uLen];
          if (buffer.length < 2 + uLen + 1 + pLen) return;
          const user = buffer.subarray(2, 2 + uLen).toString("utf8");
          const pass = buffer.subarray(3 + uLen, 3 + uLen + pLen).toString("utf8");
          seenAuth.push(`${user}:${pass}`);
          buffer = buffer.subarray(3 + uLen + pLen);
          const ok = user === expectedUser && pass === expectedPass;
          socket.write(Buffer.from([0x01, ok ? 0x00 : 0x01]));
          if (!ok) {
            socket.end();
            return;
          }
          stage = "connect";
        } else if (stage === "connect") {
          if (buffer.length < 5) return;
          const atyp = buffer[3];
          let reqLen = 0;
          if (atyp === 0x01) reqLen = 4 + 4 + 2;
          else if (atyp === 0x04) reqLen = 4 + 16 + 2;
          else if (atyp === 0x03) reqLen = 4 + 1 + buffer[4] + 2;
          if (!reqLen || buffer.length < reqLen) return;
          buffer = buffer.subarray(reqLen);
          stage = "http";
          socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 80]));
        } else {
          const text = buffer.toString("utf8");
          if (text.includes("\r\n\r\n")) {
            socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
            buffer = Buffer.alloc(0);
          }
          return;
        }
      }
    });
  });

  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Failed to bind mock SOCKS5 server");
  closeables.push(() => new Promise<void>(resolve => server.close(() => resolve())));
  return { server, port: address.port, seenAuth };
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (closeables.length) {
    const close = closeables.pop()!;
    await close().catch(() => {});
  }
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
});

describe("ProxySettingsService", () => {
  it("loads defaults, persists updates to app_settings, redacts credentials, and preserves redacted passwords", () => {
    const { dir, store } = createTempStore();
    const notify = vi.fn();
    const service = new ProxySettingsService(store, notify);

    expect(service.revision).toBe(0);
    expect(service.getSummary()).toMatchObject({
      ...DEFAULT_NETWORK_PROXY,
      hasCredentials: false,
    });

    const first = service.update({
      mode: "manual",
      httpProxy: "http://alice:supersecret@127.0.0.1:7890/",
      httpsProxy: "https://bob:pass123@proxy.example.com:8443",
      allProxy: "socks5h://carol:s3cr3t@127.0.0.1:7891",
      noProxy: "*.corp.local; 10.0.0.0/8",
    }, 0);

    expect(notify).toHaveBeenCalledTimes(1);
    expect(service.revision).toBe(1);
    expect(first.httpProxy).toBe("http://alice:***@127.0.0.1:7890");
    expect(first.httpsProxy).toBe("https://bob:***@proxy.example.com:8443");
    expect(first.allProxy).toBe("socks5h://carol:***@127.0.0.1:7891");
    expect(first.noProxy).toBe("127.0.0.1,localhost,::1,*.corp.local,10.0.0.0/8");
    expect(first.hasCredentials).toBe(true);
    expect(first.updatedAt).toBeTruthy();

    // Runtime settings retain real passwords
    expect(service.settings.httpProxy).toBe("http://alice:supersecret@127.0.0.1:7890");
    expect(service.settings.httpsProxy).toBe("https://bob:pass123@proxy.example.com:8443");
    expect(service.settings.allProxy).toBe("socks5h://carol:s3cr3t@127.0.0.1:7891");

    // Sending back the redacted placeholder preserves the stored password
    const second = service.update({
      httpProxy: first.httpProxy,
      httpsProxy: first.httpsProxy,
      allProxy: first.allProxy,
      applyToTerminals: false,
    }, 1);
    expect(service.revision).toBe(2);
    expect(second.applyToTerminals).toBe(false);
    expect(service.settings.httpProxy).toBe("http://alice:supersecret@127.0.0.1:7890");
    expect(service.settings.httpsProxy).toBe("https://bob:pass123@proxy.example.com:8443");
    expect(service.settings.allProxy).toBe("socks5h://carol:s3cr3t@127.0.0.1:7891");

    // Updating password replaces it cleanly
    service.update({ httpProxy: "http://alice:newpass@127.0.0.1:7890" }, 2);
    expect(service.settings.httpProxy).toBe("http://alice:newpass@127.0.0.1:7890");

    // Persists across reload from SQLite
    const rawRow = store.getAppSettingRecord(NETWORK_PROXY_SETTING_KEY);
    expect(rawRow).toBeDefined();

    const reopened = new FlowSqliteStore(join(dir, "state.sqlite"));
    closeables.push(async () => { reopened.db.close(); });
    const reloaded = new ProxySettingsService(reopened);
    expect(reloaded.revision).toBe(3);
    expect(reloaded.settings.httpProxy).toBe("http://alice:newpass@127.0.0.1:7890");
    expect(reloaded.getSummary().httpProxy).toBe("http://alice:***@127.0.0.1:7890");
    expect(reloaded.getSummary().hasCredentials).toBe(true);
  });

  it("enforces URL validation and optimistic locking on revision", () => {
    const { store } = createTempStore();
    const service = new ProxySettingsService(store);

    expect(() => service.update({ httpProxy: "ftp://127.0.0.1:21" })).toThrow();
    expect(() => service.update({ httpsProxy: "not-a-valid-url" })).toThrow();
    expect(() => service.update({ allProxy: "http://127.0.0.1:7890\nfoo" })).toThrow();
    expect(() => service.update({ mode: "invalid" as never })).toThrow();
    expect(() => service.update({ noProxy: "bad\u0000host" })).toThrow();
    expect(service.revision).toBe(0);

    service.update({ mode: "direct" }, 0);
    expect(service.revision).toBe(1);
    expect(() => service.update({ mode: "system" }, 0)).toThrow("其他窗口更新");
    expect(service.settings.mode).toBe("direct");
  });

  it("builds agent and terminal environments with toggle gating and precedence", () => {
    const { store } = createTempStore();
    const service = new ProxySettingsService(store);
    service.update({
      mode: "manual",
      httpProxy: "http://127.0.0.1:7890",
      httpsProxy: "http://127.0.0.1:7890",
      noProxy: ".corp.local",
      applyToAgents: true,
      applyToTerminals: false,
    });

    const base = {
      PATH: "/usr/bin",
      Http_Proxy: "http://stale:1111",
      HTTPS_PROXY: "http://stale:2222",
    };

    const agentEnv = service.buildEnvForAgent(base, { HTTPS_PROXY: "http://agent-only:9999" });
    expect(agentEnv.Http_Proxy).toBeUndefined();
    expect(agentEnv.HTTP_PROXY).toBe("http://127.0.0.1:7890");
    expect(agentEnv.http_proxy).toBe("http://127.0.0.1:7890");
    expect(agentEnv.HTTPS_PROXY).toBe("http://agent-only:9999");
    expect(agentEnv.https_proxy).toBe("http://agent-only:9999");
    expect(agentEnv.NO_PROXY).toBe("127.0.0.1,localhost,::1,.corp.local");

    // applyToTerminals=false keeps baseEnv untouched
    const terminalEnvDisabled = service.buildEnvForTerminal(base);
    expect(terminalEnvDisabled).toEqual(base);

    // Enable applyToTerminals
    service.update({ applyToTerminals: true });
    const terminalEnvEnabled = service.buildEnvForTerminal(base);
    expect(terminalEnvEnabled.Http_Proxy).toBeUndefined();
    expect(terminalEnvEnabled.HTTP_PROXY).toBe("http://127.0.0.1:7890");
    expect(terminalEnvEnabled.NO_PROXY).toBe("127.0.0.1,localhost,::1,.corp.local");

    // applyToAgents=false falls back to system mode while still honoring agentOverrides
    service.update({ applyToAgents: false });
    const agentEnvDisabled = service.buildEnvForAgent(base, { HTTPS_PROXY: "http://agent-only:9999" });
    expect(agentEnvDisabled.Http_Proxy).toBe("http://stale:1111");
    expect(agentEnvDisabled.HTTPS_PROXY).toBe("http://agent-only:9999");
  });

  it("injects global proxy in resolveProgram while letting agent env override and cleaning stale case variants", async () => {
    const { store } = createTempStore();
    const proxyService = new ProxySettingsService(store);
    proxyService.update({
      mode: "manual",
      httpProxy: "http://127.0.0.1:7890",
      httpsProxy: "http://127.0.0.1:7890",
      noProxy: ".internal.test",
    });

    vi.stubEnv("Http_Proxy", "http://stale:1");
    vi.stubEnv("HTTPS_PROXY", "http://stale:2");
    vi.stubEnv("FLOW_SERVER_PORT", "4317");

    const agentSettings = new AgentSettingsService(store.db, vi.fn(), proxyService);
    await agentSettings.refresh();
    await agentSettings.update({
      kind: "profile",
      id: "codex",
      patch: { command: process.execPath },
    });
    await agentSettings.update({
      kind: "environment",
      id: "codex",
      name: "HTTPS_PROXY",
      value: "http://agent-custom:8888",
    });

    const program = resolveProgram("codex", "own", "cli", agentSettings);
    expect(program.env.FLOW_SERVER_PORT).toBeUndefined();
    expect(program.env.Http_Proxy).toBeUndefined();
    expect(program.env.HTTP_PROXY).toBe("http://127.0.0.1:7890");
    expect(program.env.http_proxy).toBe("http://127.0.0.1:7890");
    expect(program.env.HTTPS_PROXY).toBe("http://agent-custom:8888");
    expect(program.env.https_proxy).toBe("http://agent-custom:8888");
    expect(program.env.NO_PROXY).toBe("127.0.0.1,localhost,::1,.internal.test");
  });

  it("identifies loopback hosts and evaluates NO_PROXY bypass rules accurately", () => {
    expect(isLoopbackHostname("127.0.0.1")).toBe(true);
    expect(isLoopbackHostname("127.0.0.99")).toBe(true);
    expect(isLoopbackHostname("localhost")).toBe(true);
    expect(isLoopbackHostname("api.localhost")).toBe(true);
    expect(isLoopbackHostname("::1")).toBe(true);
    expect(isLoopbackHostname("[::1]")).toBe(true);
    expect(isLoopbackHostname("example.com")).toBe(false);

    // Loopback is ALWAYS bypassed even if noProxy is empty
    expect(shouldBypassProxy("http://127.0.0.1:4317/api/health", "")).toBe(true);
    expect(shouldBypassProxy("http://localhost:5173/", "")).toBe(true);
    expect(shouldBypassProxy("http://[::1]:4317/", "")).toBe(true);

    // Domain, wildcard, port, and CIDR matching
    const rules = "*.corp.local, .internal.dev, 10.0.0.0/8, registry.example.com:8443";
    expect(shouldBypassProxy("https://git.corp.local/repo", rules)).toBe(true);
    expect(shouldBypassProxy("https://corp.local/repo", rules)).toBe(true);
    expect(shouldBypassProxy("https://a.b.internal.dev/", rules)).toBe(true);
    expect(shouldBypassProxy("http://10.24.0.5:8080/", rules)).toBe(true);
    expect(shouldBypassProxy("http://11.0.0.1/", rules)).toBe(false);
    expect(shouldBypassProxy("https://registry.example.com:8443/pkg", rules)).toBe(true);
    expect(shouldBypassProxy("https://registry.example.com:443/pkg", rules)).toBe(false);
    expect(shouldBypassProxy("https://api.github.com/", rules)).toBe(false);
  });

  it("creates undici dispatchers skipping loopback and NO_PROXY, and honors applyToServerRequests", async () => {
    const { store } = createTempStore();
    const service = new ProxySettingsService(store);
    vi.stubEnv("HTTP_PROXY", "");
    vi.stubEnv("http_proxy", "");
    vi.stubEnv("HTTPS_PROXY", "");
    vi.stubEnv("https_proxy", "");
    vi.stubEnv("ALL_PROXY", "");
    vi.stubEnv("all_proxy", "");

    service.update({
      mode: "manual",
      httpProxy: "http://127.0.0.1:7890",
      httpsProxy: "http://127.0.0.1:7890",
      noProxy: "*.corp.local",
      applyToServerRequests: true,
    });

    expect(service.createUndiciDispatcher("http://127.0.0.1:4317/api/health")).toBeUndefined();
    expect(service.createUndiciDispatcher("http://localhost:4317/api/health")).toBeUndefined();
    expect(service.createUndiciDispatcher("http://[::1]:4317/api/health")).toBeUndefined();
    expect(service.createUndiciDispatcher("https://git.corp.local/api")).toBeUndefined();

    const httpsDispatcher = service.createUndiciDispatcher("https://api.github.com/repos");
    expect(httpsDispatcher).toBeDefined();
    await httpsDispatcher?.destroy();

    // Disable applyToServerRequests -> returns undefined unless agentOverrides sets one
    service.update({ applyToServerRequests: false });
    expect(service.createUndiciDispatcher("https://api.github.com/repos")).toBeUndefined();
    const overrideDispatcher = service.createUndiciDispatcher("https://api.github.com/repos", {
      HTTPS_PROXY: "http://127.0.0.1:9999",
    });
    expect(overrideDispatcher).toBeDefined();
    await overrideDispatcher?.destroy();

    // SOCKS5 dispatcher is supported
    service.update({
      applyToServerRequests: true,
      httpProxy: "",
      httpsProxy: "",
      allProxy: "socks5h://127.0.0.1:7891",
    });
    const socksDispatcher = service.createUndiciDispatcher("https://api.github.com/repos");
    expect(socksDispatcher).toBeDefined();
    await socksDispatcher?.destroy();
  });

  it("tests connectivity directly for loopback targets, through an HTTP proxy, and through a SOCKS5 proxy", async () => {
    const { store } = createTempStore();
    const service = new ProxySettingsService(store);

    // 1. Direct loopback server (always bypasses manual proxy)
    const directServer = await startHttpServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });
    const loopbackResult = await service.testConnection(
      { mode: "manual", httpProxy: "http://127.0.0.1:1" },
      `http://127.0.0.1:${directServer.port}/ping`,
    );
    expect(loopbackResult.ok).toBe(true);
    expect(loopbackResult.statusCode).toBe(200);
    expect(loopbackResult.proxyUsed).toBeUndefined();

    // 2. Local HTTP CONNECT proxy server with Basic Auth check
    let seenProxyAuth: string | undefined;
    const httpProxy = await startHttpServer((_req, res) => {
      res.writeHead(405);
      res.end();
    });
    httpProxy.server.on("connect", (req, socket) => {
      seenProxyAuth = req.headers["proxy-authorization"];
      if (!seenProxyAuth) {
        socket.end("HTTP/1.1 407 Proxy Authentication Required\r\nConnection: close\r\n\r\n");
        return;
      }
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      socket.once("data", () => {
        socket.end("HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 7\r\nConnection: close\r\n\r\nproxied");
      });
    });

    const httpProxyResult = await service.testConnection(
      {
        mode: "manual",
        httpProxy: `http://alice:topsecret@127.0.0.1:${httpProxy.port}`,
      },
      "http://example.test/health",
    );
    expect(httpProxyResult.ok).toBe(true);
    expect(httpProxyResult.statusCode).toBe(200);
    expect(httpProxyResult.proxyUsed).toBe(`http://alice:***@127.0.0.1:${httpProxy.port}`);
    expect(JSON.stringify(httpProxyResult)).not.toContain("topsecret");
    expect(seenProxyAuth).toBe(`Basic ${Buffer.from("alice:topsecret").toString("base64")}`);

    // 407 Proxy Auth failure
    const authFail = await service.testConnection(
      { mode: "manual", httpProxy: `http://127.0.0.1:${httpProxy.port}` },
      "http://example.test/health",
    );
    expect(authFail.ok).toBe(false);
    expect(authFail.error).toBeTruthy();

    // 3. Local SOCKS5 proxy with RFC 1929 username/password auth
    const socksProxy = await startMockSocks5Proxy("bob", "socksSecret");
    const socksResult = await service.testConnection(
      {
        mode: "manual",
        allProxy: `socks5://bob:socksSecret@127.0.0.1:${socksProxy.port}`,
      },
      "http://example.test/ping",
    );
    expect(socksResult.ok).toBe(true);
    expect(socksResult.statusCode).toBe(200);
    expect(socksResult.proxyUsed).toBe(`socks5://bob:***@127.0.0.1:${socksProxy.port}`);
    expect(JSON.stringify(socksResult)).not.toContain("socksSecret");
    expect(socksProxy.seenAuth).toEqual(["bob:socksSecret"]);

    // 4. Slow server triggers timeout cleanly
    const hangingServer = await startHttpServer(() => {
      // intentionally never responds
    });
    const timeoutResult = await service.testConnection(
      { mode: "direct" },
      `http://127.0.0.1:${hangingServer.port}/slow`,
      { timeoutMs: 150 },
    );
    expect(timeoutResult.ok).toBe(false);
    expect(timeoutResult.error).toContain("超时");

    // 5. Invalid target URL fails gracefully
    const badTarget = await service.testConnection(undefined, "ftp://example.com");
    expect(badTarget.ok).toBe(false);
    expect(badTarget.error).toContain("http://");
  });

  it("routes CliUpdates and QuotaService requests via global proxy when applyToServerRequests is enabled", async () => {
    const { store } = createTempStore();
    const proxyService = new ProxySettingsService(store);
    proxyService.update({
      mode: "manual",
      httpProxy: "http://127.0.0.1:7890",
      httpsProxy: "http://127.0.0.1:7890",
      applyToServerRequests: true,
    });

    const spy = vi.spyOn(proxyService, "createUndiciDispatcher");

    // CliUpdates calls createUndiciDispatcher for registry.npmjs.org
    const updates = new CliUpdates(proxyService);
    const agent: AgentCliHealth = {
      providerId: "codex",
      displayName: "Codex",
      installed: true,
      npmPackage: "@openai/codex",
      version: "1.0.0",
      supportsStructuredChat: true,
      supportsInteractiveCli: true,
      supportsSessionResume: true,
    };
    spy.mockReturnValueOnce(undefined); // avoid hitting real network
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => Response.json({ name: "@openai/codex", version: "1.2.0" })) as typeof fetch;
    try {
      const releases = await updates.check([agent], true);
      expect(releases).toMatchObject([{ id: "codex", status: "available", latest: "1.2.0" }]);
      expect(spy).toHaveBeenCalledWith("https://registry.npmjs.org/@openai%2Fcodex/latest");
    } finally {
      globalThis.fetch = origFetch;
      updates.cancel();
    }

    // QuotaService picks up proxySettings and re-syncs when proxy revision changes
    const readSpy = vi.fn(async (..._args: unknown[]) => ({
      providerId: "kimi" as const,
      status: "ok" as const,
      planType: null,
      usedPercent: 10,
      buckets: [],
      fetchedAt: new Date().toISOString(),
    }));
    const quotas = new QuotaService(
      {
        settings: {
          revision: 0, surface: "chat", preferred: "codex", permission: "worktree_write",
          withoutAuto: "ask", isolatedAutoFullAccess: false, codexTerminalIsolation: true,
          codexSharedServerWarning: true, checkCliUpdates: false, profiles: {},
        },
        agents: [{ ...agent, providerId: "kimi" }],
        getEnv: () => ({}),
        proxySettings: proxyService,
      },
      vi.fn(),
      readSpy,
    );
    try {
      await quotas.refresh();
      expect(readSpy).toHaveBeenCalledTimes(1);
      expect(readSpy.mock.calls[0][4]).toBe(proxyService);

      // Updating proxy settings bumps revision, causing QuotaService to refresh instead of reusing stale cache
      proxyService.update({ mode: "direct" });
      await quotas.refresh();
      expect(readSpy).toHaveBeenCalledTimes(2);
    } finally {
      await quotas.close();
    }
  });
});
