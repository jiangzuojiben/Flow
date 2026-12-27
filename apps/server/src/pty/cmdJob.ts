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

function members(api: ReturnType<typeof jobApi>, job: number | bigint, capacity: number) {
  // JobObjectBasicProcessIdList contains two DWORD counts and ULONG_PTR IDs.
  const list = Buffer.alloc(8 + capacity * api.pointerSize);
  if (!api.query(job, 3, list, list.length, null)) return;
  const count = list.readUInt32LE(0);
  if (count > capacity || count !== list.readUInt32LE(4)) return;
  return Array.from({ length: count }, (_, i) => list.readUInt32LE(8 + i * api.pointerSize));
}

function accounting(api: ReturnType<typeof jobApi>, job: number | bigint) {
  const stats = Buffer.alloc(48); // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION
  if (!api.query(job, 1, stats, stats.length, null)) return;
  return { total: stats.readUInt32LE(36), active: stats.readUInt32LE(40) };
}

function observation(api: ReturnType<typeof jobApi>, job: number | bigint) {
  return {
    empty() {
      try {
        const stats = accounting(api, job);
        return !!stats?.total && stats.active === 0 && members(api, job, 1)?.length === 0;
      } catch { return false; }
    },
    members(ended: boolean) {
      const active = members(api, job, 256);
      if (!active) return;
      const stats = accounting(api, job);
      // An empty job which the shim never joined proves nothing on exit.
      // The variable-length member list and active count must also agree.
      if (!stats || stats.active !== active.length || ended && !stats.total) return;
      return active;
    },
    release: () => api.close(job),
  };
}

export type CmdJob = ReturnType<typeof observation>;

// Acquire query access while the original owner still holds the job. After
// the last handle is closed its name can disappear with members still alive.
export function observeCmdJob(id: string) {
  try {
    const api = windows ??= jobApi();
    const handle = api.open(0x0004, 0, name(id)); // JOB_OBJECT_QUERY
    if (handle) return observation(api, handle);
  } catch { return undefined; }
}

// Hold an observation handle outside the shim. Its detached writers can
// outlive both cmd.exe and the last client attached to the pseudoconsole.
export function createCmdJob(id: string) {
  try {
    const api = windows ??= jobApi();
    const job = api.create(null, name(id));
    if (!job) return;
    if (api.error() === 183) { // ERROR_ALREADY_EXISTS
      api.close(job);
      return;
    }
    return observation(api, job);
  } catch { return undefined; }
}

// Called in the shim before the provider can start any program. If nesting is
// unavailable the CLI still works, but there is no launch proof to trust.
export function trackCmdLaunch(id: string) {
  try {
    const api = windows ??= jobApi();
    const job = api.open(0x0001, 0, name(id)); // JOB_OBJECT_ASSIGN_PROCESS
    if (!job) return;
    try { api.assign(job, api.current()); }
    finally { api.close(job); }
  } catch { /* The parent treats a missing job as unknown. */ }
}

export function initialCmdTree(id: string, pids: number[]): boolean | undefined {
  try {
    const api = windows ??= jobApi();
    const job = api.open(0x0004, 0, name(id)); // JOB_OBJECT_QUERY
    if (!job) return;
    try {
      const active = members(api, job, pids.length);
      if (active?.length !== pids.length || !pids.every(pid => active.includes(pid))) return;
      // JobObjectBasicAccountingInformation counts all launches, including
      // processes that have already exited. ActiveProcesses must agree too.
      const stats = accounting(api, job);
      if (stats?.active !== pids.length) return;
      return stats.total === pids.length;
    } finally { api.close(job); }
  } catch { return undefined; }
}
