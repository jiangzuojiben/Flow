import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename } from "node:path";

export interface TerminalProcess {
  pid: number;
  parent: number;
  name: string;
  started: string;
}

export type ProcessIdentity = Pick<TerminalProcess, "pid" | "started">;

// A state-change handle temporarily freezes just its process. Closing it
// undoes our freeze, including if this runtime exits unexpectedly. Never
// substitute an unbalanced thread suspension on older Windows versions.
function processStates() {
  const koffi: typeof import("koffi") = createRequire(import.meta.url)("koffi");
  const system = koffi.load("ntdll.dll");
  return {
    create: system.func("int __stdcall NtCreateProcessStateChange(void *, uint32_t, void *, intptr_t, uint32_t)"),
    change: system.func("int __stdcall NtChangeProcessState(intptr_t, intptr_t, uint32_t, void *, size_t, uint32_t)"),
  };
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
    now: kernel.func("void __stdcall GetSystemTimePreciseAsFileTime(void *)"),
    terminate: kernel.func("int __stdcall TerminateProcess(intptr_t, uint32_t)"),
    wait: kernel.func("uint32_t __stdcall WaitForSingleObject(intptr_t, uint32_t)"),
    close: kernel.func("int __stdcall CloseHandle(intptr_t)"),
  };
}

let windows: ReturnType<typeof windowsApi> | undefined;
let states: ReturnType<typeof processStates> | undefined;

function processStart(api: ReturnType<typeof windowsApi>, handle: number | bigint) {
  const times = Buffer.alloc(32);
  if (!api.times(handle, times, times.subarray(8), times.subarray(16), times.subarray(24)) ||
      times.readBigUInt64LE(8)) throw new Error("终端进程已变更");
  return times.readBigUInt64LE().toString();
}

function windowsStart(pid: number) {
  const api = windows ??= windowsApi();
  const handle = api.open(0x1000, 0, pid); // PROCESS_QUERY_LIMITED_INFORMATION
  if (!handle) throw new Error("无法读取终端进程");
  try {
    return processStart(api, handle);
  } finally {
    api.close(handle);
  }
}

// Sample only the PTY root. Never enumerate other processes for the status menu.
// Check birth time on the same handle used to read the working set.
function memoryReader() {
  const koffi: typeof import("koffi") = createRequire(import.meta.url)("koffi");
  return koffi.load("kernel32.dll").func("int __stdcall K32GetProcessMemoryInfo(intptr_t, void *, uint32_t)");
}
let memory: ReturnType<typeof memoryReader> | undefined;

function linuxStart(pid: number) {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]; // field 22, starttime
}

export function trackRootMemory(pid: number): (() => number | undefined) | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0xffffffff) return;
  try {
    if (process.platform === "linux") {
      const started = linuxStart(pid);
      return () => {
        try {
          if (!started || linuxStart(pid) !== started) return;
          const kb = /^VmRSS:\s+(\d+) kB$/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1];
          if (kb && Number(kb) > 0 && linuxStart(pid) === started) return Number(kb) * 1024;
        } catch { return; }
      };
    }
    if (process.platform !== "win32") return;
    const started = windowsStart(pid);
    const api = windows!;
    return () => {
      try {
        const handle = api.open(0x1000, 0, pid);
        if (!handle) return;
        try {
          if (processStart(api, handle) !== started) return;
          const wide = process.arch !== "ia32";
          const counters = Buffer.alloc(wide ? 72 : 40); // PROCESS_MEMORY_COUNTERS
          counters.writeUInt32LE(counters.length);
          if (!(memory ??= memoryReader())(handle, counters, counters.length)) return;
          const bytes = wide ? Number(counters.readBigUInt64LE(16)) : counters.readUInt32LE(12);
          if (Number.isSafeInteger(bytes) && bytes > 0) return bytes;
        } finally { api.close(handle); }
      } catch { return; }
    };
  } catch { return; }
}

// A remembered PID is only ever queried. Access denied, a failed wait or
// an unreadable creation time cannot establish that a writer is gone.
export function hasExited({ pid, started }: ProcessIdentity): boolean {
  if (process.platform !== "win32" || !Number.isSafeInteger(pid) || pid <= 0 || pid > 0xffffffff) return false;
  try {
    const api = windows ??= windowsApi();
    const handle = api.open(0x101000, 0, pid); // SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION
    if (!handle) return api.error() === 87; // ERROR_INVALID_PARAMETER for an absent PID
    try {
      const status = api.wait(handle, 0);
      return status === 0 || status === 258 && /^[1-9]\d{0,19}$/.test(started) &&
        BigInt(processStart(api, handle)) > BigInt(started);
    } finally { api.close(handle); }
  } catch { return false; }
}

// Pin every authorized process before doing anything destructive. A handle
// cannot retarget a new process, even if its numeric PID is reused.
export function pinTerminalProcesses(tree: readonly TerminalProcess[]) {
  if (!tree.length || tree.some(row => !Number.isSafeInteger(row.pid) || row.pid <= 0 ||
    row.pid === process.pid || row.pid > 0xffffffff)) return;
  const api = windows ??= windowsApi();
  const handles: (number | bigint)[] = [];
  const release = () => { for (const handle of handles.splice(0)) api.close(handle); };
  const exited = (handle: number | bigint) => api.wait(handle, 0) === 0;
  const running = (handle: number | bigint) => api.wait(handle, 0) === 258; // WAIT_TIMEOUT
  try {
    for (const row of tree) {
      // Synchronize, query, set state, suspend/resume and terminate.
      const handle = api.open(0x101a01, 0, row.pid);
      if (!handle) throw new Error("无法核实终端进程");
      handles.push(handle);
      if (processStart(api, handle) !== row.started) throw new Error("终端进程已变更");
    }
    return {
      running: () => handles.length > 0 && handles.every(running),
      stop(verify?: () => void) {
        // A Node parent can own a kill-on-close job. Even terminating only
        // its pinned handle would kill a replacement child. Keep launchers
        // quiescent across the membership check AND termination, including
        // processes which were leaves at authorization but can now spawn.
        if (!handles.length || !handles.every(running)) return false;
        const holds: bigint[] = [];
        try {
          const state = states ??= processStates();
          for (const handle of handles) {
            const buffer = Buffer.alloc(8);
            if (state.create(buffer, 1, null, handle, 0) !== 0) return false;
            const hold = buffer.readBigUInt64LE();
            if (!hold) return false;
            holds.push(hold);
            if (state.change(hold, handle, 0, null, 0, 0) !== 0) return false;
          }
          const current = terminalTree(tree[0].pid);
          if (!current || current.length !== tree.length || current.some((p, i) =>
            p.pid !== tree[i].pid || p.started !== tree[i].started || p.parent !== tree[i].parent)) return false;
          verify?.();
          if (!handles.every(running)) return false;
          for (const handle of handles) {
            if (!exited(handle) && (!running(handle) || !api.terminate(handle, 1) && !exited(handle))) return false;
          }
          return true;
        } catch {
          return false;
        } finally {
          for (const hold of holds.reverse()) api.close(hold);
        }
      },
      exited: () => handles.length > 0 && handles.every(exited),
      release,
    };
  } catch {
    release();
    return undefined;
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

// Parent PID is historical on Windows. An older process that once had a
// different parent with this PID (and all its descendants) is unrelated.
// Read only candidate descendants and compare FILETIMEs without rounding.
export function treeFromSnapshot(pid: number, rows: TerminalProcess[], captured?: bigint,
  startOf: (row: TerminalProcess) => string | undefined = row => row.started): TerminalProcess[] | undefined {
  const byId = new Map<number, TerminalProcess | undefined>();
  const children = new Map<number, TerminalProcess[]>();
  for (const row of rows) {
    byId.set(row.pid, byId.has(row.pid) ? undefined : row);
    const siblings = children.get(row.parent);
    if (siblings) siblings.push(row);
    else children.set(row.parent, [row]);
  }
  const root = byId.get(pid);
  if (!root || !pid) return;
  const tree: TerminalProcess[] = [];
  const pending = [{ row: root, parentTime: 0n }];
  const seen = new Set<number>();
  for (const { row, parentTime } of pending) {
    if (!byId.get(row.pid) || seen.has(row.pid) || !Number.isSafeInteger(row.pid) || row.pid <= 0 || !row.name) return;
    seen.add(row.pid);
    const started = startOf(row);
    if (typeof started !== "string" || !started) return;
    let created: bigint;
    if (captured !== undefined) {
      if (!/^[1-9]\d{0,19}$/.test(started)) return;
      created = BigInt(started);
      // OpenProcess may have found a replacement after the snapshot.
      if (created > captured || created === parentTime) return;
    } else {
      const time = Date.parse(started);
      if (!Number.isFinite(time)) return;
      created = BigInt(time);
    }
    if (created < parentTime) continue;
    tree.push({ ...row, started });
    const next = children.get(row.pid) ?? [];
    if (pending.length + next.length > 256) return;
    for (const child of next.sort((a, b) => a.pid - b.pid)) pending.push({ row: child, parentTime: created });
  }
  return tree;
}

export function terminalTree(pid: number): TerminalProcess[] | undefined {
  try {
    if (process.platform !== "win32") return treeFromSnapshot(pid, unixRows());
    const captured = Buffer.alloc(8);
    (windows ??= windowsApi()).now(captured);
    return treeFromSnapshot(pid, windowsRows(), captured.readBigUInt64LE(), row => windowsStart(row.pid));
  } catch {
    // Access denied, an incomplete snapshot or a child vanishing mid-read
    // must never count as evidence that a terminal is safe to close.
    return undefined;
  }
}
