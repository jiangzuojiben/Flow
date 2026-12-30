import { spawn } from "cross-spawn";
import { randomUUID } from "node:crypto";
import { open, readFile, stat, unlink, type FileHandle } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { buildConfiguredProxyEnv, type AgentQuota } from "@flow/shared";
import type { AgentSettingsService } from "./agentSettings.js";
import type { ProxySettingsService } from "../system/proxySettings.js";
import { killProcessTree } from "./processTree.js";
import { parseQuota, quotaProviders, record, text, type QuotaProvider } from "./quotaParsers.js";
import { invalidateSystemProxyCache, isHttpProxyUrl, resolveProxyForUrl } from "./systemProxy.js";

const ttl = 5 * 60_000;
const maxBytes = 512 * 1024;
const assist = "https://cloudcode-pa.googleapis.com/v1internal:";

class QuotaFailure extends Error {
  constructor(readonly status: Exclude<AgentQuota["status"], "ok">, readonly retryAt = 0) {
    super(status);
  }
}

// Let each CLI own its refresh token. A subsequent refresh rereads its login file.
function accessToken(value: unknown, expiration: unknown) {
  const token = text(value);
  const at = Number(expiration);
  if (token && at > 0 && (at < 1e12 ? at * 1000 : at) <= Date.now()) throw new QuotaFailure("expired");
  return token;
}

async function localFile(path: string) {
  if (!isAbsolute(path)) return "";
  try {
    const info = await stat(path);
    if (info.isFile() && info.size <= maxBytes) return await readFile(path, "utf8");
  } catch { /* Login files are optional. */ }
  return "";
}

async function credentials(path: string) {
  const source = await localFile(path);
  // Copilot CLI writes full-line comments in config.json.
  return record(source ? JSON.parse(source.replace(/^\s*\/\/.*$/gm, "")) : undefined);
}

// Remove the name before the process starts. Only the inherited handles can
// access the output, and the OS reclaims it when the last handle closes.
async function anonymousOutput() {
  const path = join(tmpdir(), "flow-quota-" + randomUUID());
  const handle = await open(path, "wx+", 0o600);
  try {
    await unlink(path);
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function readOutput(handle: FileHandle, limit: number) {
  const buffer = Buffer.alloc(Math.min((await handle.stat()).size, limit + 1));
  const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
  if (bytesRead > limit) throw new QuotaFailure("error");
  return buffer.toString("utf8", 0, bytesRead);
}

async function quotaCommand(file: string, args: string[], env: NodeJS.ProcessEnv, signal: AbortSignal) {
  try {
    return await command(file, args, env, signal);
  } catch (error) {
    // Windows can deny pipe creation before spawn. Never retry a started
    // command or redirect credential helpers such as gh auth token.
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    await using stdout = await anonymousOutput();
    await using stderr = await anonymousOutput();
    return await command(file, args, env, signal, { stdout, stderr });
  }
}

async function command(file: string, args: string[], env: NodeJS.ProcessEnv, signal: AbortSignal,
  capture?: { stdout: FileHandle; stderr: FileHandle }) {
  signal.throwIfAborted();
  let out = "", err = "";
  const code = await new Promise<number | null>((resolve, reject) => {
    const child = spawn(file, args, {
      cwd: homedir(), env, shell: false, detached: process.platform !== "win32", windowsHide: true,
      stdio: ["ignore", capture?.stdout.fd ?? "pipe", capture?.stderr.fd ?? "pipe"],
    });
    const stop = () => {
      if (child.exitCode === null && child.signalCode === null) killProcessTree(child.pid);
      reject(new QuotaFailure("error"));
    };
    signal.addEventListener("abort", stop, { once: true });
    child.stdout?.setEncoding("utf8").on("data", chunk => {
      if (out.length > maxBytes) return;
      out += chunk;
      if (out.length > maxBytes) stop();
    });
    child.stderr?.setEncoding("utf8").on("data", chunk => {
      if (err.length < 4096) err += chunk;
    });
    child.once("error", () => reject(new QuotaFailure("unavailable")));
    child.once("close", code => {
      signal.removeEventListener("abort", stop);
      resolve(code);
    });
  });
  if (capture) out = await readOutput(capture.stdout, maxBytes);
  if (code === 0) return out.trim();
  if (capture) err = await readOutput(capture.stderr, 4096);
  if (/\b429\b|too many requests|rate limit exceeded/i.test(err + out)) throw new QuotaFailure("rate_limited");
  throw new QuotaFailure(/login|sign in|unauthenticated|HTTP 401|bad credentials/i.test(err + out) ? "unauthenticated" : "error");
}

async function request(env: NodeJS.ProcessEnv, url: string, token: string | undefined, signal: AbortSignal,
  headers: Record<string, string> = {}, body?: object, proxySettings?: ProxySettingsService,
  overrides?: Record<string, string>) {
  if (!token) throw new QuotaFailure("unauthenticated");
  // Keep proxy routing local to this agent. Never change the runtime's global dispatcher.
  const { fetch, EnvHttpProxyAgent } = await import("undici");
  let resolved: { proxyUrl?: string; noProxy: string; fromSystem: boolean } | undefined;
  let dispatcher: import("undici").Dispatcher | undefined;
  if (proxySettings) {
    dispatcher = proxySettings.createUndiciDispatcher(url, overrides);
    if (!dispatcher && proxySettings.settings.mode === "system") {
      resolved = await resolveProxyForUrl(env, url, signal);
      dispatcher = isHttpProxyUrl(resolved.proxyUrl) ? new EnvHttpProxyAgent({
        httpsProxy: resolved.proxyUrl, httpProxy: resolved.proxyUrl, noProxy: resolved.noProxy,
      }) : undefined;
    }
  } else {
    resolved = await resolveProxyForUrl(env, url, signal);
    dispatcher = isHttpProxyUrl(resolved.proxyUrl) ? new EnvHttpProxyAgent({
      httpsProxy: resolved.proxyUrl, httpProxy: resolved.proxyUrl, noProxy: resolved.noProxy,
    }) : undefined;
  }
  try {
    const response = await fetch(url, {
      signal, redirect: "error", credentials: "omit", dispatcher,
      headers: { Accept: "application/json", Authorization: "Bearer " + token, ...headers,
        ...(body && { "Content-Type": "application/json" }) },
      ...(body && { method: "POST", body: JSON.stringify(body) }),
    });
    return await readResponse(response);
  } catch (error) {
    if (resolved?.fromSystem && !(error instanceof QuotaFailure)) invalidateSystemProxyCache();
    throw error;
  } finally {
    await dispatcher?.destroy();
  }
}

async function codexRpcRateLimits(file: string, env: NodeJS.ProcessEnv, signal: AbortSignal,
  proxySettings?: ProxySettingsService, overrides?: Record<string, string>) {
  const rpcSignal = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  const childEnv: NodeJS.ProcessEnv = { ...env };
  if (proxySettings?.settings.applyToServerRequests) {
    const proxyMerged = buildConfiguredProxyEnv(proxySettings.settings, process.env, overrides);
    for (const key of ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"]) {
      if (proxyMerged[key] === undefined) delete childEnv[key];
      else childEnv[key] = proxyMerged[key];
    }
  }
  if (!proxySettings || proxySettings.settings.mode === "system") {
    const resolved = await resolveProxyForUrl(childEnv, "https://chatgpt.com/backend-api/wham/usage", rpcSignal);
    if (resolved.proxyUrl && !childEnv.HTTPS_PROXY && !childEnv.https_proxy && !childEnv.ALL_PROXY && !childEnv.all_proxy) {
      childEnv.HTTPS_PROXY = resolved.proxyUrl;
      childEnv.HTTP_PROXY = resolved.proxyUrl;
      if (resolved.noProxy && !childEnv.NO_PROXY && !childEnv.no_proxy) childEnv.NO_PROXY = resolved.noProxy;
    }
  }
  rpcSignal.throwIfAborted();
  return await new Promise<Record<string, unknown>>((resolve, reject) => {
    const child = spawn(file, ["app-server", "--listen", "stdio://"], {
      cwd: homedir(), env: childEnv, shell: false, detached: process.platform !== "win32", windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let buffer = "", err = "", settled = false;
    const finish = (outcome: { ok: Record<string, unknown> } | { err: QuotaFailure }) => {
      if (settled) return;
      settled = true;
      rpcSignal.removeEventListener("abort", onAbort);
      try { child.stdin?.destroy(); } catch { /* ignore */ }
      if (child.exitCode === null && child.signalCode === null) killProcessTree(child.pid);
      if ("ok" in outcome) resolve(outcome.ok);
      else reject(outcome.err);
    };
    const onAbort = () => finish({ err: new QuotaFailure("error") });
    rpcSignal.addEventListener("abort", onAbort, { once: true });
    child.stderr?.setEncoding("utf8").on("data", chunk => {
      if (err.length < 4096) err += chunk;
    });
    child.stdout?.setEncoding("utf8").on("data", chunk => {
      if (buffer.length > maxBytes) return finish({ err: new QuotaFailure("error") });
      buffer += chunk;
      let idx: number;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let msg: Record<string, unknown>;
        try { msg = record(JSON.parse(line)); } catch { continue; }
        if (msg.id === 1) {
          if (msg.error) {
            return finish({ err: new QuotaFailure("error") });
          }
          try {
            child.stdin?.write(JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} }) + "\n");
            child.stdin?.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "account/rateLimits/read", params: {} }) + "\n");
          } catch {
            return finish({ err: new QuotaFailure("error") });
          }
        } else if (msg.id === 2) {
          if (msg.error) {
            const message = text(record(msg.error).message) ?? "";
            if (/\b429\b|rate limit/i.test(message)) return finish({ err: new QuotaFailure("rate_limited") });
            if (/auth|login|sign in|unauthorized|401|token/i.test(message)) {
              return finish({ err: new QuotaFailure("unauthenticated") });
            }
            return finish({ err: new QuotaFailure("error") });
          }
          return finish({ ok: record(msg.result) });
        }
      }
    });
    child.stdin?.on("error", () => finish({ err: new QuotaFailure("error") }));
    child.once("error", () => finish({ err: new QuotaFailure("unavailable") }));
    child.once("close", () => {
      if (settled) return;
      if (/\b429\b|too many requests|rate limit/i.test(err)) return finish({ err: new QuotaFailure("rate_limited") });
      if (/login|sign in|unauthenticated|unauthorized|401/i.test(err)) return finish({ err: new QuotaFailure("unauthenticated") });
      finish({ err: new QuotaFailure("error") });
    });
    try {
      child.stdin?.write(JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "flow", version: "1.0.0" } },
      }) + "\n");
    } catch {
      finish({ err: new QuotaFailure("error") });
    }
  });
}

async function readResponse(response: import("undici").Response) {
  if (!response.ok) {
    await response.body?.cancel();
    const retry = response.headers.get("retry-after");
    if (response.status === 429 || response.status === 403 && retry) {
      const time = retry && /^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry ?? "");
      throw new QuotaFailure("rate_limited", Number.isFinite(time) && time < 8.64e15 ? time : 0);
    }
    throw new QuotaFailure([401, 403].includes(response.status) ? "unauthenticated" : "error");
  }
  if (!response.body) throw new QuotaFailure("unavailable");
  let size = 0;
  const chunks: Uint8Array[] = [];
  for await (const part of response.body) {
    if ((size += part.byteLength) > maxBytes) throw new QuotaFailure("error");
    chunks.push(part);
  }
  return record(JSON.parse(Buffer.concat(chunks).toString("utf8")));
}

async function copilotUsage(env: NodeJS.ProcessEnv, home: string, signal: AbortSignal,
  proxySettings?: ProxySettingsService, overrides?: Record<string, string>) {
  const fetchUsage = (token: string) => request(env, "https://api.github.com/copilot_internal/user", token, signal,
    { "User-Agent": "Flow-ADE" }, undefined, proxySettings, overrides);
  const token = env.COPILOT_GITHUB_TOKEN || env.GH_TOKEN || env.GITHUB_TOKEN;
  if (token) return fetchUsage(token);
  const config = await credentials(join(env.COPILOT_HOME || join(home, ".copilot"), "config.json"));
  const user = record(config.lastLoggedInUser ?? config.last_logged_in_user);
  const host = text(user.host) ?? "https://github.com";
  if (!/^(https:\/\/)?github\.com\/?$/i.test(host)) throw new QuotaFailure("unavailable");
  const login = text(user.login);
  const tokens = record(config.copilot_tokens);
  const saved = login && text(tokens[host + ":" + login]);
  if (saved) return fetchUsage(saved);
  // Keep the credential inside gh. Its active account can differ from Copilot's.
  const ghBase = proxySettings?.settings.applyToServerRequests
    ? buildConfiguredProxyEnv(proxySettings.settings, process.env, overrides)
    : { ...process.env };
  const raw = await quotaCommand("gh", ["api", "--hostname", "github.com", "/copilot_internal/user"],
    { ...ghBase, GH_PROMPT_DISABLED: "1", GH_CONFIG_DIR: env.GH_CONFIG_DIR }, signal);
  const data = record(JSON.parse(raw));
  if (login && text(data.login)?.toLowerCase() !== login.toLowerCase()) throw new QuotaFailure("unauthenticated");
  return data;
}

async function collect(id: QuotaProvider, file: string | undefined, overrides: Record<string, string>, signal: AbortSignal,
  proxySettings?: ProxySettingsService) {
  const env = { ...process.env, ...overrides };
  const home = overrides.HOME || overrides.USERPROFILE || homedir();
  switch (id) {
    case "antigravity": {
      if (!file) throw new QuotaFailure("unavailable");
      const procEnv: NodeJS.ProcessEnv = proxySettings?.settings.applyToServerRequests
        ? { ...buildConfiguredProxyEnv(proxySettings.settings, process.env, overrides), ...overrides }
        : { ...env };
      if (proxySettings?.settings.applyToServerRequests) {
        const proxyMerged = buildConfiguredProxyEnv(proxySettings.settings, process.env, overrides);
        for (const key of ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"]) {
          if (proxyMerged[key] === undefined) delete procEnv[key];
          else procEnv[key] = proxyMerged[key];
        }
      }
      for (const key of Object.keys(procEnv)) if (/^FLOW_/i.test(key)) delete procEnv[key];
      const result = JSON.parse(await quotaCommand(file, ["usage", "--json"], procEnv, signal));
      return parseQuota(id, result);
    }
    case "codex": {
      const auth = await credentials(join(env.CODEX_HOME || join(home, ".codex"), "auth.json"));
      const tokens = record(auth.tokens);
      const token = text(tokens.access_token);
      const account = text(tokens.account_id);
      if (file) {
        try {
          const rpcData = await codexRpcRateLimits(file, env, signal, proxySettings, overrides);
          const parsed = parseQuota(id, rpcData);
          if (parsed.status === "ok") return parsed;
        } catch (error) {
          if (signal.aborted) throw error;
          // Fall back to ChatGPT backend usage API when app-server RPC fails or is unsupported.
        }
      }
      const data = await request(env, "https://chatgpt.com/backend-api/wham/usage", token, signal, {
        ...(account ? { "ChatGPT-Account-Id": account } : {}),
        "User-Agent": "Flow-ADE",
        "OpenAI-Beta": "codex-1",
        originator: "flow",
      }, undefined, proxySettings, overrides);
      return parseQuota(id, data);
    }
    case "claude": {
      const path = join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), ".credentials.json");
      let oauth = record((await credentials(path)).claudeAiOauth);
      if (!env.CLAUDE_CODE_OAUTH_TOKEN && !oauth.accessToken && process.platform === "darwin" && !env.CLAUDE_CONFIG_DIR) {
        const saved = await command("/usr/bin/security", ["find-generic-password", "-s", "Claude Code-credentials", "-w"],
          process.env, signal).catch(() => "");
        if (saved) oauth = record(JSON.parse(saved).claudeAiOauth);
      }
      const token = env.CLAUDE_CODE_OAUTH_TOKEN || accessToken(oauth.accessToken, oauth.expiresAt);
      const data = await request(env, "https://api.anthropic.com/api/oauth/usage", token, signal, {
        "anthropic-beta": "oauth-2025-04-20",
      }, undefined, proxySettings, overrides);
      return parseQuota(id, data, text(oauth.subscriptionType));
    }
    case "gemini": {
      const root = env.GEMINI_CLI_HOME || home;
      const auth = await credentials(join(root, ".gemini", "oauth_creds.json"));
      const token = env.GOOGLE_OAUTH_ACCESS_TOKEN || accessToken(auth.access_token, auth.expiry_date);
      const configured = env.GOOGLE_CLOUD_PROJECT || env.GOOGLE_CLOUD_PROJECT_ID;
      const account = await request(env, assist + "loadCodeAssist", token, signal, {}, {
        cloudaicompanionProject: configured,
        metadata: { ideType: "IDE_UNSPECIFIED", platform: "PLATFORM_UNSPECIFIED", pluginType: "GEMINI", duetProject: configured },
      }, proxySettings, overrides);
      const project = configured || text(account.cloudaicompanionProject) || text(record(account.cloudaicompanionProject).id);
      if (!project) throw new QuotaFailure("unavailable");
      const tier = record(account.paidTier ?? account.currentTier);
      const data = await request(env, assist + "retrieveUserQuota", token, signal, {}, { project }, proxySettings, overrides);
      return parseQuota(id, data, text(tier.name) ?? text(tier.id));
    }
    case "copilot": {
      return parseQuota(id, await copilotUsage(env, home, signal, proxySettings, overrides));
    }
    case "kimi": {
      const dir = env.KIMI_CODE_HOME || env.KIMI_SHARE_DIR || env.KIMI_HOME;
      let token = env.KIMI_CODE_API_KEY || env.KIMI_API_KEY;
      for (const root of dir ? [dir] : [join(home, ".kimi-code"), join(home, ".kimi")]) {
        if (token) break;
        const auth = await credentials(join(root, "credentials", "kimi-code.json"));
        token = accessToken(auth.access_token, auth.expires_at);
      }
      return parseQuota(id, await request(env, "https://api.kimi.com/coding/v1/usages", token, signal, {}, undefined, proxySettings, overrides));
    }
    case "dsh": {
      let token = env.DEEPSEEK_API_KEY;
      if (!token) {
        // Read only the named scalar under refs. Stored account grants are not API keys.
        const file = await localFile(join(env.DSH_HOME || join(home, ".dsh"), ".credentials.yaml"));
        const refs = file.match(/^refs:\s*?\r?\n((?:[ \t]+.*(?:\r?\n|$))*)/m)?.[1];
        token = refs?.match(/^[ \t]+DEEPSEEK_API_KEY:\s*["']?(sk-[\w.-]+)["']?\s*$/m)?.[1];
      }
      return parseQuota(id, await request(env, "https://api.deepseek.com/user/balance", token, signal, {}, undefined, proxySettings, overrides));
    }
  }
}

interface Entry {
  file?: string;
  overrides: Record<string, string>;
  proxyRevision: number;
  value?: AgentQuota;
  expires: number;
  backoff: number;
  pending?: Promise<void>;
  controller: AbortController;
}

export class QuotaService {
  private entries = new Map<QuotaProvider, Entry>();
  private closed = false;
  private notification?: NodeJS.Timeout;

  constructor(
    private settings: Pick<AgentSettingsService, "agents" | "getEnv" | "settings"> & { proxySettings?: ProxySettingsService },
    private publish: () => void,
    private read = collect,
    private proxySettings?: ProxySettingsService,
  ) {}

  private activeProxy(): ProxySettingsService | undefined {
    return this.proxySettings ?? this.settings.proxySettings;
  }

  // A late response for a previous account or an uninstalled program must never reach the UI.
  sync() {
    if (this.closed) return;
    const proxyRevision = this.activeProxy()?.revision ?? 0;
    for (const id of quotaProviders) {
      const agent = this.settings.agents.find(a => a.providerId === id && a.installed && a.enabled !== false);
      const old = this.entries.get(id);
      const overrides = this.settings.getEnv(id);
      if (old && agent && old.file === agent.binaryPath && old.proxyRevision === proxyRevision
          && isDeepStrictEqual(old.overrides, overrides)) continue;
      old?.controller.abort();
      this.entries.delete(id);
      if (agent) this.entries.set(id, {
        file: agent.binaryPath, overrides, proxyRevision, expires: 0, backoff: 0, controller: new AbortController(),
      });
    }
  }

  list() {
    return [...this.entries.values()].flatMap(e => e.value ? [e.value] : []);
  }

  private flush() {
    if (!this.notification) return;
    clearTimeout(this.notification);
    this.notification = undefined;
    if (!this.closed) this.publish();
  }

  private async update(id: QuotaProvider, entry: Entry, allowCommand: boolean) {
    const signal = AbortSignal.any([entry.controller.signal, AbortSignal.timeout(20_000)]);
    let value: AgentQuota;
    try {
      value = await this.read(id, allowCommand ? entry.file : undefined, entry.overrides, signal, this.activeProxy());
    } catch (error) {
      const failure = error instanceof QuotaFailure ? error : new QuotaFailure("error");
      value = { providerId: id, status: failure.status, buckets: [], usedPercent: null, planType: null,
        fetchedAt: new Date().toISOString() };
      if (failure.status === "rate_limited") {
        entry.backoff = Math.min(3600_000, entry.backoff * 2 || ttl);
        value.retryAt = new Date(Math.max(Date.now() + entry.backoff, failure.retryAt)).toISOString();
      }
    }
    if (entry.controller.signal.aborted) return;
    if (!value.retryAt) entry.backoff = 0;
    entry.value = value;
    entry.expires = value.retryAt ? Date.parse(value.retryAt) : Date.now() + ttl;
    // Batch fast replies into one snapshot without making them wait for a slow CLI.
    this.notification ??= setTimeout(() => this.flush(), 300);
  }

  async refresh(manual = false) {
    this.sync();
    const jobs: Promise<void>[] = [];
    for (const [id, entry] of this.entries) {
      if (entry.pending) {
        jobs.push(entry.pending);
        continue;
      }
      if (Date.now() < entry.expires && (!manual || entry.value?.retryAt)) continue;
      // Discovery alone must never execute a user-supplied command.
      const hasCustomCommand = Boolean(this.settings.settings.profiles[id]?.command);
      if (!manual && id === "antigravity" && hasCustomCommand) continue;
      const allowCommand = manual || !hasCustomCommand;
      entry.pending = this.update(id, entry, allowCommand).finally(() => { entry.pending = undefined; });
      jobs.push(entry.pending);
    }
    await Promise.all(jobs);
    this.flush();
    return { quotas: this.list() };
  }

  async close() {
    this.closed = true;
    this.flush();
    const entries = [...this.entries.values()];
    this.entries.clear();
    for (const entry of entries) entry.controller.abort();
    await Promise.allSettled(entries.map(entry => entry.pending));
  }
}
