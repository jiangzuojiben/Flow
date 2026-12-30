import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { DEFAULT_AGENTS, type AgentCliHealth, type AgentProviderId, type WsServerMessage } from "@flow/shared";
import * as cliHealth from "./cliHealth.js";
import { createFlowServer } from "../server.js";
import { parseQuota, quotaProviders } from "./quotaParsers.js";
import { QuotaService } from "./quotaService.js";
import {
  invalidateSystemProxyCache,
  parseMacScutilOutput,
  parseWindowsProxyOverride,
  parseWindowsProxyServer,
  parseWindowsRegistryOutput,
  resolveProxyForUrl,
} from "./systemProxy.js";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("cross-spawn", () => ({ spawn }));
const fetcher = vi.hoisted(() => vi.fn<(url: string, init: RequestInit) => Promise<Response>>());
vi.mock("undici", async load => ({ ...await load<typeof import("undici")>(), fetch: fetcher }));

const now = Date.parse("2026-01-01T00:00:00Z");
const later = "2026-01-01T01:00:00.000Z";
const agy = { command: { data: { groups: [
  { name: "Gemini Models", buckets: [
    { name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.86, reset_time: later },
    { name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
  ] },
  { name: "Claude and GPT models", buckets: [{ window: "5h", remaining_fraction: 0.05 }] },
] } } };

describe("account usage formats", () => {
  it("reads agy command groups, inverts fractions and drops epoch placeholders", () => {
    expect(parseQuota("antigravity", agy)).toMatchObject({ status: "ok", usedPercent: 95, buckets: [
      { label: "Gemini · 5 小时", usedPercent: 14, resetAt: later },
      { label: "Gemini · 7 天", usedPercent: 0 },
      { label: "Claude / GPT · 5 小时", usedPercent: 95 },
    ] });
    expect(parseQuota("antigravity", agy).buckets[1]).not.toHaveProperty("resetAt");
  });

  it("preserves Codex percentages, supplementary limits and absolute / relative reset times", () => {
    const quota = parseQuota("codex", {
      plan_type: "plus", rate_limit: {
        primary_window: { used_percent: 1, limit_window_seconds: 18000, reset_at: Date.parse(later) / 1000 },
        secondary_window: { used_percent: 80, limit_window_seconds: 604800, reset_after_seconds: 3600 },
      },
      additional_rate_limits: [{ limit_name: "Spark", rate_limit: { primary_window: { used_percent: 59 } } }],
    }, undefined, now);
    expect(quota).toMatchObject({ planType: "plus", usedPercent: 80, buckets: [
      { label: "5 小时", usedPercent: 1, resetAt: later }, { label: "7 天", resetAt: later },
      { label: "Spark · 主窗口", usedPercent: 59 },
    ] });
  });

  it("parses Codex app-server RPC rateLimits and individual spend limits", () => {
    const rpcQuota = parseQuota("codex", {
      rateLimits: {
        limitId: "codex",
        planType: "prolite",
        primary: { usedPercent: 78, windowDurationMins: 10080, resetsAt: Date.parse(later) / 1000 },
        secondary: { usedPercent: 12, windowDurationMins: 300, resetsAt: Date.parse(later) / 1000 },
      },
      rateLimitsByLimitId: {
        codex: { limitId: "codex", primary: { usedPercent: 78, windowDurationMins: 10080 } },
        spark: { limitId: "spark", limitName: "Spark", primary: { usedPercent: 30, windowDurationMins: 300 } },
      },
    }, undefined, now);
    expect(rpcQuota).toMatchObject({
      status: "ok",
      planType: "prolite",
      usedPercent: 78,
      buckets: [
        { label: "7 天", usedPercent: 78, resetAt: later },
        { label: "5 小时", usedPercent: 12, resetAt: later },
        { label: "Spark · 5 小时", usedPercent: 30 },
      ],
    });
    const capped = parseQuota("codex", {
      rateLimits: { individualLimit: { remainingPercent: 25, resetsAt: Date.parse(later) / 1000 } },
    }, undefined, now);
    expect(capped).toMatchObject({ status: "ok", usedPercent: 75, buckets: [{ label: "月度额度", usedPercent: 75, resetAt: later }] });
  });

  it("handles optional Claude model windows without treating disabled extra usage as a limit", () => {
    expect(parseQuota("claude", {
      five_hour: { utilization: 0 }, seven_day: null, seven_day_sonnet: { utilization: 81.4, resets_at: later },
      extra_usage: { is_enabled: false, utilization: 100 },
    }, "max")).toMatchObject({ planType: "max", usedPercent: 81, buckets: [
      { label: "5 小时", usedPercent: 0 }, { label: "Sonnet · 7 天", usedPercent: 81, resetAt: later },
    ] });
  });

  it("converts Gemini remaining fractions per model, preserving explicit exhaustion", () => {
    expect(parseQuota("gemini", { buckets: [
      { modelId: "pro", remainingFraction: 0.2, resetTime: later }, { modelId: "flash", remainingFraction: 0 },
      { modelId: "missing" },
    ] })).toMatchObject({ usedPercent: 100, buckets: [
      { label: "pro", usedPercent: 80, resetAt: later }, { label: "flash", usedPercent: 100 },
    ] });
  });

  it("handles Copilot remaining percentages and counts, skipping unlimited requests", () => {
    expect(parseQuota("copilot", { copilot_plan: "pro", quota_reset_date: later, quota_snapshots: {
      premium_interactions: { percent_remaining: 5 }, chat: { unlimited: true, percent_remaining: 0 },
      completions: { entitlement: 500, remaining: 400 },
    } })).toMatchObject({ planType: "pro", usedPercent: 95, buckets: [
      { usedPercent: 95, resetAt: later }, { usedPercent: 20, resetAt: later },
    ] });
  });

  it("converts string-valued Kimi counts and rolling windows", () => {
    expect(parseQuota("kimi", {
      user: { membership: { level: "LEVEL_INTERMEDIATE" } }, usage: { limit: "100", remaining: "25" },
      limits: [{ window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" }, detail: { limit: "200", remaining: "40", resetTime: later } }],
    })).toMatchObject({ usedPercent: 80, planType: "INTERMEDIATE", buckets: [
      { usedPercent: 75 }, { usedPercent: 80, label: "5 小时", resetAt: later },
    ] });
  });

  it("keeps DeepSeek balances separate without inventing an allowance", () => {
    expect(parseQuota("dsh", { balance_infos: [
      { currency: "CNY", total_balance: "0.00" }, { currency: "USD", total_balance: "1.024" },
    ] })).toMatchObject({ status: "ok", usedPercent: null, buckets: [], balances: [
      { currency: "CNY", amount: 0 }, { currency: "USD", amount: 1.024 },
    ] });
  });

  it("never turns missing or malformed fields into zero usage", () => {
    for (const id of quotaProviders) expect(parseQuota(id, null)).toMatchObject({ status: "unavailable", usedPercent: null });
    expect(parseQuota("kimi", { usage: { limit: "0", remaining: 0 } }).usedPercent).toBeNull();
    expect(parseQuota("claude", { five_hour: { utilization: null } }).usedPercent).toBeNull();
    expect(parseQuota("gemini", { buckets: [{ remainingFraction: "oops" }] }).usedPercent).toBeNull();
  });
});

function installed(providerId: AgentProviderId): AgentCliHealth {
  return { providerId, displayName: providerId, installed: true, supportsInteractiveCli: true,
    supportsStructuredChat: true, supportsSessionResume: true };
}

afterEach(() => {
  spawn.mockReset();
  fetcher.mockReset();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("quota polling", () => {
  it("skips expired OAuth credentials and reads the renewed CLI login on manual refresh", async () => {
    const root = mkdtempSync(join(tmpdir(), "flow-quota-login-"));
    const service = new QuotaService({ settings: DEFAULT_AGENTS, agents: [installed("gemini"), installed("kimi")],
      getEnv: () => ({ GEMINI_CLI_HOME: root, KIMI_CODE_HOME: root, KIMI_CODE_API_KEY: "", KIMI_API_KEY: "",
        GOOGLE_OAUTH_ACCESS_TOKEN: "" }) }, vi.fn());
    try {
      mkdirSync(join(root, ".gemini"));
      mkdirSync(join(root, "credentials"));
      const kimi = join(root, "credentials", "kimi-code.json");
      writeFileSync(join(root, ".gemini", "oauth_creds.json"),
        JSON.stringify({ access_token: "old", expiry_date: Date.now() - 10000 }));
      writeFileSync(kimi, JSON.stringify({ access_token: "old", expires_at: Math.floor(Date.now() / 1000) - 10 }));
      expect((await service.refresh()).quotas.map(q => q.status)).toEqual(["expired", "expired"]);
      expect(fetcher).not.toHaveBeenCalled();
      writeFileSync(kimi, JSON.stringify({ access_token: "new", expires_at: Math.floor(Date.now() / 1000) + 3600 }));
      fetcher.mockResolvedValueOnce(Response.json({ usage: { limit: 100, remaining: 60 } }));
      expect((await service.refresh(true)).quotas).toMatchObject([{ status: "expired" }, { usedPercent: 40 }]);
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally {
      await service.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("queries gh directly and never shows a different GitHub account's quota", async () => {
    const home = mkdtempSync(join(tmpdir(), "flow-test-copilot-"));
    writeFileSync(join(home, "config.json"), JSON.stringify({
      lastLoggedInUser: { host: "https://github.com", login: "expected" },
    }));
    const settings = { settings: DEFAULT_AGENTS, agents: [installed("copilot")],
      getEnv: () => ({ COPILOT_HOME: home, COPILOT_GITHUB_TOKEN: "", GH_TOKEN: "", GITHUB_TOKEN: "" }) };
    const service = new QuotaService(settings, vi.fn());
    try {
      for (const login of ["other", "Expected"]) {
        spawn.mockImplementationOnce(() => {
          const proc = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
          queueMicrotask(() => {
            proc.stdout.end(JSON.stringify({ login, quota_snapshots: { premium_interactions: { percent_remaining: 15 } } }));
            proc.emit("close", 0);
          });
          return proc;
        });
      }
      expect((await service.refresh()).quotas).toMatchObject([{ status: "unauthenticated", usedPercent: null }]);
      const result = await service.refresh(true);
      expect(result.quotas).toMatchObject([{ status: "ok", usedPercent: 85 }]);
      expect(JSON.stringify(result)).not.toContain("Expected");
      expect(spawn).toHaveBeenCalledWith("gh", ["api", "--hostname", "github.com", "/copilot_internal/user"],
        expect.objectContaining({ shell: false }));
    } finally {
      await service.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("applies an agent's HTTPS proxy only to its own quota requests", async () => {
    fetcher.mockImplementation(async () => Response.json({ usage: { limit: 100, remaining: 25 } }));
    let proxy = "http://127.0.0.1:1234";
    const service = new QuotaService({ settings: DEFAULT_AGENTS, agents: [installed("kimi")],
      getEnv: () => ({ KIMI_CODE_API_KEY: "test", https_proxy: proxy, HTTPS_PROXY: proxy }) }, vi.fn());
    expect((await service.refresh()).quotas[0].usedPercent).toBe(75);
    expect(fetcher.mock.calls[0][1].dispatcher).toBeDefined();
    proxy = "";
    await service.refresh();
    expect(fetcher.mock.calls[1][1].dispatcher).toBeUndefined();
    await service.close();
  });

  it.runIf(process.platform === "win32")("collects agy with anonymous handles when Windows denies pipes", async () => {
    const settings = { settings: DEFAULT_AGENTS, getEnv: () => ({}),
      agents: [{ ...installed("antigravity"), binaryPath: "agy.exe" }] };
    spawn.mockImplementationOnce(() => { throw Object.assign(new Error("spawn EPERM"), { code: "EPERM" }); });
    spawn.mockImplementationOnce((_file, _args, { stdio }) => {
      const proc = new EventEmitter();
      writeSync(stdio[1], JSON.stringify(agy));
      writeSync(stdio[2], "diagnostics");
      queueMicrotask(() => proc.emit("close", 0));
      return proc;
    });
    const service = new QuotaService(settings, vi.fn());
    expect((await service.refresh()).quotas).toMatchObject([{ status: "ok", usedPercent: 95 }]);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(spawn).toHaveBeenLastCalledWith("agy.exe", ["usage", "--json"], expect.objectContaining({
      stdio: ["ignore", expect.any(Number), expect.any(Number)], shell: false,
    }));
    await service.close();
  });

  it("does not retry agy after a started command reports a rate limit", async () => {
    const settings = { settings: DEFAULT_AGENTS, getEnv: () => ({}),
      agents: [{ ...installed("antigravity"), binaryPath: "agy" }] };
    spawn.mockImplementationOnce(() => {
      const proc = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
      queueMicrotask(() => {
        proc.stderr.end("HTTP 429 Too Many Requests");
        proc.emit("close", 1);
      });
      return proc;
    });
    const service = new QuotaService(settings, vi.fn());
    expect((await service.refresh()).quotas).toMatchObject([{ status: "rate_limited", retryAt: expect.any(String) }]);
    await service.refresh(true);
    expect(spawn).toHaveBeenCalledTimes(1);
    await service.close();
  });

  it("publishes fast replies while another CLI is pending, then publishes the completed batch", async () => {
    vi.useFakeTimers();
    const settings = { settings: DEFAULT_AGENTS, getEnv: () => ({}), agents: [installed("claude"), installed("antigravity")] };
    let finish!: () => void;
    const slow = new Promise<void>(resolve => { finish = resolve; });
    const publish = vi.fn();
    const service = new QuotaService(settings, publish, async id => {
      if (id === "antigravity") await slow;
      return parseQuota(id, id === "claude" ? { five_hour: { utilization: 10 } } : agy);
    });
    const pending = service.refresh();
    await vi.advanceTimersByTimeAsync(300);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(service.list()).toMatchObject([{ providerId: "claude", usedPercent: 10 }]);
    finish();
    await pending;
    expect(publish).toHaveBeenCalledTimes(2);
    expect(service.list()).toHaveLength(2);
    await service.close();
  });

  it("coalesces in-flight work, caches results and never lets manual refresh bypass 429 backoff", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const settings = { settings: DEFAULT_AGENTS, getEnv: () => ({ DEEPSEEK_API_KEY: "test-only" }),
      agents: [installed("dsh"), { ...installed("codex"), enabled: false }, installed("mock")] };
    const publish = vi.fn();
    fetcher.mockImplementation(async () => Response.json({ balance_infos: [{ currency: "CNY", total_balance: "1" }] }));
    const service = new QuotaService(settings, publish);
    await Promise.all([service.refresh(), service.refresh(true)]);
    await service.refresh();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(300_001);
    await service.refresh();
    expect(fetcher).toHaveBeenCalledTimes(2);
    fetcher.mockResolvedValueOnce(new Response("test-only", { status: 429, headers: { "Retry-After": "400" } }));
    const result = await service.refresh(true);
    expect(result.quotas).toMatchObject([{ status: "rate_limited", retryAt: new Date(Date.now() + 400_000).toISOString() }]);
    expect(JSON.stringify(result)).not.toContain("test-only");
    vi.advanceTimersByTime(399_999);
    await service.refresh(true);
    expect(fetcher).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(1);
    fetcher.mockResolvedValueOnce(new Response(null, { status: 429 }));
    await service.refresh();
    expect(service.list()[0].retryAt).toBe(new Date(Date.now() + 600_000).toISOString());
    await service.close();
  });

  it("discards late results after profile changes and isolates failures", async () => {
    let override = "old";
    const settings = { settings: DEFAULT_AGENTS, getEnv: () => ({ HOME: override }),
      agents: [installed("claude"), installed("codex")] };
    const service = new QuotaService(settings, vi.fn(), async id => {
      if (id === "codex") throw new Error("private");
      return parseQuota(id, { five_hour: { utilization: override === "old" ? 90 : 10 } });
    });
    const first = service.refresh();
    override = "new";
    service.sync();
    await first;
    expect(service.list()).toEqual([]);
    await service.refresh();
    expect(service.list()).toMatchObject([{ usedPercent: 10 }, { status: "error", usedPercent: null }]);
    expect(JSON.stringify(service.list())).not.toContain("private");
    await service.close();
  });

  it("collects all seven via the runtime and pushes only normalized quota data over WebSocket", async () => {
    const root = mkdtempSync(join(tmpdir(), "flow-quota-"));
    const file = join(root, "agy");
    spawn.mockImplementationOnce(() => {
      const proc = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
      queueMicrotask(() => {
        proc.stdout.end(JSON.stringify(agy));
        proc.emit("close", 0);
      });
      return proc;
    });
    vi.spyOn(cliHealth, "detectInstalledAgentClis").mockResolvedValue(quotaProviders.map(id => ({
      ...installed(id), binaryPath: id === "antigravity" ? file : undefined,
    })));
    for (const name of ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "GEMINI_CLI_HOME", "KIMI_CODE_HOME", "DSH_HOME"]) vi.stubEnv(name, root);
    for (const name of ["CLAUDE_CODE_OAUTH_TOKEN", "KIMI_CODE_API_KEY", "KIMI_API_KEY", "DEEPSEEK_API_KEY",
      "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_PROJECT_ID", "GOOGLE_OAUTH_ACCESS_TOKEN"]) vi.stubEnv(name, "");
    vi.stubEnv("COPILOT_GITHUB_TOKEN", "secret-token");
    mkdirSync(join(root, "credentials"));
    mkdirSync(join(root, ".gemini"));
    writeFileSync(join(root, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "secret-token", subscriptionType: "max" } }));
    writeFileSync(join(root, "auth.json"), JSON.stringify({ tokens: { access_token: "secret-token", account_id: "my-account" } }));
    writeFileSync(join(root, ".gemini", "oauth_creds.json"), JSON.stringify({ access_token: "secret-token" }));
    writeFileSync(join(root, "credentials", "kimi-code.json"), JSON.stringify({ access_token: "secret-token" }));
    writeFileSync(join(root, ".credentials.yaml"), "records:\n  ignored: true\nrefs:\n  DEEPSEEK_API_KEY: sk-secret-token\n");
    fetcher.mockImplementation(async (url, init) => {
      const headers = new Headers(init.headers);
      expect(init.redirect).toBe("error");
      expect(headers.get("authorization")).toBe("Bearer " + (url.endsWith("/balance") ? "sk-secret-token" : "secret-token"));
      switch (url) {
        case "https://chatgpt.com/backend-api/wham/usage":
          expect(headers.get("chatgpt-account-id")).toBe("my-account");
          return Response.json({ rate_limit: { primary_window: { used_percent: 25 } } });
        case "https://api.anthropic.com/api/oauth/usage": return Response.json({ five_hour: { utilization: 12 } });
        case "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist":
          return Response.json({ cloudaicompanionProject: "test", currentTier: { name: "Pro" } });
        case "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota":
          expect(JSON.parse(String(init.body))).toEqual({ project: "test" });
          return Response.json({ buckets: [{ modelId: "test", remainingFraction: 0.9 }] });
        case "https://api.github.com/copilot_internal/user": return Response.json({ quota_snapshots: { chat: { percent_remaining: 1 } } });
        case "https://api.kimi.com/coding/v1/usages": return Response.json({ usage: { limit: 100, remaining: 50 } });
        case "https://api.deepseek.com/user/balance": return Response.json({ balance_infos: [{ currency: "USD", total_balance: 3 }] });
        default: throw new Error("unexpected URL");
      }
    });
    const runtime = await createFlowServer({ dataDir: join(root, "db"), port: 0 });
    const socket = new WebSocket("ws://127.0.0.1:" + runtime.port + "/ws");
    try {
      await once(socket, "message");
      // A slower machine can deliver several partial batches before the final snapshot.
      const pushed: WsServerMessage[] = [];
      socket.on("message", raw => pushed.push(JSON.parse(String(raw))));
      const { quotas } = await runtime.executeCommand({ type: "agents.refreshQuotas" });
      expect(quotas).toHaveLength(7);
      expect(spawn).toHaveBeenCalledWith(file, ["usage", "--json"], expect.objectContaining({ shell: false }));
      expect(quotas.map(q => q.status)).toEqual(Array(7).fill("ok"));
      expect(quotas.map(q => q.usedPercent)).toEqual([12, 25, 95, 99, null, 10, 50]);
      expect(fetcher).toHaveBeenCalledTimes(7);
      await vi.waitFor(() => expect(pushed.at(-1)).toMatchObject({ kind: "state.snapshot", snapshot: { agentQuotas: quotas } }));
      expect(JSON.stringify(pushed)).not.toMatch(/secret-token|my-account/);
    } finally {
      socket.close();
      await runtime.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it("parses Windows/macOS system proxy settings and resolves fallback precedence", async () => {
    invalidateSystemProxyCache();
    expect(parseWindowsProxyServer("127.0.0.1:7897")).toEqual({
      httpProxy: "http://127.0.0.1:7897",
      httpsProxy: "http://127.0.0.1:7897",
    });
    expect(parseWindowsProxyServer("http=127.0.0.1:8080;https=127.0.0.1:8443")).toEqual({
      httpProxy: "http://127.0.0.1:8080",
      httpsProxy: "http://127.0.0.1:8443",
    });
    expect(parseWindowsProxyOverride("*.local;<local>;10.*")).toBe("*.local,localhost,127.0.0.1,::1,10.*");
    expect(parseWindowsRegistryOutput(
      "    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    127.0.0.1:7897\r\n    ProxyOverride    REG_SZ    <local>\r\n",
    )).toEqual({
      httpProxy: "http://127.0.0.1:7897",
      httpsProxy: "http://127.0.0.1:7897",
      noProxy: "localhost,127.0.0.1,::1",
    });
    expect(parseWindowsRegistryOutput("    ProxyEnable    REG_DWORD    0x0\r\n    ProxyServer    REG_SZ    127.0.0.1:7897\r\n")).toBeNull();
    expect(parseMacScutilOutput("  HTTPSEnable : 1\n  HTTPSProxy : 127.0.0.1\n  HTTPSPort : 7890\n")).toEqual({
      httpProxy: "http://127.0.0.1:7890",
      httpsProxy: "http://127.0.0.1:7890",
      noProxy: "",
    });
    const fakeSystem = async () => ({ httpProxy: "http://127.0.0.1:7897", httpsProxy: "http://127.0.0.1:7897", noProxy: "localhost" });
    expect(await resolveProxyForUrl({}, "https://chatgpt.com/backend-api/wham/usage", undefined, fakeSystem)).toEqual({
      proxyUrl: "http://127.0.0.1:7897",
      noProxy: "localhost",
      fromSystem: true,
    });
    expect(await resolveProxyForUrl({ HTTPS_PROXY: "http://127.0.0.1:9999" }, "https://chatgpt.com/backend-api/wham/usage", undefined, fakeSystem)).toEqual({
      proxyUrl: "http://127.0.0.1:9999",
      noProxy: "",
      fromSystem: false,
    });
    expect(await resolveProxyForUrl({ HTTPS_PROXY: "" }, "https://chatgpt.com/backend-api/wham/usage", undefined, fakeSystem)).toEqual({
      noProxy: "",
      fromSystem: false,
    });
  });

  it("reads Codex quota via app-server RPC first and falls back to wham/usage HTTP on RPC failure", async () => {
    const home = mkdtempSync(join(tmpdir(), "flow-codex-rpc-"));
    writeFileSync(join(home, "auth.json"), JSON.stringify({ tokens: { access_token: "tok", account_id: "acct" } }));
    const settings = {
      settings: DEFAULT_AGENTS,
      agents: [{ ...installed("codex"), binaryPath: "codex" }],
      getEnv: () => ({ CODEX_HOME: home, HTTPS_PROXY: "" }),
    };
    const service = new QuotaService(settings, vi.fn());
    try {
      // 1. Primary path: codex app-server RPC succeeds without hitting HTTP
      spawn.mockImplementationOnce(() => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const proc = Object.assign(new EventEmitter(), { stdin, stdout, stderr, exitCode: null, signalCode: null, pid: 0 });
        stdin.on("data", chunk => {
          for (const line of String(chunk).split("\n").filter(Boolean)) {
            const msg = JSON.parse(line);
            if (msg.method === "initialize") stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\n");
            if (msg.method === "account/rateLimits/read") {
              stdout.write(JSON.stringify({
                jsonrpc: "2.0", id: msg.id,
                result: { rateLimits: { planType: "prolite", primary: { usedPercent: 78, windowDurationMins: 10080 } } },
              }) + "\n");
            }
          }
        });
        return proc;
      });
      expect((await service.refresh()).quotas).toMatchObject([{ providerId: "codex", status: "ok", planType: "prolite", usedPercent: 78 }]);
      expect(fetcher).not.toHaveBeenCalled();

      // 2. Fallback path: RPC exits with error -> falls back to wham/usage with Codex headers
      spawn.mockImplementationOnce(() => {
        const proc = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null, pid: 0,
        });
        queueMicrotask(() => {
          proc.stderr.end("rpc unavailable");
          proc.emit("close", 1);
        });
        return proc;
      });
      fetcher.mockResolvedValueOnce(Response.json({
        plan_type: "plus",
        rate_limit: { primary_window: { used_percent: 42, limit_window_seconds: 18000 } },
      }));
      expect((await service.refresh(true)).quotas).toMatchObject([{ providerId: "codex", status: "ok", planType: "plus", usedPercent: 42 }]);
      expect(fetcher).toHaveBeenCalledTimes(1);
      const headers = new Headers(fetcher.mock.calls[0][1].headers);
      expect(headers.get("openai-beta")).toBe("codex-1");
      expect(headers.get("chatgpt-account-id")).toBe("acct");
    } finally {
      await service.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
