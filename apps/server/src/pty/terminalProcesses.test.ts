import { describe, expect, it } from "vitest";
import { treeFromSnapshot, type TerminalProcess } from "./terminalProcesses.js";

// FILETIME values one tick apart alias if rounded to JavaScript numbers.
const base = 130_000_000_000_000_000n;
const captured = base + 100n;
const row = (pid: number, parent: number, tick: number): TerminalProcess => ({
  pid, parent, name: "node", started: String(base + BigInt(tick)),
});
const shell = row(10, 1, 10);
const agent = row(20, 10, 20);
const child = row(30, 20, 30);
const tree = (...rows: TerminalProcess[]) => treeFromSnapshot(shell.pid, rows, captured);

describe("terminal process ownership", () => {
  it("ignores an older child of a previous shell with the same PID, even in an idle terminal", () => {
    const stale = row(40, shell.pid, 9);
    const later = row(50, stale.pid, 60);
    expect(tree(shell, stale, later)).toEqual([shell]);
    expect(tree(later, agent, stale, shell)).toEqual([shell, agent]);
  });

  it("checks each generation against its own parent with full FILETIME precision", () => {
    const older = row(40, agent.pid, 19);
    const hidden = row(50, older.pid, 80);
    const grandchild = row(60, child.pid, 31);
    expect(Number(older.started)).toBe(Number(agent.started));
    expect(tree(older, hidden, grandchild, agent, shell, child)).toEqual([shell, agent, child, grandchild]);
  });

  it("does not return the same old leaf for two different children of a reused cmd PID", () => {
    const stale = row(99, agent.pid, 1);
    const replacement = row(40, agent.pid, 50);
    expect(tree(shell, agent, child, stale)?.at(-1)).toEqual(child);
    expect(tree(shell, agent, replacement, stale)?.at(-1)).toEqual(replacement);
  });

  it.each(["", "0", "-1", "2.5", "invalid", String(captured + 1n)])("rejects untrusted identity %j", started => {
    expect(tree({ ...shell, started }, agent)).toBeUndefined();
    expect(tree(shell, agent, { ...child, started })).toBeUndefined();
  });

  it("rejects duplicate PIDs, cycles, ambiguous birth order and missing identity", () => {
    expect(tree(shell, { ...shell, parent: 5 }, agent)).toBeUndefined();
    expect(tree(shell, agent, { ...agent, parent: 5 })).toBeUndefined();
    expect(tree(shell, agent, { ...agent, started: String(base + 40n) })).toBeUndefined();
    expect(tree({ ...shell, parent: agent.pid }, agent)).toBeUndefined();
    expect(tree(shell, { ...agent, started: shell.started })).toBeUndefined();
    expect(treeFromSnapshot(shell.pid, [shell, agent], captured, r => r === agent ? undefined : r.started))
      .toBeUndefined();
    expect(tree(agent, child)).toBeUndefined();
  });

  it("allows second-granularity ps timestamps and keeps ordering deterministic", () => {
    const started = "Tue Dec 29 21:08:40 2026";
    const first = { ...agent, started };
    const second = { ...agent, pid: 21, started };
    const root = { ...shell, started };
    expect(treeFromSnapshot(root.pid, [root, second, first])).toEqual([root, first, second]);
  });

  it("does not probe descendants of a stale branch or unrelated processes", () => {
    const stale = row(40, shell.pid, 1);
    const read: number[] = [];
    const rows = [shell, agent, stale, row(50, stale.pid, 36), row(60, 1, 12)];
    expect(treeFromSnapshot(shell.pid, rows, captured, r => { read.push(r.pid); return r.started; }))
      .toEqual([shell, agent]);
    expect(read).toEqual([shell.pid, agent.pid, stale.pid]);
  });
});
