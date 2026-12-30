import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserWindow, ProxyConfig } from "electron";
import type { DesktopProxySettings } from "../src/types/desktop.js";

type MockSession = { setProxy: ReturnType<typeof vi.fn> };

const electronMock = vi.hoisted(() => {
  const defaultSession: MockSession = { setProxy: vi.fn(async () => {}) };
  const partitions = new Map<string, MockSession>();
  const fromPartition = vi.fn((name: string) => {
    let sess = partitions.get(name);
    if (!sess) {
      sess = { setProxy: vi.fn(async () => {}) };
      partitions.set(name, sess);
    }
    return sess;
  });
  const ipcMain = {
    handle: vi.fn(),
    removeHandler: vi.fn(),
  };
  return { defaultSession, partitions, fromPartition, ipcMain };
});

vi.mock("electron", () => ({
  ipcMain: electronMock.ipcMain,
  session: {
    defaultSession: electronMock.defaultSession,
    fromPartition: electronMock.fromPartition,
  },
}));

import {
  applyElectronProxy,
  DEFAULT_ELECTRON_PROXY,
  ELECTRON_LOOPBACK_BYPASS,
  formatChromiumProxyEndpoint,
  formatElectronBypassRules,
  registerProxyIpc,
  resetElectronProxyState,
  syncPreviewPartitionProxy,
  toElectronProxyConfig,
} from "./proxy.js";

beforeEach(() => {
  vi.clearAllMocks();
  electronMock.partitions.clear();
  resetElectronProxyState();
});

describe("Electron proxy conversion and sync", () => {
  it("always includes loopback addresses in proxyBypassRules and deduplicates entries", () => {
    const empty = formatElectronBypassRules("");
    expect(empty).toBe(ELECTRON_LOOPBACK_BYPASS.join(";"));
    expect(empty).toBe("<local>;127.0.0.1;localhost;[::1]");

    const merged = formatElectronBypassRules("LOCALHOST, ::1, *.corp.local; 10.0.0.0/8 [::1]");
    expect(merged).toBe("<local>;127.0.0.1;localhost;[::1];*.corp.local;10.0.0.0/8");
  });

  it("strips credentials and maps socks5h to socks5 in Chromium proxy endpoints", () => {
    expect(formatChromiumProxyEndpoint("http://alice:secret@127.0.0.1:7890/")).toBe("http://127.0.0.1:7890");
    expect(formatChromiumProxyEndpoint("https://bob:***@proxy.example.com:8443")).toBe("https://proxy.example.com:8443");
    expect(formatChromiumProxyEndpoint("socks5h://carol:pw@127.0.0.1:7891")).toBe("socks5://127.0.0.1:7891");
    expect(formatChromiumProxyEndpoint("ftp://127.0.0.1:21")).toBe("");
    expect(formatChromiumProxyEndpoint("not-a-url")).toBe("");
  });

  it("converts system, direct, and manual modes into Electron ProxyConfig and honors scope toggles", () => {
    expect(toElectronProxyConfig({ ...DEFAULT_ELECTRON_PROXY, mode: "system" }, "default")).toEqual({ mode: "system" });
    expect(toElectronProxyConfig({ ...DEFAULT_ELECTRON_PROXY, mode: "direct" }, "default")).toEqual({ mode: "direct" });

    const manual: DesktopProxySettings = {
      ...DEFAULT_ELECTRON_PROXY,
      mode: "manual",
      httpProxy: "http://alice:secret@127.0.0.1:7890",
      httpsProxy: "http://alice:secret@127.0.0.1:7890",
      allProxy: "",
      noProxy: "*.corp.local",
      applyToServerRequests: true,
      applyToBrowser: true,
    };

    const config = toElectronProxyConfig(manual, "default");
    expect(config).toEqual<ProxyConfig>({
      mode: "fixed_servers",
      proxyRules: "http=http://127.0.0.1:7890;https=http://127.0.0.1:7890",
      proxyBypassRules: "<local>;127.0.0.1;localhost;[::1];*.corp.local",
    });

    // Pure SOCKS5 allProxy maps directly
    const socksConfig = toElectronProxyConfig({
      ...DEFAULT_ELECTRON_PROXY,
      mode: "manual",
      allProxy: "socks5h://127.0.0.1:7891",
    }, "browser");
    expect(socksConfig).toEqual<ProxyConfig>({
      mode: "fixed_servers",
      proxyRules: "socks5://127.0.0.1:7891",
      proxyBypassRules: "<local>;127.0.0.1;localhost;[::1]",
    });

    // Manual with no URLs falls back to system
    expect(toElectronProxyConfig({ ...DEFAULT_ELECTRON_PROXY, mode: "manual" }, "default")).toEqual({ mode: "system" });

    // Scope flags independently disable defaultSession or browser partitions
    expect(toElectronProxyConfig({ ...manual, applyToServerRequests: false }, "default")).toEqual({ mode: "system" });
    expect(toElectronProxyConfig({ ...manual, applyToServerRequests: false }, "browser").mode).toBe("fixed_servers");
    expect(toElectronProxyConfig({ ...manual, applyToBrowser: false }, "browser")).toEqual({ mode: "system" });
    expect(toElectronProxyConfig({ ...manual, applyToBrowser: false }, "default").mode).toBe("fixed_servers");
  });

  it("applies proxy to defaultSession, all tracked preview partitions, and newly created partitions", async () => {
    const partA = "flow-preview-00000000-0000-0000-0000-000000000001";
    const partB = "flow-preview-00000000-0000-0000-0000-000000000002";

    // Partition A created before proxy change starts with system mode
    await syncPreviewPartitionProxy(partA);
    expect(electronMock.partitions.get(partA)?.setProxy).toHaveBeenLastCalledWith({ mode: "system" });

    // Apply manual proxy -> updates both defaultSession and tracked partition A
    const manual: DesktopProxySettings = {
      ...DEFAULT_ELECTRON_PROXY,
      mode: "manual",
      httpProxy: "http://127.0.0.1:7890",
      httpsProxy: "http://127.0.0.1:7890",
      noProxy: ".internal",
    };
    await applyElectronProxy(manual);

    const expected: ProxyConfig = {
      mode: "fixed_servers",
      proxyRules: "http=http://127.0.0.1:7890;https=http://127.0.0.1:7890",
      proxyBypassRules: "<local>;127.0.0.1;localhost;[::1];.internal",
    };
    expect(electronMock.defaultSession.setProxy).toHaveBeenLastCalledWith(expected);
    expect(electronMock.partitions.get(partA)?.setProxy).toHaveBeenLastCalledWith(expected);

    // Newly attached partition B immediately receives the current manual proxy
    await syncPreviewPartitionProxy(partB);
    expect(electronMock.partitions.get(partB)?.setProxy).toHaveBeenLastCalledWith(expected);
  });

  it("registers flow:apply-proxy IPC, enforces main-window authorization, and rejects invalid payloads", async () => {
    const win = {
      webContents: { mainFrame: {} },
      isDestroyed: vi.fn(() => false),
    };
    const dispose = registerProxyIpc(() => win as unknown as BrowserWindow);
    expect(electronMock.ipcMain.handle).toHaveBeenCalledWith("flow:apply-proxy", expect.any(Function));
    const handler = electronMock.ipcMain.handle.mock.lastCall![1];

    const validEvent = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
    expect(await handler({ sender: {}, senderFrame: win.webContents.mainFrame }, DEFAULT_ELECTRON_PROXY)).toBe(false);
    expect(await handler({ sender: win.webContents, senderFrame: {} }, DEFAULT_ELECTRON_PROXY)).toBe(false);
    expect(await handler(validEvent, null)).toBe(false);
    expect(await handler(validEvent, { mode: "bogus" })).toBe(false);
    expect(electronMock.defaultSession.setProxy).not.toHaveBeenCalled();

    const ok = await handler(validEvent, {
      ...DEFAULT_ELECTRON_PROXY,
      mode: "direct",
    });
    expect(ok).toBe(true);
    expect(electronMock.defaultSession.setProxy).toHaveBeenCalledWith({ mode: "direct" });

    dispose();
    expect(electronMock.ipcMain.removeHandler).toHaveBeenCalledWith("flow:apply-proxy");
  });
});
