import { execFile } from "node:child_process";

export interface SystemProxyConfig {
  httpProxy?: string;
  httpsProxy?: string;
  noProxy: string;
}

export interface ResolvedProxy {
  proxyUrl?: string;
  noProxy: string;
  fromSystem: boolean;
}

const CACHE_TTL_MS = 60_000;
const PROBE_TIMEOUT_MS = 2_000;

let cachedSystemProxy: { value: SystemProxyConfig | null; expiresAt: number } | undefined;

export function invalidateSystemProxyCache() {
  cachedSystemProxy = undefined;
}

export function normalizeProxyUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (/^(?:https?|socks\d*h?):\/\//i.test(trimmed)) return trimmed;
  if (/^[^\s/]+:\d+$/.test(trimmed) || /^\[[^\]]+\]:\d+$/.test(trimmed)) {
    return "http://" + trimmed;
  }
  return undefined;
}

export function parseWindowsProxyServer(raw: string | undefined): Pick<SystemProxyConfig, "httpProxy" | "httpsProxy"> {
  const trimmed = raw?.trim();
  if (!trimmed) return {};
  if (!trimmed.includes("=")) {
    const single = normalizeProxyUrl(trimmed);
    return single ? { httpProxy: single, httpsProxy: single } : {};
  }
  const map = new Map<string, string>();
  for (const entry of trimmed.split(";")) {
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    const key = entry.slice(0, eq).trim().toLowerCase();
    const val = normalizeProxyUrl(entry.slice(eq + 1));
    if (val) map.set(key, val);
  }
  const httpProxy = map.get("http") ?? map.get("https");
  const httpsProxy = map.get("https") ?? map.get("http");
  return { ...(httpProxy && { httpProxy }), ...(httpsProxy && { httpsProxy }) };
}

export function parseWindowsProxyOverride(raw: string | undefined): string {
  if (!raw?.trim()) return "";
  const items: string[] = [];
  for (const part of raw.split(/[;,]/)) {
    const item = part.trim();
    if (!item) continue;
    if (item.toLowerCase() === "<local>") {
      items.push("localhost", "127.0.0.1", "::1");
    } else {
      items.push(item);
    }
  }
  return [...new Set(items)].join(",");
}

export function parseWindowsRegistryOutput(output: string): SystemProxyConfig | null {
  const enableMatch = output.match(/^\s*ProxyEnable\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)/im);
  if (!enableMatch || Number(enableMatch[1]) !== 1) return null;
  const serverMatch = output.match(/^\s*ProxyServer\s+REG_\w+\s+(.+)$/im);
  const overrideMatch = output.match(/^\s*ProxyOverride\s+REG_\w+\s+(.+)$/im);
  const { httpProxy, httpsProxy } = parseWindowsProxyServer(serverMatch?.[1]);
  if (!httpProxy && !httpsProxy) return null;
  return {
    httpProxy,
    httpsProxy,
    noProxy: parseWindowsProxyOverride(overrideMatch?.[1]),
  };
}

export function parseMacScutilOutput(output: string): SystemProxyConfig | null {
  const readVal = (key: string) => output.match(new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, "m"))?.[1]?.trim();
  let httpsProxy: string | undefined;
  let httpProxy: string | undefined;
  if (readVal("HTTPSEnable") === "1") {
    const host = readVal("HTTPSProxy");
    const port = readVal("HTTPSPort");
    if (host && port) httpsProxy = normalizeProxyUrl(`${host}:${port}`);
  }
  if (readVal("HTTPEnable") === "1") {
    const host = readVal("HTTPProxy");
    const port = readVal("HTTPPort");
    if (host && port) httpProxy = normalizeProxyUrl(`${host}:${port}`);
  }
  httpsProxy ??= httpProxy;
  httpProxy ??= httpsProxy;
  if (!httpProxy && !httpsProxy) return null;
  return { httpProxy, httpsProxy, noProxy: "" };
}

function runCommand(file: string, args: string[], signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
    const child = execFile(file, args, {
      timeout: PROBE_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 64 * 1024,
    }, (error, stdout) => {
      signal?.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve(stdout ?? "");
    });
    const onAbort = () => {
      child.kill();
      reject(signal?.reason ?? new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function readOsSystemProxy(signal?: AbortSignal): Promise<SystemProxyConfig | null> {
  try {
    if (process.platform === "win32") {
      const out = await runCommand("reg", [
        "query",
        "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
      ], signal);
      return parseWindowsRegistryOutput(out);
    }
    if (process.platform === "darwin") {
      const out = await runCommand("scutil", ["--proxy"], signal);
      return parseMacScutilOutput(out);
    }
  } catch {
    // Best-effort OS proxy lookup; fall back to direct connections if unavailable.
  }
  return null;
}

export async function getSystemProxyConfig(
  signal?: AbortSignal,
  reader: (sig?: AbortSignal) => Promise<SystemProxyConfig | null> = readOsSystemProxy,
  now = Date.now(),
): Promise<SystemProxyConfig | null> {
  if (reader === readOsSystemProxy && cachedSystemProxy && now < cachedSystemProxy.expiresAt) {
    return cachedSystemProxy.value;
  }
  const value = await reader(signal);
  if (reader === readOsSystemProxy && !signal?.aborted) {
    cachedSystemProxy = { value, expiresAt: now + CACHE_TTL_MS };
  }
  return value;
}

export async function resolveProxyForUrl(
  env: NodeJS.ProcessEnv,
  targetUrl: string,
  signal?: AbortSignal,
  reader?: (sig?: AbortSignal) => Promise<SystemProxyConfig | null>,
): Promise<ResolvedProxy> {
  const isHttps = targetUrl.toLowerCase().startsWith("https:");
  const keys = isHttps
    ? ["https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY", "all_proxy", "ALL_PROXY"]
    : ["http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"];
  const envNoProxy = env.no_proxy ?? env.NO_PROXY ?? "";
  let explicitlyCleared = false;
  for (const key of keys) {
    if (!Object.hasOwn(env, key)) continue;
    const raw = env[key];
    if (raw === "") {
      explicitlyCleared = true;
      continue;
    }
    const normalized = normalizeProxyUrl(raw);
    if (normalized) {
      return { proxyUrl: normalized, noProxy: envNoProxy, fromSystem: false };
    }
  }
  if (explicitlyCleared) {
    return { noProxy: envNoProxy, fromSystem: false };
  }
  const system = await getSystemProxyConfig(signal, reader);
  if (!system) {
    return { noProxy: envNoProxy, fromSystem: false };
  }
  const proxyUrl = isHttps ? (system.httpsProxy ?? system.httpProxy) : (system.httpProxy ?? system.httpsProxy);
  return {
    ...(proxyUrl && { proxyUrl }),
    noProxy: envNoProxy || system.noProxy,
    fromSystem: Boolean(proxyUrl),
  };
}

export function isHttpProxyUrl(proxyUrl: string | undefined): proxyUrl is string {
  return Boolean(proxyUrl && /^https?:\/\//i.test(proxyUrl));
}
