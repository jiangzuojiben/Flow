import { connect as netConnect, isIP, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { Agent, ProxyAgent, fetch as undiciFetch, type buildConnector, type Dispatcher } from "undici";
import {
  buildConfiguredProxyEnv,
  DEFAULT_NETWORK_PROXY,
  mergeLoopbackNoProxy,
  normalizeProxyUrl,
  sanitizeProxyUrl,
  summarizeNetworkProxy,
  type NetworkProxySettings,
  type NetworkProxySummary,
  type ProxyMode,
  type ProxyTestResult,
} from "@flow/shared";
import type { FlowSqliteStore } from "../db/sqliteStore.js";

export const NETWORK_PROXY_SETTING_KEY = "network_proxy";
export const DEFAULT_PROXY_TEST_URL = "https://registry.npmjs.org/-/ping";
const DEFAULT_TEST_TIMEOUT_MS = 8_000;
const PROXY_FIELDS = ["httpProxy", "httpsProxy", "allProxy"] as const;
const VALID_MODES = new Set<ProxyMode>(["system", "manual", "direct"]);

type ProxyUrlField = (typeof PROXY_FIELDS)[number];
type StoredProxySettings = NetworkProxySettings & { revision?: number };
type ProxyStore = Pick<FlowSqliteStore, "getAppSettingRecord" | "setAppSetting">;

function parseIpv4(host: string): number | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
}

function matchIpv4Cidr(host: string, rule: string): boolean {
  const slash = rule.indexOf("/");
  if (slash <= 0) return false;
  const hostIp = parseIpv4(host);
  const netIp = parseIpv4(rule.slice(0, slash));
  const prefixText = rule.slice(slash + 1);
  if (hostIp === null || netIp === null || !/^\d{1,2}$/.test(prefixText)) return false;
  const prefix = Number(prefixText);
  if (prefix < 0 || prefix > 32) return false;
  if (prefix === 0) return true;
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return (hostIp & mask) === (netIp & mask);
}

export function isLoopbackHostname(rawHostname: string): boolean {
  const host = rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return false;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "::1" || host === "0:0:0:0:0:0:0:1" || host === "::" || host === "0.0.0.0") return true;
  const ipv4 = parseIpv4(host);
  if (ipv4 !== null && ((ipv4 >>> 24) === 127)) return true;
  return false;
}

function splitRuleHostPort(rawRule: string): { host: string; port?: string } {
  const rule = rawRule.trim();
  if (!rule) return { host: "" };
  if (rule.startsWith("[")) {
    const end = rule.indexOf("]");
    if (end > 0) {
      const host = rule.slice(1, end).toLowerCase();
      const rest = rule.slice(end + 1);
      const port = rest.startsWith(":") && /^\d+$/.test(rest.slice(1)) ? rest.slice(1) : undefined;
      return { host, port };
    }
  }
  const firstColon = rule.indexOf(":");
  const lastColon = rule.lastIndexOf(":");
  if (firstColon > 0 && firstColon === lastColon) {
    const maybePort = rule.slice(firstColon + 1);
    if (/^\d+$/.test(maybePort)) {
      return { host: rule.slice(0, firstColon).toLowerCase(), port: maybePort };
    }
  }
  return { host: rule.toLowerCase() };
}

/** Determine whether a target URL must bypass proxy routing (always skips loopback). */
export function shouldBypassProxy(targetUrl: string | URL, noProxy?: string): boolean {
  let url: URL;
  try {
    url = typeof targetUrl === "string" ? new URL(targetUrl) : targetUrl;
  } catch {
    return true;
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (isLoopbackHostname(host)) return true;
  if (!noProxy?.trim()) return false;
  const port = url.port || (url.protocol === "https:" ? "443" : url.protocol === "http:" ? "80" : "");

  for (const token of noProxy.split(/[\s,;]+/)) {
    const trimmed = token.trim();
    if (!trimmed) continue;
    if (trimmed === "*") return true;
    const { host: ruleHost, port: rulePort } = splitRuleHostPort(trimmed);
    if (!ruleHost) continue;
    if (rulePort && rulePort !== port) continue;
    if (ruleHost.includes("/") && matchIpv4Cidr(host, ruleHost)) return true;
    if (ruleHost.startsWith("*.")) {
      const suffix = ruleHost.slice(1);
      if (host === ruleHost.slice(2) || host.endsWith(suffix)) return true;
      continue;
    }
    if (ruleHost.startsWith(".")) {
      if (host === ruleHost.slice(1) || host.endsWith(ruleHost)) return true;
      continue;
    }
    if (host === ruleHost || host.endsWith("." + ruleHost)) return true;
  }
  return false;
}

function redactCredentialsInText(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+):([^/\s@]+)@/gi, "$1:***@");
}

function formatError(error: unknown): string {
  if (!(error instanceof Error)) return redactCredentialsInText(String(error));
  const cause = (error as Error & { cause?: unknown }).cause;
  const parts: string[] = [];
  if (error.name === "TimeoutError" || error.name === "AbortError") {
    return "连接超时（8 秒未响应）";
  }
  if (error.message) parts.push(error.message);
  if (cause && typeof cause === "object") {
    const code = "code" in cause && typeof (cause as { code?: unknown }).code === "string"
      ? (cause as { code: string }).code : undefined;
    const message = cause instanceof Error
      ? cause.message
      : "message" in cause && typeof (cause as { message?: unknown }).message === "string"
        ? (cause as { message: string }).message : undefined;
    if (code && !parts.some(p => p.includes(code))) parts.push(code);
    if (message && !parts.some(p => p.includes(message))) parts.push(message);
  }
  return redactCredentialsInText(parts.join(" · ") || "代理连接失败");
}

function readExactly(socket: Socket, length: number, signal?: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let remaining = length;

    const cleanup = () => {
      socket.off("readable", onReadable);
      socket.off("error", onError);
      socket.off("close", onClose);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      socket.destroy();
      reject(new Error("SOCKS5 代理握手超时"));
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      reject(new Error("SOCKS5 代理提前断开连接"));
    };
    const onReadable = () => {
      while (remaining > 0) {
        const chunk = socket.read(remaining) as Buffer | null;
        if (chunk === null) {
          const avail = socket.read() as Buffer | null;
          if (!avail) return;
          if (avail.length > remaining) {
            chunks.push(avail.subarray(0, remaining));
            socket.unshift(avail.subarray(remaining));
            remaining = 0;
          } else {
            chunks.push(avail);
            remaining -= avail.length;
          }
        } else {
          chunks.push(chunk);
          remaining -= chunk.length;
        }
      }
      if (remaining === 0) {
        cleanup();
        resolve(Buffer.concat(chunks, length));
      }
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.on("readable", onReadable);
    socket.once("error", onError);
    socket.once("close", onClose);
    onReadable();
  });
}

function encodeIpv6(ip: string): Buffer | null {
  const clean = ip.replace(/^\[|\]$/g, "");
  const halves = clean.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  if (halves.length === 1 && left.length !== 8) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 0) return null;
  const groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (groups.length !== 8) return null;
  const out = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) {
    const val = Number.parseInt(groups[i], 16);
    if (!Number.isFinite(val) || val < 0 || val > 0xffff) return null;
    out.writeUInt16BE(val, i * 2);
  }
  return out;
}

function buildSocks5ConnectRequest(host: string, port: number): Buffer {
  const cleanHost = host.replace(/^\[|\]$/g, "");
  const ipKind = isIP(cleanHost);
  let addrPart: Buffer;
  if (ipKind === 4) {
    const octets = cleanHost.split(".").map(Number);
    addrPart = Buffer.from([0x01, ...octets]);
  } else if (ipKind === 6) {
    const bytes = encodeIpv6(cleanHost);
    if (!bytes) throw new Error("目标 IPv6 地址无效");
    addrPart = Buffer.concat([Buffer.from([0x04]), bytes]);
  } else {
    const hostBytes = Buffer.from(cleanHost, "utf8");
    if (hostBytes.length > 255) throw new Error("目标主机名过长");
    addrPart = Buffer.concat([Buffer.from([0x03, hostBytes.length]), hostBytes]);
  }
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(port, 0);
  return Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrPart, portBuf]);
}

function createSocks5Connector(proxyUrl: URL): buildConnector.connector {
  const proxyHost = proxyUrl.hostname.replace(/^\[|\]$/g, "");
  const proxyPort = proxyUrl.port ? Number(proxyUrl.port) : 1080;
  const username = proxyUrl.username ? decodeURIComponent(proxyUrl.username) : "";
  const password = proxyUrl.password ? decodeURIComponent(proxyUrl.password) : "";
  const hasAuth = Boolean(username || password);

  return (opts, callback) => {
    const targetPort = opts.port ? Number(opts.port) : (opts.protocol === "https:" ? 443 : 80);
    const timeoutSignal = AbortSignal.timeout(DEFAULT_TEST_TIMEOUT_MS);
    const socket = netConnect({ host: proxyHost, port: proxyPort });

    let settled = false;
    const finish = (err: Error | null, result: Socket | null) => {
      if (settled) return;
      settled = true;
      if (err) {
        socket.destroy();
        callback(err, null);
        return;
      }
      callback(null, result!);
    };

    socket.once("error", err => finish(err, null));
    socket.once("connect", () => {
      void (async () => {
        try {
          const greeting = hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
          socket.write(greeting);
          const methodReply = await readExactly(socket, 2, timeoutSignal);
          if (methodReply[0] !== 0x05) throw new Error("代理服务器返回了非 SOCKS5 协议响应");

          if (methodReply[1] === 0x02) {
            if (!hasAuth) throw new Error("SOCKS5 代理需要用户名和密码认证");
            const userBuf = Buffer.from(username, "utf8");
            const passBuf = Buffer.from(password, "utf8");
            if (userBuf.length > 255 || passBuf.length > 255) throw new Error("SOCKS5 代理凭据过长");
            socket.write(Buffer.concat([
              Buffer.from([0x01, userBuf.length]), userBuf,
              Buffer.from([passBuf.length]), passBuf,
            ]));
            const authReply = await readExactly(socket, 2, timeoutSignal);
            if (authReply[1] !== 0x00) throw new Error("SOCKS5 代理认证失败");
          } else if (methodReply[1] !== 0x00) {
            throw new Error("SOCKS5 代理不支持当前认证方式");
          }

          socket.write(buildSocks5ConnectRequest(opts.hostname, targetPort));
          const header = await readExactly(socket, 4, timeoutSignal);
          if (header[0] !== 0x05) throw new Error("SOCKS5 代理响应无效");
          if (header[1] !== 0x00) throw new Error(`SOCKS5 代理连接目标失败 (code ${header[1]})`);

          const atyp = header[3];
          if (atyp === 0x01) await readExactly(socket, 4 + 2, timeoutSignal);
          else if (atyp === 0x04) await readExactly(socket, 16 + 2, timeoutSignal);
          else if (atyp === 0x03) {
            const lenBuf = await readExactly(socket, 1, timeoutSignal);
            await readExactly(socket, lenBuf[0] + 2, timeoutSignal);
          } else {
            throw new Error("SOCKS5 代理返回了未知地址类型");
          }

          if (opts.protocol === "https:") {
            const tlsSocket = tlsConnect({
              socket,
              servername: opts.servername || opts.hostname.replace(/^\[|\]$/g, ""),
            });
            tlsSocket.once("error", err => finish(err, null));
            tlsSocket.once("secureConnect", () => finish(null, tlsSocket));
          } else {
            finish(null, socket);
          }
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)), null);
        }
      })();
    });
  };
}

function createDispatcherForProxyUrl(proxyUrl: string): Dispatcher | undefined {
  let parsed: URL;
  try {
    parsed = new URL(normalizeProxyUrl(proxyUrl));
  } catch {
    return undefined;
  }
  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    return new ProxyAgent({ uri: parsed.href });
  }
  if (parsed.protocol === "socks5:" || parsed.protocol === "socks5h:") {
    return new Agent({ connect: createSocks5Connector(parsed) });
  }
  return undefined;
}

function sameEndpointIdentity(a: URL, b: URL): boolean {
  return a.protocol === b.protocol
    && a.hostname.toLowerCase() === b.hostname.toLowerCase()
    && a.port === b.port
    && a.username === b.username;
}

function restoreRedactedPassword(
  incomingUrl: string,
  field: ProxyUrlField,
  current: NetworkProxySettings,
): string {
  if (!incomingUrl) return "";
  let incoming: URL;
  try {
    incoming = new URL(incomingUrl);
  } catch {
    return incomingUrl;
  }
  if (incoming.password !== "***") return incomingUrl;

  const candidates = [current[field], ...PROXY_FIELDS.filter(f => f !== field).map(f => current[f])];
  for (const prevRaw of candidates) {
    if (!prevRaw) continue;
    try {
      const prev = new URL(prevRaw);
      if (prev.password && sameEndpointIdentity(incoming, prev)) {
        incoming.password = prev.password;
        const href = incoming.href;
        return incoming.pathname === "/" && !incoming.search && !incoming.hash && href.endsWith("/")
          ? href.slice(0, -1) : href;
      }
    } catch { /* ignore malformed stored entries */ }
  }
  return incomingUrl;
}

function sanitizeStored(raw: Partial<StoredProxySettings> | undefined): { settings: NetworkProxySettings; revision: number } {
  const mode: ProxyMode = raw?.mode && VALID_MODES.has(raw.mode) ? raw.mode : DEFAULT_NETWORK_PROXY.mode;
  const safeUrl = (val: unknown) => {
    if (typeof val !== "string" || !val.trim()) return "";
    try { return normalizeProxyUrl(val); } catch { return ""; }
  };
  const revision = typeof raw?.revision === "number" && Number.isSafeInteger(raw.revision) && raw.revision >= 0
    ? raw.revision : 0;
  return {
    revision,
    settings: {
      mode,
      httpProxy: safeUrl(raw?.httpProxy),
      httpsProxy: safeUrl(raw?.httpsProxy),
      allProxy: safeUrl(raw?.allProxy),
      noProxy: mergeLoopbackNoProxy(typeof raw?.noProxy === "string" ? raw.noProxy : DEFAULT_NETWORK_PROXY.noProxy),
      applyToAgents: typeof raw?.applyToAgents === "boolean" ? raw.applyToAgents : DEFAULT_NETWORK_PROXY.applyToAgents,
      applyToTerminals: typeof raw?.applyToTerminals === "boolean" ? raw.applyToTerminals : DEFAULT_NETWORK_PROXY.applyToTerminals,
      applyToServerRequests: typeof raw?.applyToServerRequests === "boolean"
        ? raw.applyToServerRequests : DEFAULT_NETWORK_PROXY.applyToServerRequests,
      applyToBrowser: typeof raw?.applyToBrowser === "boolean" ? raw.applyToBrowser : DEFAULT_NETWORK_PROXY.applyToBrowser,
    },
  };
}

function selectProxyUrlFromEnv(
  targetUrl: URL,
  env: Record<string, string | undefined>,
): string | undefined {
  const pick = (...keys: string[]) => {
    for (const key of keys) {
      const value = env[key]?.trim();
      if (value) return value;
    }
    return undefined;
  };
  if (targetUrl.protocol === "https:") {
    return pick("HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy");
  }
  if (targetUrl.protocol === "http:") {
    return pick("HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy");
  }
  return pick("ALL_PROXY", "all_proxy");
}

export class ProxySettingsService {
  private current: NetworkProxySettings = { ...DEFAULT_NETWORK_PROXY };
  private currentRevision = 0;
  private updatedAt?: string;

  constructor(private readonly store: ProxyStore, private readonly notify?: () => void) {
    this.load();
  }

  private load(): void {
    const record = this.store.getAppSettingRecord<StoredProxySettings>(NETWORK_PROXY_SETTING_KEY);
    if (!record) {
      this.current = { ...DEFAULT_NETWORK_PROXY };
      this.currentRevision = 0;
      this.updatedAt = undefined;
      return;
    }
    const parsed = sanitizeStored(record.value);
    this.current = parsed.settings;
    this.currentRevision = parsed.revision;
    this.updatedAt = record.updatedAt || undefined;
  }

  get revision(): number {
    return this.currentRevision;
  }

  get settings(): NetworkProxySettings {
    return { ...this.current };
  }

  getSummary(): NetworkProxySummary {
    return summarizeNetworkProxy(this.current, this.updatedAt);
  }

  private resolvePatchedSettings(patch: Partial<NetworkProxySettings>): NetworkProxySettings {
    if (!patch || typeof patch !== "object") {
      throw new Error("无效的网络代理配置");
    }
    const next: NetworkProxySettings = { ...this.current };

    if (patch.mode !== undefined) {
      if (typeof patch.mode !== "string" || !VALID_MODES.has(patch.mode as ProxyMode)) {
        throw new Error("代理模式仅支持 system、manual 或 direct");
      }
      next.mode = patch.mode;
    }

    for (const field of PROXY_FIELDS) {
      if (patch[field] !== undefined) {
        if (typeof patch[field] !== "string") {
          throw new Error("代理地址必须是字符串");
        }
        const normalized = normalizeProxyUrl(patch[field]);
        next[field] = restoreRedactedPassword(normalized, field, this.current);
      }
    }

    if (patch.noProxy !== undefined) {
      if (typeof patch.noProxy !== "string" || patch.noProxy.length > 4096 || /[\x00-\x1f\x7f]/.test(patch.noProxy)) {
        throw new Error("NO_PROXY 绕过列表包含无效字符或长度超限");
      }
      next.noProxy = mergeLoopbackNoProxy(patch.noProxy);
    } else {
      next.noProxy = mergeLoopbackNoProxy(next.noProxy);
    }

    for (const flag of ["applyToAgents", "applyToTerminals", "applyToServerRequests", "applyToBrowser"] as const) {
      if (patch[flag] !== undefined) {
        if (typeof patch[flag] !== "boolean") {
          throw new Error("代理生效范围开关必须是布尔值");
        }
        next[flag] = patch[flag];
      }
    }

    return next;
  }

  update(patch: Partial<NetworkProxySettings>, revision?: number): NetworkProxySummary {
    if (revision !== undefined && revision !== this.currentRevision) {
      throw new Error("代理设置已在其他窗口更新，请刷新后重试");
    }
    const next = this.resolvePatchedSettings(patch);
    const nextRevision = this.currentRevision + 1;
    const updatedAt = this.store.setAppSetting(NETWORK_PROXY_SETTING_KEY, {
      ...next,
      revision: nextRevision,
    } satisfies StoredProxySettings);

    this.current = next;
    this.currentRevision = nextRevision;
    this.updatedAt = updatedAt;
    this.notify?.();
    return this.getSummary();
  }

  buildEnvForAgent(
    baseEnv: Record<string, string | undefined> = process.env,
    agentOverrides?: Record<string, string | undefined>,
  ): Record<string, string | undefined> {
    const effective = this.current.applyToAgents
      ? this.current
      : { ...this.current, mode: "system" as const };
    return buildConfiguredProxyEnv(effective, baseEnv, agentOverrides);
  }

  buildEnvForTerminal(
    baseEnv: Record<string, string | undefined> = process.env,
  ): Record<string, string | undefined> {
    if (!this.current.applyToTerminals) {
      return { ...baseEnv };
    }
    return buildConfiguredProxyEnv(this.current, baseEnv);
  }

  private resolveProxyForTarget(
    settings: NetworkProxySettings,
    targetUrl: string | URL,
    agentOverrides?: Record<string, string | undefined>,
    respectApplyFlag = true,
  ): { proxyUrl?: string; dispatcher?: Dispatcher } {
    let parsedTarget: URL;
    try {
      parsedTarget = typeof targetUrl === "string" ? new URL(targetUrl) : targetUrl;
    } catch {
      return {};
    }
    if (parsedTarget.protocol !== "http:" && parsedTarget.protocol !== "https:") {
      return {};
    }

    const effective = respectApplyFlag && !settings.applyToServerRequests
      ? { ...settings, mode: "system" as const }
      : settings;
    const env = buildConfiguredProxyEnv(effective, process.env, agentOverrides);
    const noProxy = effective.mode === "manual"
      ? mergeLoopbackNoProxy(env.NO_PROXY ?? env.no_proxy)
      : (env.NO_PROXY ?? env.no_proxy ?? "");

    if (shouldBypassProxy(parsedTarget, noProxy)) {
      return {};
    }

    const proxyUrl = selectProxyUrlFromEnv(parsedTarget, env);
    if (!proxyUrl) return {};
    const dispatcher = createDispatcherForProxyUrl(proxyUrl);
    return dispatcher ? { proxyUrl, dispatcher } : {};
  }

  createUndiciDispatcher(
    targetUrl: string | URL,
    agentOverrides?: Record<string, string | undefined>,
  ): Dispatcher | undefined {
    return this.resolveProxyForTarget(this.current, targetUrl, agentOverrides, true).dispatcher;
  }

  async testConnection(
    draft?: Partial<NetworkProxySettings>,
    targetUrl?: string,
    options?: { timeoutMs?: number },
  ): Promise<ProxyTestResult> {
    const rawTarget = (targetUrl?.trim() || DEFAULT_PROXY_TEST_URL);
    let parsedTarget: URL;
    try {
      parsedTarget = new URL(rawTarget);
    } catch {
      return {
        ok: false,
        targetUrl: rawTarget,
        latencyMs: 0,
        mode: draft?.mode && VALID_MODES.has(draft.mode) ? draft.mode : this.current.mode,
        error: "测试目标地址格式无效，请使用 http:// 或 https:// 开头",
      };
    }
    if (parsedTarget.protocol !== "http:" && parsedTarget.protocol !== "https:") {
      return {
        ok: false,
        targetUrl: rawTarget,
        latencyMs: 0,
        mode: draft?.mode && VALID_MODES.has(draft.mode) ? draft.mode : this.current.mode,
        error: "测试目标地址仅支持 http:// 或 https:// 协议",
      };
    }

    let candidate: NetworkProxySettings;
    try {
      candidate = draft ? this.resolvePatchedSettings(draft) : { ...this.current };
    } catch (error) {
      return {
        ok: false,
        targetUrl: parsedTarget.href,
        latencyMs: 0,
        mode: draft?.mode && VALID_MODES.has(draft.mode) ? draft.mode : this.current.mode,
        error: formatError(error),
      };
    }

    const { proxyUrl, dispatcher } = this.resolveProxyForTarget(candidate, parsedTarget, undefined, false);
    const proxyUsed = proxyUrl ? sanitizeProxyUrl(proxyUrl) : undefined;
    const timeoutMs = options?.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS;
    const startedAt = Date.now();

    try {
      const response = await undiciFetch(parsedTarget.href, {
        method: "GET",
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "manual",
        credentials: "omit",
        dispatcher,
        headers: {
          "User-Agent": "Flow-ADE-ProxyTest",
        },
      });
      await response.body?.cancel().catch(() => {});
      const latencyMs = Math.max(0, Date.now() - startedAt);
      const statusCode = response.status;
      if (statusCode === 407) {
        return {
          ok: false,
          targetUrl: parsedTarget.href,
          statusCode,
          latencyMs,
          mode: candidate.mode,
          ...(proxyUsed ? { proxyUsed } : {}),
          error: "代理需要身份认证或凭据无效 (HTTP 407)",
        };
      }
      const ok = statusCode >= 200 && statusCode < 400;
      return {
        ok,
        targetUrl: parsedTarget.href,
        statusCode,
        latencyMs,
        mode: candidate.mode,
        ...(proxyUsed ? { proxyUsed } : {}),
        ...(ok ? {} : { error: `目标服务返回 HTTP ${statusCode}` }),
      };
    } catch (error) {
      const latencyMs = Math.max(0, Date.now() - startedAt);
      return {
        ok: false,
        targetUrl: parsedTarget.href,
        latencyMs,
        mode: candidate.mode,
        ...(proxyUsed ? { proxyUsed } : {}),
        error: formatError(error),
      };
    } finally {
      await dispatcher?.destroy().catch(() => {});
    }
  }
}
