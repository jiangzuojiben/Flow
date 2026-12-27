import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { prepareDraftCommit, readDraftSnapshot, type DraftSnapshot } from "./draftCommit";

const checkpoint = "flow.draft-checkpoint.v1";
const workbench = "flow.workbench.v1";
const text = "flow.prompt-text.v1";
const index = "flow.prompt-attachments.v1";
const previous = {
  workbench: "layout-1", text: '{"A":"原文"}', index: '{"A":[{"key":"png"}]}',
  owners: { A: { worktreeId: "first", kind: "session" } },
} satisfies DraftSnapshot;
const next = {
  workbench: "layout-2", text: '{"A":"新输入","B":"原文"}', index: '{"B":[{"key":"png"}]}',
  owners: { A: { worktreeId: "first", kind: "session" }, B: { worktreeId: "first", kind: "draft" } },
} satisfies DraftSnapshot;
const data = new Map<string, string>();

beforeEach(() => {
  data.clear();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  });
  prepareDraftCommit(previous).publish();
});
afterEach(() => { vi.unstubAllGlobals(); });

test.each([
  ["journal", 0], ["layout", 1], ["body", 2], ["index", 3], ["publication", 4],
] as const)("interrupt at %s and deny all subsequent writes, including rollback", (_, at) => {
  const set = localStorage.setItem;
  let writes = 0;
  const refuse = () => { throw new DOMException("full", "QuotaExceededError"); };
  const blocked = vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
    if (writes++ >= at) refuse();
    set(key, value);
  });
  const cannotRemove = vi.spyOn(localStorage, "removeItem").mockImplementation(refuse);
  expect(() => prepareDraftCommit(next).publish()).toThrow();
  // Startup gets only the durable records. Even a failure after the final
  // mirror write must recover the old owners, text and file references.
  expect(readDraftSnapshot()).toEqual({ snapshot: previous, interrupted: at > 0 });
  expect(writes).toBe(at + 1);
  expect(cannotRemove).not.toHaveBeenCalled();
  blocked.mockRestore();
  cannotRemove.mockRestore();
  prepareDraftCommit(next).publish();
  expect(readDraftSnapshot()).toEqual({ snapshot: next, interrupted: false });
});

test("a crash after staging and a superseded publication cannot expose a partial or stale version", () => {
  const incomplete = prepareDraftCommit(next);
  expect(readDraftSnapshot().snapshot).toEqual(previous);
  const latest = { ...next, text: '{"A":"后来输入","B":"原文"}' };
  const completed = prepareDraftCommit(latest);
  completed.publish();
  expect(() => incomplete.publish()).toThrow();
  expect(incomplete.ownsFiles()).toBe(false);
  expect(completed.ownsFiles()).toBe(true);
  expect(readDraftSnapshot().snapshot).toEqual(latest);
});

test.each([workbench, text, index, checkpoint])("unexpected change to %s cannot be mixed into a committed version", key => {
  const active = prepareDraftCommit(previous);
  active.publish();
  data.set(key, "{}");
  expect(active.ownsFiles()).toBe(false);
  expect(() => readDraftSnapshot()).toThrow();
});

test("opt-out only releases old copies after its final removal commits", () => {
  const remove = localStorage.removeItem;
  const refusal = vi.spyOn(localStorage, "removeItem").mockImplementation(key => {
    if (key === checkpoint) throw new Error("read-only");
    remove(key);
  });
  const off = { workbench: "disabled", text: null, index: null, owners: {} };
  const pending = prepareDraftCommit(off);
  expect(() => pending.publish()).toThrow();
  expect(pending.ownsFiles()).toBe(false);
  expect(readDraftSnapshot().snapshot).toEqual(previous);
  refusal.mockRestore();
  const retry = prepareDraftCommit(off);
  retry.publish();
  expect(retry.ownsFiles()).toBe(true);
  expect([...data]).toEqual([[workbench, "disabled"]]);
});
