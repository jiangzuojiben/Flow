import { createRequire } from "node:module";

// Keep only parent links. No command lines, environment, console attachment or
// PowerShell profile. Load the existing native bridge only on Windows.
function processApi() {
  const koffi: typeof import("koffi") = createRequire(import.meta.url)("koffi");
  const kernel = koffi.load("kernel32.dll");
  const entry = koffi.struct({
    size: "uint32_t", usage: "uint32_t", pid: "uint32_t", heap: "uintptr_t",
    module: "uint32_t", threads: "uint32_t", parent: "uint32_t", priority: "int32_t",
    flags: "uint32_t", name: koffi.array("uint16_t", 260),
  });
  return {
    size: koffi.sizeof(entry), pid: koffi.offsetof(entry, "pid"), parent: koffi.offsetof(entry, "parent"),
    snapshot: kernel.func("intptr_t __stdcall CreateToolhelp32Snapshot(uint32_t, uint32_t)"),
    first: kernel.func("int __stdcall Process32FirstW(intptr_t, void *)"),
    next: kernel.func("int __stdcall Process32NextW(intptr_t, void *)"),
    open: kernel.func("intptr_t __stdcall OpenProcess(uint32_t, int, uint32_t)"),
    times: kernel.func("int __stdcall GetProcessTimes(intptr_t, void *, void *, void *, void *)"),
    close: kernel.func("int __stdcall CloseHandle(intptr_t)"),
  };
}

let api: ReturnType<typeof processApi> | undefined;

export function windowsProcesses() {
  const win = api ??= processApi();
  const parents = new Map<number, number>();
  const snapshot = win.snapshot(0x02 /* TH32CS_SNAPPROCESS */, 0);
  if (snapshot === -1) throw new Error("无法读取进程列表");
  try {
    const row = Buffer.alloc(win.size);
    row.writeUInt32LE(row.length);
    if (!win.first(snapshot, row)) throw new Error("无法读取进程列表");
    do {
      parents.set(row.readUInt32LE(win.pid), row.readUInt32LE(win.parent));
    } while (win.next(snapshot, row));
  } finally {
    win.close(snapshot);
  }

  // Windows can reuse a departed parent's PID. Only check times on a chain
  // already traced to a live Flow terminal, with query-only access.
  function started(pid: number) {
    const handle = win.open(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, 0, pid);
    if (!handle) return;
    try {
      const times = Buffer.alloc(32);
      if (win.times(handle, times, times.subarray(8), times.subarray(16), times.subarray(24))) {
        return Number(times.readBigUInt64LE() / 10_000n) - 11_644_473_600_000;
      }
    } finally {
      win.close(handle);
    }
  }
  return { parents, started };
}
