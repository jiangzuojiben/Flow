import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentSessionRecord } from "@flow/shared";
import { FlowSqliteStore } from "../db/sqliteStore.js";
import { CliWriters } from "../pty/cliWriters.js";
import * as jobs from "../pty/cmdJob.js";
import * as processes from "../pty/terminalProcesses.js";

let store: FlowSqliteStore;
let writers: CliWriters;
const date = (time: number) => new Date(time).toISOString();
const info = { name: "offline", createdAt: date(1), updatedAt: date(1) };

beforeEach(() => {
  store = new FlowSqliteStore(":memory:");
  store.upsertProjectWithMainWorktree(
    { ...info, id: "p", repoPath: "repo", defaultBranch: "main", isGitRepo: false },
    { ...info, id: "w", projectId: "p", path: "repo", branch: "main", baseRef: "", baseCommit: "",
      isMainCheckout: true, status: "ready" },
  );
  writers = new CliWriters(store);
});
afterEach(() => {
  vi.restoreAllMocks();
  store.close();
});

function cli(id: string, start: number, providerSessionId?: string): AgentSessionRecord {
  const session: AgentSessionRecord = {
    ...info, id, projectId: "p", worktreeId: "w", title: id, providerId: "claude", surface: "cli",
    policy: "ask", activeTerminalId: id + "-tty", cliStartedAt: date(start), providerSessionId, status: "idle",
  };
  store.insertAgentSession(session);
  return session;
}

it("does not assign a transcript born during overlapping launches, even after binding, exit and removal", () => {
  const launches = writers.launches;
  const a = cli("a", 100);
  launches.begin(a, true);
  for (const birth of [0, NaN, 99, 100, 100.5]) expect(launches.owns(a, "local", birth)).toBe(false);
  const b = cli("b", 200);
  launches.begin(b, true);
  expect(launches.owns(a, "local", 199)).toBe(true);
  expect(launches.owns(a, "local", 200)).toBe(false);
  expect(launches.owns(b, "local", 225)).toBe(false);
  const now = vi.spyOn(Date, "now").mockReturnValue(250);
  writers.bind({ ...b, providerSessionId: "another" });
  now.mockReturnValue(300);
  launches.end(b.activeTerminalId!);
  store.db.prepare("DELETE FROM agent_sessions WHERE id = ?").run(b.id);
  const restored = new CliWriters(store).launches;
  expect(restored.owns(a, "local", 225)).toBe(false);
  expect(restored.owns(a, "local", 250)).toBe(false);
  expect(restored.owns(a, "local", 251)).toBe(true);
  expect(restored.owns(a, "local", 400)).toBe(false); // Future creation time.
  now.mockReturnValue(450);
  expect(restored.owns(a, "ANOTHER", 400)).toBe(false);
});

it("cannot take a running chat's first file before its provider ID arrives", () => {
  const a = cli("a", 100), b = cli("b", 150);
  writers.launches.begin(a, true);
  store.updateAgentSession(b.id, { surface: "chat", activeTerminalId: undefined, status: "running" });
  expect(writers.launches.owns(a, "late", 200)).toBe(false);
  store.updateAgentSession(b.id, { status: "idle", providerSessionId: "LATE" });
  expect(writers.launches.owns(a, "late", 200)).toBe(false);
  expect(writers.launches.owns(a, "unrelated", 200)).toBe(true);
});

it("does not extend an exited launch's claim to a late file, even when there is only one candidate", () => {
  const a = cli("a", 100);
  writers.launches.begin(a, true);
  vi.spyOn(Date, "now").mockReturnValue(200);
  writers.launches.end(a.activeTerminalId!);
  const restored = new CliWriters(store).launches;
  expect(restored.owns(a, "only", 199)).toBe(true);
  expect(restored.owns(a, "only", 200)).toBe(false);
  expect(restored.owns(a, "only", 201)).toBe(false);
});

it("keeps a legacy PID-only observation fenced without inventing a launch or exit time", () => {
  const a = cli("a", 100);
  store.db.prepare("INSERT INTO cli_writers VALUES (?, ?, ?, NULL, ?, ?)")
    .run(a.activeTerminalId!, a.id, a.providerId, 123, "100");
  const restored = new CliWriters(store);
  expect(restored.launches.owns(a, "late", 150)).toBe(false);
  restored.bind({ ...a, providerSessionId: "late" });
  expect(restored.launches.pending({ ...a, id: "alias", providerSessionId: "LATE" })).toBe(true);
  expect(store.db.prepare("SELECT native_id FROM cli_writers").get()?.native_id).toBe("late");
});

it("requires a continuous observer and an empty job before allowing an alias to resume", () => {
  const a = cli("a", 100, "local");
  const alias = { ...a, id: "alias", providerSessionId: "LOCAL" };
  const launches = writers.launches;
  launches.begin(a, true);
  expect(launches.pending(alias)).toBe(true);
  store.db.prepare("UPDATE cli_launches SET observer_pid = 123, observer_started = '100'").run();
  const observe = vi.spyOn(jobs, "observeCmdJob").mockReturnValue(undefined);
  const started = vi.spyOn(processes, "terminalStart").mockReturnValue("200");
  expect(launches.pending(alias)).toBe(true);
  const job = { members: vi.fn(), empty: vi.fn(() => true), release: vi.fn() };
  observe.mockReturnValue(job);
  expect(launches.pending(alias)).toBe(true); // Reused observer PID.
  started.mockReturnValue("100");
  job.empty.mockReturnValueOnce(false);
  expect(launches.pending(alias)).toBe(true);
  expect(launches.pending(alias)).toBe(false);
  expect(job.release).toHaveBeenCalledTimes(3);
  expect(launches.pending(a)).toBe(false);
});

it.runIf(process.platform === "win32")("finishes a drained job in the closing runtime before releasing its database", async () => {
  const session = cli(randomUUID(), 100, "local");
  const id = session.activeTerminalId!;
  writers.launches.begin(session, true);
  const dir = mkdtempSync(join(tmpdir(), "flow-drained-"));
  const path = join(dir, "runtime.sqlite");
  const job = jobs.createCmdJob(id);
  let runtime: FlowSqliteStore | undefined;
  try {
    store.db.prepare("VACUUM INTO ?").run(path);
    runtime = new FlowSqliteStore(path);
    const module = new URL("../pty/cmdJob.ts", import.meta.url).href;
    // A real group, no remaining members by the time the observer starts.
    execFileSync(process.execPath, ["--input-type=module", "-e",
      `import { trackCmdLaunch } from ${JSON.stringify(module)}; trackCmdLaunch(${JSON.stringify(id)})`],
      { windowsHide: true });
    expect(job?.empty()).toBe(true);
    await new CliWriters(runtime).launches.handoff([id]);
    const row = runtime.db.prepare("SELECT ended_at, observer_pid FROM cli_launches WHERE terminal_id = ?").get(id);
    expect(row).toMatchObject({ ended_at: expect.any(Number), observer_pid: null });
  } finally {
    job?.release();
    runtime?.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 6 });
  }
});
