import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { basename } from "node:path";

export interface TerminalProcess {
  pid: number;
  parent: number;
  name: string;
  started: string;
}

// node-pty's Windows .process is the terminal name, even after the shell
// starts another program. Read process identities, never arguments or titles.
function windowsApi() {
  const koffi: typeof import("koffi") = createRequire(import.meta.url)("koffi");
  const kernel = koffi.load("kernel32.dll");
  const entry = koffi.struct({
    size: "uint32", usage: "uint32", pid: "uint32", heap: "uintptr_t",
    module: "uint32", threads: "uint32", parent: "uint32", priority: "int32",
    flags: "uint32", name: koffi.array("char16_t", 260, "String"),
  });
  const args = ["intptr_t", koffi.inout(koffi.pointer(entry))];
  return {
    size: koffi.sizeof(entry),
    snapshot: kernel.func("intptr_t __stdcall CreateToolhelp32Snapshot(uint32_t, uint32_t)"),
    first: kernel.func("__stdcall", "Process32FirstW", "int", args),
    next: kernel.func("__stdcall", "Process32NextW", "int", args),
    error: kernel.func("uint32_t __stdcall GetLastError()"),
    open: kernel.func("intptr_t __stdcall OpenProcess(uint32_t, int, uint32_t)"),
    times: kernel.func("int __stdcall GetProcessTimes(intptr_t, void *, void *, void *, void *)"),
    close: kernel.func("int __stdcall CloseHandle(intptr_t)"),
  };
}

let windows: ReturnType<typeof windowsApi> | undefined;

function windowsStart(pid: number) {
  const api = windows ??= windowsApi();
  const handle = api.open(0x1000, 0, pid); // PROCESS_QUERY_LIMITED_INFORMATION
  if (!handle) throw new Error("无法读取终端进程");
  try {
    const times = Buffer.alloc(32);
    if (!api.times(handle, times, times.subarray(8), times.subarray(16), times.subarray(24)) ||
        times.readBigUInt64LE(8)) throw new Error("终端进程已变更");
    return times.readBigUInt64LE().toString();
  } finally {
    api.close(handle);
  }
}

function windowsRows() {
  const api = windows ??= windowsApi();
  const snapshot = api.snapshot(2, 0); // TH32CS_SNAPPROCESS
  if (snapshot === -1) throw new Error("无法检查终端进程");
  try {
    const rows: TerminalProcess[] = [];
    const row = { size: api.size, pid: 0, parent: 0, name: "" };
    if (!api.first(snapshot, row)) throw new Error("无法检查终端进程");
    do {
      rows.push({ pid: row.pid, parent: row.parent, name: row.name.toLowerCase().replace(/\.exe$/, ""), started: "" });
    } while (api.next(snapshot, row));
    if (api.error() !== 18) throw new Error("终端进程列表不完整"); // ERROR_NO_MORE_FILES
    return rows;
  } finally {
    api.close(snapshot);
  }
}

function unixRows() {
  const output = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,lstart=,comm="], {
    encoding: "utf8", env: { LC_ALL: "C" }, timeout: 1000, maxBuffer: 4 * 1024 * 1024,
  });
  return output.trim().split("\n").map(line => {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\S+\s+\d+)\s+(.+)$/);
    if (!match) throw new Error("终端进程列表不完整");
    return { pid: Number(match[1]), parent: Number(match[2]), started: match[3], name: basename(match[4]) };
  });
}

export function terminalStart(pid: number) {
  try {
    return process.platform === "win32" ? windowsStart(pid) : unixRows().find(row => row.pid === pid)?.started;
  } catch { return undefined; }
}

export function terminalTree(pid: number): TerminalProcess[] | undefined {
  try {
    const rows = process.platform === "win32" ? windowsRows() : unixRows();
    const root = rows.find(row => row.pid === pid);
    if (!root) return;
    const tree = [root];
    for (const processRow of tree) {
      if (process.platform === "win32") processRow.started = windowsStart(processRow.pid);
      const children = rows.filter(row => row.parent === processRow.pid).sort((a, b) => a.pid - b.pid);
      if (tree.length + children.length > 256 || children.includes(root)) return;
      tree.push(...children);
    }
    return tree;
  } catch {
    // Access denied, an incomplete snapshot or a child vanishing mid-read
    // must never count as evidence that a terminal is safe to close.
    return undefined;
  }
}
