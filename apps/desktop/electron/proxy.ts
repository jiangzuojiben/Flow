import { ipcMain, session, type BrowserWindow, type ProxyConfig, type Session } from "electron";
import type { DesktopProxyMode, DesktopProxySettings } from "../src/types/desktop.js";

export const ELECTRON_LOOPBACK_BYPASS = ["<local>", "127.0.0.1", "localhost", "[::1]"] as const;
export const DEFAULT_ELECTRON_PROXY: DesktopProxySettings = {
  mode: "system",
  httpProxy: "",
  httpsProxy: "",
  allProxy: "",
  noProxy: "127.0.0.1,localhost,::1",
  applyToAgents: true,
  applyToTerminals: true,
  applyToServerRequests: true,
  applyToBrowser: true,
};
const VALID_MODES = new Set<DesktopProxyMode>(["system", "manual", "direct"]);
const ALLOWED_PROTOCOLS = new Set(["http:", "https:", "socks5:", "socks5h:"]);

let currentSettings: DesktopProxySettings = { ...DEFAULT_ELECTRON_PROXY };
const trackedPartitions = new Set<string>();

export function formatElectronBypassRules(noProxy?: string): string {
  const seen = new Set<string>();
  const rules: string[] = [];
  const push = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return;
    const normalized = trimmed === "::1" ? "[::1]" : trimmed;
    const key = normalized.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    rules.push(normalized);
  };
  for (const host of ELECTRON_LOOPBACK_BYPASS) push(host);
  for (const token of (noProxy ?? "").split(/[\s,;]+/)) push(token);
  return rules.join(";");
}

export function formatChromiumProxyEndpoint(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /[\s\x00-\x1f\x7f]/.test(trimmed)) return "";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "";
  }
  if (!ALLOWED_PROTOCOLS.has(parsed.protocol) || !parsed.hostname) return "";
  const protocol = parsed.protocol === "socks5h:" ? "socks5:" : parsed.protocol;
  const port = parsed.port ? `:${parsed.port}` : "";
  return `${protocol}//${parsed.hostname}${port}`;
}

export function sanitizeProxySettingsInput(raw: unknown): DesktopProxySettings | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const input = raw as Record<string, unknown>;
  const mode = input.mode;
  if (typeof mode !== "string" || !VALID_MODES.has(mode as DesktopProxyMode)) return null;
  const readStr = (val: unknown, fallback: string) =>
    typeof val === "string" && val.length <= 4096 && !/[\x00-\x1f\x7f]/.test(val) ? val.trim() : fallback;
  const readBool = (val: unknown, fallback: boolean) =>
    typeof val === "boolean" ? val : fallback;

  return {
    mode: mode as DesktopProxyMode,
    httpProxy: readStr(input.httpProxy, ""),
    httpsProxy: readStr(input.httpsProxy, ""),
    allProxy: readStr(input.allProxy, ""),
    noProxy: readStr(input.noProxy, DEFAULT_ELECTRON_PROXY.noProxy),
    applyToAgents: readBool(input.applyToAgents, DEFAULT_ELECTRON_PROXY.applyToAgents),
    applyToTerminals: readBool(input.applyToTerminals, DEFAULT_ELECTRON_PROXY.applyToTerminals),
    applyToServerRequests: readBool(input.applyToServerRequests, DEFAULT_ELECTRON_PROXY.applyToServerRequests),
    applyToBrowser: readBool(input.applyToBrowser, DEFAULT_ELECTRON_PROXY.applyToBrowser),
  };
}

export function toElectronProxyConfig(
  settings: DesktopProxySettings,
  scope: "default" | "browser" = "default",
): ProxyConfig {
  if (scope === "default" && !settings.applyToServerRequests) {
    return { mode: "system" };
  }
  if (scope === "browser" && !settings.applyToBrowser) {
    return { mode: "system" };
  }
  if (settings.mode === "system") {
    return { mode: "system" };
  }
  if (settings.mode === "direct") {
    return { mode: "direct" };
  }

  const httpEndpoint = formatChromiumProxyEndpoint(settings.httpProxy);
  const httpsEndpoint = formatChromiumProxyEndpoint(settings.httpsProxy);
  const allEndpoint = formatChromiumProxyEndpoint(settings.allProxy);

  if (!httpEndpoint && !httpsEndpoint && !allEndpoint) {
    return { mode: "system" };
  }

  let proxyRules: string;
  if (!httpEndpoint && !httpsEndpoint && allEndpoint) {
    proxyRules = allEndpoint;
  } else {
    const rules: string[] = [];
    const effectiveHttp = httpEndpoint || allEndpoint;
    const effectiveHttps = httpsEndpoint || allEndpoint;
    if (effectiveHttp) rules.push(`http=${effectiveHttp}`);
    if (effectiveHttps) rules.push(`https=${effectiveHttps}`);
    if (allEndpoint && allEndpoint.startsWith("socks5://")) {
      rules.push(`socks=${allEndpoint}`);
    }
    proxyRules = rules.join(";");
  }

  return {
    mode: "fixed_servers",
    proxyRules,
    proxyBypassRules: formatElectronBypassRules(settings.noProxy),
  };
}

export function getCurrentElectronProxy(): DesktopProxySettings {
  return { ...currentSettings };
}

export function resetElectronProxyState(): void {
  currentSettings = { ...DEFAULT_ELECTRON_PROXY };
  trackedPartitions.clear();
}

export async function syncPreviewPartitionProxy(
  partition: string,
  previewSession?: Session,
): Promise<ProxyConfig> {
  trackedPartitions.add(partition);
  const target = previewSession ?? session.fromPartition(partition);
  const config = toElectronProxyConfig(currentSettings, "browser");
  await target.setProxy(config);
  return config;
}

export async function applyElectronProxy(
  settings: DesktopProxySettings,
  options?: { defaultSession?: Session; previewSessions?: Session[] },
): Promise<{ defaultConfig: ProxyConfig; browserConfig: ProxyConfig }> {
  const sanitized = sanitizeProxySettingsInput(settings) ?? { ...DEFAULT_ELECTRON_PROXY };
  currentSettings = sanitized;

  const defaultConfig = toElectronProxyConfig(sanitized, "default");
  const browserConfig = toElectronProxyConfig(sanitized, "browser");

  const defaultSess = options?.defaultSession ?? session.defaultSession;
  const previewTargets = new Set<Session>();
  for (const partition of trackedPartitions) {
    previewTargets.add(session.fromPartition(partition));
  }
  for (const extra of options?.previewSessions ?? []) {
    previewTargets.add(extra);
  }

  await Promise.all([
    defaultSess.setProxy(defaultConfig),
    ...Array.from(previewTargets, target => target.setProxy(browserConfig)),
  ]);

  return { defaultConfig, browserConfig };
}

export function registerProxyIpc(getMainWindow: () => BrowserWindow | null): () => void {
  ipcMain.removeHandler("flow:apply-proxy");
  ipcMain.handle("flow:apply-proxy", async (event, rawSettings: unknown) => {
    const win = getMainWindow();
    if (!win || win.isDestroyed() || event.sender !== win.webContents || event.senderFrame !== event.sender.mainFrame) {
      return false;
    }
    const validated = sanitizeProxySettingsInput(rawSettings);
    if (!validated) return false;
    await applyElectronProxy(validated);
    return true;
  });
  return () => {
    ipcMain.removeHandler("flow:apply-proxy");
  };
}
