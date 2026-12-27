import { describe, expect, it } from "vitest";
import { localRuntime, serviceAddress, webPort } from "../previewAddress";
import { sameListener, verifiedAddress } from "./previews";

const runtime = "http://127.0.0.1:36211";
const renderer = "http://localhost:5173";
const service = { worktreeId: "alpha", terminalId: "terminal", pid: 32, host: "127.0.0.1" as const, port: 8000 };

describe("local service previews", () => {
  it("builds URLs only from validated loopback endpoints", () => {
    expect(serviceAddress(service, runtime, renderer)).toBe("http://127.0.0.1:8000/");
    expect(serviceAddress({ host: "[::1]", port: 8443 }, runtime, renderer)).toBe("https://[::1]:8443/");
    for (const host of ["0.0.0.0", "localhost", "127.0.0.1@other.invalid", "127.0.0.1/path", "[::]", "192.0.2.1"]) {
      expect(serviceAddress({ ...service, host }, runtime, renderer)).toBeUndefined();
    }
    for (const port of [-1, 0, 0.5, NaN, 65536, 36211, 5173, "8000" as unknown as number]) {
      expect(serviceAddress({ ...service, port }, runtime, renderer)).toBeUndefined();
    }
    for (const url of ["https://example.invalid", "ftp://localhost", "http://user@127.0.0.1", "invalid"]) {
      expect(localRuntime(url)).toBe(false);
      expect(serviceAddress(service, url, renderer)).toBeUndefined();
    }
  });

  it("blocks default HTTP and HTTPS ports even when URL normalization strips them", () => {
    expect(webPort(new URL("ws://localhost:80"))).toBe(80);
    expect(webPort(new URL("wss://[::1]:443"))).toBe(443);
    expect(webPort(new URL("file:///index.html"))).toBeUndefined();
    expect(serviceAddress({ ...service, port: 80 }, "http://localhost:80", renderer)).toBeUndefined();
    expect(serviceAddress({ ...service, port: 443 }, runtime, "https://localhost")).toBeUndefined();
  });

  it("requires the exact listener, terminal and workspace to still match on click", () => {
    expect(sameListener(service, { ...service })).toBe(true);
    for (const change of [{ worktreeId: "beta" }, { terminalId: "other" }, { pid: 11 }, { host: "[::1]" as const }, { port: 81 }]) {
      expect(sameListener(service, { ...service, ...change })).toBe(false);
    }
  });

  it("only restores the same service origin, with a live owner and a fresh listener", () => {
    const snapshot = {
      worktrees: [{ id: service.worktreeId }],
      terminals: [{ id: service.terminalId, worktreeId: service.worktreeId, status: "running" as const }],
    };
    const state = { serverUrl: runtime, snapshot };
    const scan = { services: [service], unassignedPorts: 0 };
    const page = "http://127.0.0.1:8000/dashboard";
    expect(verifiedAddress(service, scan, state, renderer, page)).toBe(page);
    for (const source of ["invalid", runtime, "http://user@127.0.0.1:8000", "blob:" + page, "https://example.invalid"]) {
      expect(verifiedAddress(service, scan, state, renderer, source)).toBeUndefined();
    }
    expect(verifiedAddress(service, { ...scan, services: [] }, state, renderer, page)).toBeUndefined();
    expect(verifiedAddress(service, scan, { ...state, snapshot: { ...snapshot, terminals: [] } }, renderer, page)).toBeUndefined();
    expect(verifiedAddress(service, scan, { ...state, snapshot: { ...snapshot, worktrees: [] } }, renderer, page)).toBeUndefined();
  });
});
