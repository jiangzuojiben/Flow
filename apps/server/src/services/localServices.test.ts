import { afterEach, describe, expect, it, vi } from "vitest";
import { linuxListeners, lsofListeners, windowsListeners, type Listener } from "./listeners.js";
import * as platform from "./listeners.js";
import { attributeServices, createServiceScanner } from "./localServices.js";

const terminal = (pid: number, worktreeId: string) => ({
  status: "running" as const, id: "terminal-" + pid, pid, worktreeId, createdAt: new Date(100).toISOString(),
});
const listener = (pid: number, port: number, host: Listener["host"] = "127.0.0.1"): Listener => ({ pid, host, port });

describe("passive local listener snapshots", () => {
  it("reads localized Windows TCP listeners and ignores connections, UDP, LAN binds and invalid ports", () => {
    expect(windowsListeners([
      "  TCP    0.0.0.0:5173     0.0.0.0:0    LISTENING    101",
      "  TCP    [::1]:8000       [::]:0       ABHÖREN      102",
      "  TCP    [::]:8001        [::]:0       侦听         103",
      "  TCP    127.0.0.1:9000   127.0.0.1:8123 ESTABLISHED 111",
      "  UDP    127.0.0.1:9001   *:*                       102",
      "  TCP    192.0.2.1:3000   0.0.0.0:0    LISTENING    101",
      "  TCP    [2001:db8::1]:80 [::]:0       LISTENING    101",
      "  TCP    127.0.0.1:0      0.0.0.0:0    LISTENING    101",
      "  TCP    127.0.0.1:65536  0.0.0.0:0    LISTENING    101",
    ].join("\r\n"))).toEqual([listener(101, 5173), listener(102, 8000, "[::1]"), listener(103, 8001, "[::1]")]);
  });

  it("parses numeric ss and lsof fields, keeping missing and shared owners distinguishable", () => {
    expect(linuxListeners([
      'LISTEN 0 511 127.0.0.1:8000 0.0.0.0:* users:(("node",pid=31,fd=3),("node",pid=32,fd=4))',
      "LISTEN 0 64 [::]:8001 [::]:*",
      "ESTAB 0 0 127.0.0.1:8002 127.0.0.1:8003",
    ].join("\n"))).toEqual([listener(31, 8000), listener(32, 8000), listener(0, 8001, "[::1]")]);
    expect(lsofListeners("p3\ntIPv6\nn*:3000\ntIPv4\nn127.0.0.1:3001\np9\nn192.0.2.1:9000\n"))
      .toEqual([listener(3, 3000, "[::1]"), listener(3, 3001)]);
  });
});

describe("workspace service attribution", () => {
  it("follows nested development processes, deduplicates dual-stack listeners and excludes both Flow ports", () => {
    const terminalA = terminal(10, "alpha"), terminalB = terminal(20, "beta");
    const result = attributeServices([
      listener(12, 8080, "[::1]"), listener(12, 8080), listener(12, 8080),
      listener(20, 4000, "[::1]"), listener(12, 42111), listener(12, 5173, "[::1]"),
      listener(99, 4444), listener(99, 4444, "[::1]"),
    ], { parents: new Map([[10, 1], [11, 10], [12, 11], [20, 1], [99, 1]]) },
    [terminalA, terminalB], [42111, 5173]);
    expect(result).toEqual({
      services: [
        { ...listener(20, 4000, "[::1]"), terminalId: terminalB.id, worktreeId: "beta" },
        { ...listener(12, 8080), terminalId: terminalA.id, worktreeId: "alpha" },
      ],
      unassignedPorts: 1,
    });
  });

  it("does not guess across shared addresses, missing parents, cycles, or exited terminals", () => {
    const result = attributeServices([
      listener(10, 3000), listener(20, 3000), listener(10, 3000), listener(20, 3001),
      listener(12, 3002), listener(13, 3003), listener(11, 3004), listener(0, 3005),
    ], { parents: new Map([[10, 1], [20, 1], [12, 13], [13, 12], [11, 404]]) },
    [terminal(10, "alpha"), { ...terminal(20, "beta"), status: "exited" }], []);
    expect(result).toEqual({ services: [], unassignedPorts: 6 });
  });

  it("rejects recycled parent or root PIDs and never requests process times for unrelated listeners", () => {
    const started = vi.fn((pid: number) => new Map([[10, 90], [11, 88], [20, 101], [12, 120]]).get(pid));
    const result = attributeServices([listener(11, 1234), listener(20, 1235), listener(12, 1236), listener(99, 1237)],
      { parents: new Map([[10, 1], [11, 10], [12, 10], [20, 1], [99, 1]]), started },
      [terminal(10, "alpha"), terminal(20, "beta")], []);
    expect(result.services).toEqual([{ ...listener(12, 1236), worktreeId: "alpha", terminalId: "terminal-10" }]);
    expect(result.unassignedPorts).toBe(3);
    expect(started).not.toHaveBeenCalledWith(99);
  });

  it("treats conflicting terminal owners as unknown", () => {
    expect(attributeServices([listener(10, 8080)], { parents: new Map([[10, 1]]) },
      [terminal(10, "alpha"), terminal(10, "beta")], [])).toEqual({ services: [], unassignedPorts: 1 });
  });
});

describe("service scan lifecycle", () => {
  afterEach(() => { vi.restoreAllMocks(); });
  const processes = { parents: new Map([[10, 1]]) };

  it("coalesces background polls but starts a new sample after a user asks to preview", async () => {
    const read = vi.spyOn(platform, "readListeners")
      .mockResolvedValueOnce({ listeners: [listener(10, 3000)], processes })
      .mockResolvedValueOnce({ listeners: [], processes });
    const scan = createServiceScanner(() => [terminal(10, "alpha")], 4317);
    const [first, second, confirmed] = await Promise.all([scan(), scan(), scan(true)]);
    expect(first.services).toHaveLength(1);
    expect(second).toEqual(first);
    expect(confirmed.services).toEqual([]);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("rechecks terminal liveness after sampling and never forwards system tool output", async () => {
    let active = true;
    vi.spyOn(platform, "readListeners")
      .mockRejectedValueOnce(new Error("private system output"))
      .mockImplementationOnce(async () => {
        active = false;
        return { listeners: [listener(10, 8000)], processes };
      });
    const scan = createServiceScanner(() => active ? [terminal(10, "alpha")] : [], 4317);
    await expect(scan()).rejects.toThrow("无法读取本机监听端口或进程归属，请检查系统权限和网络工具。");
    expect(await scan()).toEqual({ services: [], unassignedPorts: 1 });
  });
});
