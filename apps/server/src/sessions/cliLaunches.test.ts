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
  expect(restored.owns(a, "local", 301)).toBe(true); // +1ms Windows NTFS clock jitter clamps to now.
  expect(restored.owns(a, "local", 306)).toBe(false); // Beyond allowed jitter is still rejected.
  expect(restored.owns(a, "local", 400)).toBe(false); // Future creation time.
  // An unbound competitor ending at `now` still fences a +1ms NTFS-jittered file.
  const c = cli("c", 280);
  restored.begin(c, true);
  restored.end(c.activeTerminalId!);
  expect(restored.owns(a, "local", 301)).toBe(false);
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

function chat(id: string, providerId: AgentSessionRecord["providerId"] = "claude", providerSessionId?: string): AgentSessionRecord {
  const session: AgentSessionRecord = {
    ...info, id, projectId: "p", worktreeId: "w", title: id, providerId, surface: "chat",
    policy: "ask", providerSessionId, status: "idle",
  };
  store.insertAgentSession(session);
  return session;
}

it("keeps deleted structured chat transcripts fenced across restart without retaining paths or text", () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(200);
  const a = cli("a", 100);
  writers.launches.begin(a, true);
  const b = chat("b");
  store.insertSessionMessage({
    id: "m1", sessionId: b.id, role: "user", source: "chat", content: "secret-prompt-text",
    toolEvents: [], status: "completed", createdAt: date(200),
  });
  const endTurn = writers.launches.beginTurn(b, "m1");
  expect(writers.launches.owns(a, "fresh-window-1", 220)).toBe(false);
  now.mockReturnValue(230);
  writers.launches.bindTurn("m1", b, "fresh-window-1");
  store.updateAgentSession(b.id, { providerSessionId: "fresh-window-1", transcriptPath: "C:\\private\\fresh-window-1.jsonl" });
  now.mockReturnValue(250);
  endTurn();
  now.mockReturnValue(300);
  writers.launches.end(a.activeTerminalId!);

  // B exists: fenced
  expect(writers.launches.owns(a, "fresh-window-1", 220)).toBe(false);
  // Delete B: session and messages removed, only hashed exclusion claim remains
  store.deleteAgentSession(b.id);
  expect(store.getAgentSession(b.id)).toBeUndefined();
  expect(store.listSessionMessages(b.id)).toEqual([]);
  const claims = store.db.prepare("SELECT * FROM transcript_claims").all();
  expect(claims).toHaveLength(1);
  expect(claims[0].session_id).toBeNull();
  const serialized = JSON.stringify(claims);
  expect(serialized).not.toContain("fresh-window-1");
  expect(serialized).not.toContain("secret-prompt-text");
  expect(serialized).not.toContain("private");

  // Reopen (restart): still fenced regardless of case, while trusted intervals remain usable
  const restored = new CliWriters(store).launches;
  expect(restored.owns(a, "fresh-window-1", 220)).toBe(false);
  expect(restored.owns(a, "FRESH-WINDOW-1", 220)).toBe(false);
  expect(restored.owns(a, "unrelated-before-b", 150)).toBe(true);
  expect(restored.owns(a, "unrelated-after-bind", 231)).toBe(true);
  expect(restored.owns(a, "unrelated-after-end", 260)).toBe(true);
});

it("hashes path-shaped native IDs such as pi so deletion leaves no filesystem path behind", () => {
  const secretPath = "C:\\Users\\alice\\secret-repo\\.pi\\sessions\\conv-99.jsonl";
  const a: AgentSessionRecord = {
    ...info, id: "pi-a", projectId: "p", worktreeId: "w", title: "pi-a", providerId: "pi", surface: "cli",
    policy: "ask", activeTerminalId: "pi-a-tty", cliStartedAt: date(100), status: "idle",
  };
  store.insertAgentSession(a);
  writers.launches.begin(a, true);
  const b = chat("pi-b", "pi", secretPath);
  store.deleteAgentSession(b.id);
  const claims = store.db.prepare("SELECT * FROM transcript_claims").all();
  expect(JSON.stringify(claims)).not.toContain("alice");
  expect(JSON.stringify(claims)).not.toContain("secret-repo");
  expect(JSON.stringify(claims)).not.toContain("conv-99.jsonl");
  expect(new CliWriters(store).launches.owns(a, secretPath, 150)).toBe(false);
  expect(new CliWriters(store).launches.owns(a, secretPath.toUpperCase(), 150)).toBe(false);
  expect(new CliWriters(store).launches.owns(a, "C:\\other\\new.jsonl", 150)).toBe(true);
});

it("keeps an unknown-ID or aborted structured chat turn fenced even after exit, deletion, and restart", () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(200);
  const a = cli("a", 100);
  writers.launches.begin(a, true);
  const b = chat("b");
  const endTurn = writers.launches.beginTurn(b, "m-unknown");
  expect(writers.launches.owns(a, "orphan-file", 210)).toBe(false);
  now.mockReturnValue(250);
  endTurn();
  // B finished/failed with no providerSessionId at all
  expect(writers.launches.owns(a, "orphan-file", 200)).toBe(false);
  expect(writers.launches.owns(a, "orphan-file", 210)).toBe(false);
  expect(writers.launches.owns(a, "orphan-file", 250)).toBe(false);
  store.deleteAgentSession(b.id);
  const restored = new CliWriters(store).launches;
  expect(restored.owns(a, "orphan-file", 210)).toBe(false);
  // Trusted A writing its own file before B started or after B ended is still allowed
  now.mockReturnValue(400);
  expect(restored.owns(a, "trusted-before", 150)).toBe(true);
  expect(restored.owns(a, "trusted-after", 260)).toBe(true);
});

it("backfills claims when upgrading an older database and cleans them up when the worktree is deleted", () => {
  const dir = mkdtempSync(join(tmpdir(), "flow-legacy-claims-"));
  const path = join(dir, "legacy.sqlite");
  let oldStore: FlowSqliteStore | undefined;
  let upgraded: FlowSqliteStore | undefined;
  try {
    oldStore = new FlowSqliteStore(path);
    oldStore.upsertProjectWithMainWorktree(
      { ...info, id: "p", repoPath: "repo", defaultBranch: "main", isGitRepo: false },
      { ...info, id: "w", projectId: "p", path: "repo", branch: "main", baseRef: "", baseCommit: "",
        isMainCheckout: true, status: "ready" },
    );
    const oldWriters = new CliWriters(oldStore);
    const a: AgentSessionRecord = {
      ...info, id: "a", projectId: "p", worktreeId: "w", title: "a", providerId: "claude", surface: "cli",
      policy: "ask", activeTerminalId: "a-tty", cliStartedAt: date(100), status: "idle",
    };
    oldStore.insertAgentSession(a);
    oldWriters.launches.begin(a, true);
    oldStore.insertAgentSession({
      ...info, id: "legacy-bound", projectId: "p", worktreeId: "w", title: "legacy-bound", providerId: "claude",
      surface: "chat", policy: "ask", providerSessionId: "old-chat-id", status: "idle",
    });
    oldStore.insertAgentSession({
      ...info, id: "legacy-unbound", projectId: "p", worktreeId: "w", title: "legacy-unbound", providerId: "claude",
      surface: "chat", policy: "ask", status: "idle", createdAt: date(200), updatedAt: date(260),
    });
    oldStore.insertSessionMessage({
      id: "legacy-msg", sessionId: "legacy-unbound", role: "user", source: "chat", content: "old prompt",
      toolEvents: [], status: "completed", createdAt: date(205),
    });
    // Simulate a pre-fix database where transcript_claims did not exist yet
    oldStore.db.exec("DROP TABLE transcript_claims");
    oldStore.close();
    oldStore = undefined;

    upgraded = new FlowSqliteStore(path);
    const launches = new CliWriters(upgraded).launches;
    upgraded.deleteAgentSession("legacy-bound");
    upgraded.deleteAgentSession("legacy-unbound");
    expect(launches.owns(a, "old-chat-id", 150)).toBe(false);
    expect(launches.owns(a, "OLD-CHAT-ID", 150)).toBe(false);
    expect(launches.owns(a, "legacy-orphan", 230)).toBe(false);
    expect(launches.owns(a, "fresh-after-legacy", 300)).toBe(true);

    // Deleting the worktree cascades and removes all claims for that worktree
    upgraded.deleteWorktree("w");
    expect(upgraded.db.prepare("SELECT count(*) AS n FROM transcript_claims").get()?.n).toBe(0);
  } finally {
    oldStore?.close();
    upgraded?.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 6 });
  }
});

it.runIf(process.platform === "win32")("reaps a crashed peer's open turn claim without unblocking files born before crash", () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(200);
  const a = cli("a", 100);
  writers.launches.begin(a, true);
  const b = chat("b");
  writers.launches.beginTurn(b, "crashed-turn");
  store.db.prepare("UPDATE transcript_claims SET owner_pid = 999999, owner_started = '100' WHERE id = ?")
    .run("turn/crashed-turn");
  const exited = vi.spyOn(processes, "hasExited").mockReturnValue(false);
  now.mockReturnValue(400);
  // While the peer runtime is still alive, any file >= 200 stays fenced
  expect(writers.launches.owns(a, "later-file", 350)).toBe(false);
  // Once the peer runtime has genuinely exited, the open interval closes at now (400)
  exited.mockReturnValue(true);
  expect(writers.launches.owns(a, "pre-crash-file", 250)).toBe(false);
  expect(writers.launches.owns(a, "at-recovery-boundary", 400)).toBe(false);
  now.mockReturnValue(500);
  expect(writers.launches.owns(a, "post-crash-file", 450)).toBe(true);
});
