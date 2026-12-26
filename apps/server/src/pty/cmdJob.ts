import { createRequire } from "node:module";

// An unbounded Windows job records even a completely silent child that
// starts and exits between two snapshots. No kill-on-close or other limits.
function jobApi() {
  const koffi: typeof import("koffi") = createRequire(import.meta.url)("koffi");
  const kernel = koffi.load("kernel32.dll");
  return {
    create: kernel.func("intptr_t __stdcall CreateJobObjectW(void *, const char16_t *)"),
    error: kernel.func("uint32_t __stdcall GetLastError()"),
    current: kernel.func("intptr_t __stdcall GetCurrentProcess()"),
    assign: kernel.func("int __stdcall AssignProcessToJobObject(intptr_t, intptr_t)"),
    open: kernel.func("intptr_t __stdcall OpenJobObjectW(uint32_t, int, const char16_t *)"),
    query: kernel.func("int __stdcall QueryInformationJobObject(intptr_t, int, void *, uint32_t, void *)"),
    close: kernel.func("int __stdcall CloseHandle(intptr_t)"),
    pointerSize: koffi.sizeof("uintptr_t"),
  };
}

let windows: ReturnType<typeof jobApi> | undefined;
const name = (id: string) => "Local\\FlowCli-" + id;

// Called in the shim before cmd.exe can start any program. If nesting is
// unavailable the CLI still works, but there is no launch proof to trust.
export function trackCmdLaunch(id: string) {
  try {
    const api = windows ??= jobApi();
    const job = api.create(null, name(id));
    if (!job) return;
    if (api.error() === 183 || !api.assign(job, api.current())) { // ERROR_ALREADY_EXISTS
      api.close(job);
      return;
    }
    process.once("exit", () => { api.close(job); });
  } catch { /* The parent treats a missing job as unknown. */ }
}

export function initialCmdTree(id: string, pids: number[]): boolean | undefined {
  try {
    const api = windows ??= jobApi();
    const job = api.open(0x0004, 0, name(id)); // JOB_OBJECT_QUERY
    if (!job) return;
    try {
      // JobObjectBasicProcessIdList contains two DWORD counts and ULONG_PTR IDs.
      const list = Buffer.alloc(8 + pids.length * api.pointerSize);
      if (!api.query(job, 3, list, list.length, null) || list.readUInt32LE(0) !== pids.length ||
          list.readUInt32LE(4) !== pids.length) return;
      const members = new Set(pids.map((_, i) => list.readUInt32LE(8 + i * api.pointerSize)));
      if (!pids.every(pid => members.has(pid))) return;
      // JobObjectBasicAccountingInformation counts all launches, including
      // processes that have already exited. ActiveProcesses must agree too.
      const stats = Buffer.alloc(48);
      if (!api.query(job, 1, stats, stats.length, null) || stats.readUInt32LE(40) !== pids.length) return;
      return stats.readUInt32LE(36) === pids.length;
    } finally { api.close(job); }
  } catch { return undefined; }
}
