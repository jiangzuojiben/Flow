import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const runtimeVersion: string = createRequire(import.meta.url)("../../package.json").version;
const packed = resolve(import.meta.dirname, "../../../bin");
const built = resolve(import.meta.dirname, "../../../cli/dist");
const bin = existsSync(join(packed, "flow.mjs")) ? packed :
  process.platform === "win32" && existsSync(join(built, "flow.exe")) ? built : resolve(import.meta.dirname, "../../../../bin");
const executable = join(bin, process.platform === "win32" ? existsSync(join(bin, "flow.exe")) ? "flow.exe" : "flow.cmd" : "flow");

interface ProcessLease {
  lock: DatabaseSync;
  members: Set<CliRuntime>;
  primary?: CliRuntime;
}

// Embedded callers may open several server handles on the same SQLite store.
// Hold one lock for this process and advertise only the first ready handle.
const leases = new Map<string, ProcessLease>();

export class CliRuntime {
  readonly id = randomUUID();
  private url?: string;
  private descriptor?: string;
  private readonly key: string;
  private readonly lease: ProcessLease;

  // The desktop and 'flow serve' may race to recover the same work on
  // different ports. A separate OS-backed lock survives neither a crash nor
  // PID reuse, and leaves the state database free for the CLI exit observer.
  constructor(readonly dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.key = realpathSync.native(dataDir);
    const existing = leases.get(this.key);
    if (existing) {
      this.lease = existing;
      existing.members.add(this);
      return;
    }
    const lock = new DatabaseSync(join(dataDir, "runtime.lock"));
    try {
      lock.exec("BEGIN EXCLUSIVE");
    } catch (error) {
      lock.close();
      if ((error as { errcode?: number }).errcode === 5)
        throw Object.assign(new Error("此数据目录已有 Flow 服务，请连接现有实例或指定其他 --data-dir。"), { code: "runtime_running" });
      throw error;
    }
    this.lease = { lock, members: new Set([this]) };
    leases.set(this.key, this.lease);
  }

  /** A port hint, never a token. Readers verify it against /api/health before use. */
  publish(port: number) {
    if (!this.lease.members.has(this)) return;
    this.url = "http://127.0.0.1:" + port;
    if (this.lease.primary && this.lease.primary !== this) return;
    this.lease.primary = this;
    const file = join(this.dataDir, "cli-runtime.json");
    const temp = file + "." + this.id;
    try {
      writeFileSync(temp, JSON.stringify({ port, pid: process.pid, id: this.id }), { flag: "wx", mode: 0o600 });
      renameSync(temp, file);
      this.descriptor = file;
    } catch {
      try { unlinkSync(temp); } catch { /* already moved or no permission */ }
      // Explicit --port remains usable if the directory disallows a new file.
    }
  }

  close() {
    if (!this.lease.members.delete(this)) return;
    try {
      if (this.descriptor && JSON.parse(readFileSync(this.descriptor, "utf8")).id === this.id) unlinkSync(this.descriptor);
    } catch { /* the descriptor was already replaced */ }
    if (this.lease.primary === this) {
      this.lease.primary = undefined;
      const replacement = [...this.lease.members].find(member => member.url);
      if (replacement?.url) replacement.publish(Number(new URL(replacement.url).port));
    }
    if (!this.lease.members.size) {
      leases.delete(this.key);
      this.lease.lock.close();
    }
  }

  environment(env: NodeJS.ProcessEnv, sessionId?: string, worktreeId?: string) {
    if (!this.url) return {};
    const path = Object.keys(env).find(k => k.toUpperCase() === "PATH") ?? "PATH";
    return {
      FLOW_SERVER_URL: this.url, FLOW_RUNTIME_ID: this.id, FLOW_DATA_DIR: this.dataDir,
      ...(worktreeId && { FLOW_WORKTREE_ID: worktreeId }),
      ...(sessionId && { FLOW_SESSION_ID: sessionId }),
      ...(existsSync(executable) && { FLOW_CLI_COMMAND: executable, FLOW_NODE_BINARY: process.execPath,
        [path]: [bin, ...(env[path]?.split(delimiter) ?? []).filter(p => p && p !== bin)].join(delimiter) }),
    };
  }
}
