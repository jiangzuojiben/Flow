import { spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const launcher = fileURLToPath(import.meta.url);

// The bootstrap cannot spawn the shell until its parent has put it in its
// own job. Assigning an already running cmd.exe can miss fast grandchildren.
if (process.argv[1] === launcher) {
  let command = "";
  process.stdin.setEncoding("utf8").on("data", chunk => { command += chunk; });
  process.stdin.once("end", () => {
    if (!command) return;
    const shell = spawn(command, { shell: true, windowsHide: true, stdio: ["ignore", "inherit", "inherit"] });
    shell.on("error", error => {
      console.error(error.message);
      process.exitCode = 1;
    });
    shell.on("close", code => { process.exitCode = code ?? 1; });
  });
}

function jobApi() {
  const koffi: typeof import("koffi") = createRequire(import.meta.url)("koffi");
  const kernel = koffi.load("kernel32.dll");
  return {
    create: kernel.func("void * __stdcall CreateJobObjectW(void *, void *)"),
    open: kernel.func("void * __stdcall OpenProcess(uint32_t, int, uint32_t)"),
    assign: kernel.func("int __stdcall AssignProcessToJobObject(void *, void *)"),
    terminate: kernel.func("int __stdcall TerminateJobObject(void *, uint32_t)"),
    close: kernel.func("int __stdcall CloseHandle(void *)"),
  };
}

let api: ReturnType<typeof jobApi> | undefined;
let warnedJobFallback = false;

function warnJobFallback(error: unknown) {
  if (warnedJobFallback) return;
  warnedJobFallback = true;
  const detail = error instanceof Error ? error.message : String(error);
  console.warn(`[flow-server] Windows Job Object 不可用，已降级为标准子进程执行: ${detail}`);
}

// Both launchers wait for input. Never send it if the job couldn't be set up.
export function attachWindowsJob(child: ChildProcess, loadApi: () => ReturnType<typeof jobApi> = () => (api ??= jobApi())): () => boolean {
  if (!child.pid) return () => false; // spawn will emit its error asynchronously
  try {
    const jobs = loadApi();
    const job = jobs.create(null, null);
    if (!job) throw new Error("无法为命令创建独立进程组。");
    let closed = false;
    child.once("close", () => {
      closed = true;
      jobs.close(job);
    });
    const PROCESS_SET_QUOTA = 0x0100;
    const PROCESS_TERMINATE = 0x0001;
    const handle = jobs.open(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, child.pid);
    try {
      if (!handle || !jobs.assign(job, handle)) throw new Error("无法隔离命令进程，未启动命令。");
    } finally {
      if (handle) jobs.close(handle);
    }
    return () => !closed && Boolean(jobs.terminate(job, 1));
  } catch (error) {
    child.kill();
    throw error;
  }
}

export function startWindowsShell(
  cwd: string,
  command: string,
  attach: (child: ChildProcess) => () => boolean = attachWindowsJob,
  env?: NodeJS.ProcessEnv,
) {
  const child = spawn(process.execPath, [launcher], { cwd, env, windowsHide: true, stdio: "pipe" });
  let stop: () => boolean;
  try {
    stop = attach(child);
  } catch (error) {
    // Release builds with missing native FFI or restricted Windows Job limits
    // should degrade to standard shell spawn + killProcessTree instead of crashing.
    warnJobFallback(error);
    child.stdin?.destroy();
    child.kill();
    return undefined;
  }
  if (child.pid) {
    child.stdin.on("error", () => { /* canceled before the launcher read the command */ });
    child.stdin.end(command);
  }
  return { child, stop };
}
