import type { AppStateSnapshot } from "@flow/shared";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { defaults, type PromptDraft } from "./desk";
import { draftsAtRisk, saveDrafts, useDraftStatus } from "./promptDrafts";
import { emptyLayout, openTab, removeTab, type DraftTab } from "./tabs";
import { draftOwnersMatch, readWorkbench, recoverEdits } from "./workbenchStorage";
import { prepareDraftCommit } from "./draftCommit";

const workbench = "flow.workbench.v1";
const text = "flow.prompt-text.v1";
const index = "flow.prompt-attachments.v1";
const prefs = { ...defaults, rememberDraftAttachments: true };
const layout = openTab(emptyLayout(), { id: "one", kind: "session" });
const state = { prefs, layouts: { first: layout } };
const data = new Map<string, string>();
const draft = (text: string): PromptDraft => ({ text, attachments: [] });

beforeEach(() => {
  data.clear();
  data.set(workbench, JSON.stringify({ state, version: 0 }));
  data.set(text, JSON.stringify({ one: "旧内容" }));
  data.set(index, JSON.stringify({ one: [{ key: "file", name: "a.txt", length: 2 }] }));
  useDraftStatus.setState(useDraftStatus.getInitialState());
  vi.stubGlobal("window", {});
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: vi.fn((key: string, value: string) => data.set(key, value)),
    removeItem: vi.fn((key: string) => data.delete(key)),
  });
  prepareDraftCommit({
    workbench: data.get(workbench)!, text: data.get(text)!, index: data.get(index)!,
    owners: { one: { worktreeId: "first", kind: "session" } },
  }).publish();
  vi.clearAllMocks();
});

afterEach(() => { vi.unstubAllGlobals(); });

test.each([workbench, text, index])("a failed %s read blocks every write until recovery is installed", async key => {
  const get = localStorage.getItem;
  const spy = vi.spyOn(localStorage, "getItem").mockImplementation(name => {
    if (name === key) throw new DOMException("blocked", "SecurityError");
    return get(name);
  });
  expect(readWorkbench(defaults)).toBeUndefined();
  expect(draftsAtRisk()).toBe(true);
  spy.mockRestore();
  const restored = readWorkbench(defaults)!;
  expect(restored.prefs.rememberDraftAttachments).toBe(true);
  expect(restored.prompts.one.text).toBe("旧内容");
  expect(restored.prompts.one.attachments[0].name).toBe("a.txt");
  await saveDrafts({}, new Set(), { prefs: defaults, layouts: {} }, true);
  expect(localStorage.setItem).not.toHaveBeenCalled();
  expect(localStorage.removeItem).not.toHaveBeenCalled();
});

test.each([
  null, "{", "null", JSON.stringify({ state, version: 2 }),
  JSON.stringify({ state: { layouts: state.layouts } }),
  JSON.stringify({ state: { ...state, prefs: { rememberDrafts: true } } }),
  JSON.stringify({ state: { ...state, prefs: { ...prefs, rememberDrafts: false } } }),
  JSON.stringify({ state: { ...state, prefs: { ...prefs, rememberDraftAttachments: false } } }),
  JSON.stringify({ state: { ...state, prefs: { ...prefs, rememberDraftAttachments: null } } }),
  JSON.stringify({ state: { ...state, prefs: { ...prefs, workspaceView: null } } }),
  JSON.stringify({ state: { ...state, prefs: { ...prefs, shortcuts: null } } }),
  JSON.stringify({ state: { prefs, layouts: {} } }),
  JSON.stringify({ state: { prefs, layouts: { first: { ...layout, groups: [{}] } } } }),
  JSON.stringify({ state: { prefs, layouts: { first: layout, second: layout } } }),
])("a missing, incompatible or incomplete profile cannot authorize cleanup (case %#)", async raw => {
  data.delete("flow.draft-checkpoint.v1");
  if (raw === null) data.delete(workbench);
  else data.set(workbench, raw);
  expect(readWorkbench(defaults)).toBeUndefined();
  expect(useDraftStatus.getState().readError).toBe(true);
  await saveDrafts({}, new Set(), state, true);
  expect(localStorage.setItem).not.toHaveBeenCalled();
});

test("an empty profile and legacy text in a closed tab can both start normally", () => {
  data.clear();
  expect(readWorkbench(defaults)).toEqual({ prefs: defaults, layouts: {}, prompts: {} });
  const closed = removeTab(layout, "one");
  data.set(workbench, JSON.stringify({ state: { prefs: { rememberDrafts: true }, layouts: { first: closed } } }));
  data.set(text, JSON.stringify({ one: "旧内容" }));
  expect(readWorkbench(defaults)).toEqual({ prefs: defaults, layouts: { first: closed }, prompts: { one: draft("旧内容") } });
  expect(draftsAtRisk()).toBe(false);
  data.set(workbench, JSON.stringify({
    state: {
      prefs: {
        rememberDrafts: true,
        workspaceView: { projectIds: ["a", 1, "a"], sortBy: "recent", status: "old" },
        shortcuts: { search: "Ctrl+KeyP", openFile: "Ctrl+KeyK", wrap: null, bogus: "Ctrl+KeyZ" },
      },
      layouts: { first: closed },
    },
  }));
  const migrated = readWorkbench(defaults);
  expect(migrated?.prefs.workspaceView).toEqual({
    ...defaults.workspaceView, projectIds: ["a"], sortBy: "recent",
  });
  expect(migrated?.prefs.shortcuts).toEqual({ search: "Ctrl+KeyP", openFile: "Ctrl+KeyK", wrap: null });
});

test("restores only well-formed reminder and board preferences without copying query text", () => {
  data.clear();
  const until = Date.now() + 3_600_000;
  data.set(workbench, JSON.stringify({ state: { prefs: {
    rememberDrafts: true, hiddenProjectIds: ["p", "p", 1], followUp: ["wa", null],
    mutedUntil: { wa: until, wb: "never", wc: -1 },
    savedBoard: { project: "p", filter: "running", query: "private" },
  }, layouts: {} } }));
  const saved = readWorkbench(defaults)!.prefs;
  expect(saved.hiddenProjectIds).toEqual(["p"]);
  expect(saved.followUp).toEqual(["wa"]);
  expect(saved.mutedUntil).toEqual({ wa: until });
  expect(saved.savedBoard).toEqual({ project: "p", filter: "running" });
});

test.each(["decision", "approval", "question"])("restores the %s request filter across all saved views", status => {
  data.clear();
  data.set(workbench, JSON.stringify({ state: { prefs: {
    rememberDrafts: true, activityStatusFilter: status, workspaceView: { status },
    savedBoard: { project: "p", filter: status, query: "private" },
  }, layouts: {} } }));
  const saved = readWorkbench(defaults)!.prefs;
  expect(saved.activityStatusFilter).toBe(status);
  expect(saved.workspaceView.status).toBe(status);
  expect(saved.savedBoard).toEqual({ project: "p", filter: status });
});

test("a local tab requires independent ownership even when both copies of the layout have the same mapping", () => {
  const local = openTab(emptyLayout(), { id: "one", kind: "draft", providerId: "mock", policy: "plan_readonly" });
  const moved = JSON.stringify({ state: { prefs, layouts: { second: local } }, version: 0 });
  const checkpoint = JSON.parse(data.get("flow.draft-checkpoint.v1")!);
  checkpoint.snapshot.workbench = moved;
  checkpoint.snapshot.owners.one = { worktreeId: "first", kind: "draft" };
  data.set(workbench, moved);
  data.set("flow.draft-checkpoint.v1", JSON.stringify(checkpoint));
  expect(readWorkbench(defaults)).toBeUndefined();
  expect(useDraftStatus.getState().readError).toBe(true);
  expect(useDraftStatus.getState().legacy).toBe(false);
  expect(localStorage.setItem).not.toHaveBeenCalled();
  data.delete("flow.draft-checkpoint.v1");
  expect(readWorkbench(defaults)).toBeUndefined();
  expect(useDraftStatus.getState().legacy).toBe(true);
  expect(readWorkbench(defaults, true)?.legacy).toBeTruthy();
  expect(localStorage.removeItem).not.toHaveBeenCalled();
});

test("a failed preference commit prevents opt-out from deleting still-referenced drafts", async () => {
  const original = new Map(data);
  const off = { ...prefs, rememberDrafts: false, rememberDraftAttachments: false };
  vi.mocked(localStorage.setItem).mockImplementationOnce(() => { throw new Error("denied"); });
  await saveDrafts({}, new Set(), { ...state, prefs: off }, true);
  expect(draftsAtRisk()).toBe(true);
  expect(data).toEqual(original);
  await saveDrafts({}, new Set(), { ...state, prefs: off }, true);
  expect(useDraftStatus.getState().preferencesError).toBe(false);
  expect([...data.keys()]).toEqual([workbench]);
});

test("validate owner and session identities against the first snapshot before reconciling open and closed tabs", () => {
  const saved = readWorkbench(defaults)!;
  const snapshot = {
    projects: [{ id: "project" }], worktrees: [{ id: "first", projectId: "project" }, { id: "second", projectId: "project" }],
    agentSessions: [{ id: "one", worktreeId: "first", projectId: "project" }],
    teamRooms: [], roleBots: [],
  } as unknown as AppStateSnapshot;
  const closed = removeTab(layout, "one");
  expect(draftOwnersMatch({ first: layout }, saved.prompts, snapshot)).toBe(true);
  expect(draftOwnersMatch({ first: closed }, saved.prompts, snapshot)).toBe(true);
  expect(draftOwnersMatch({ first: { ...layout, floating: { id: "one", visible: false } } }, saved.prompts, snapshot)).toBe(false);
  expect(draftOwnersMatch({ second: layout }, saved.prompts, snapshot)).toBe(false);
  expect(draftOwnersMatch({ second: closed }, saved.prompts, snapshot)).toBe(false);
  expect(draftOwnersMatch({ first: layout }, { ...saved.prompts, orphan: draft("新输入") }, snapshot)).toBe(false);
  expect(draftOwnersMatch({ first: layout }, saved.prompts, { ...snapshot, agentSessions: [] })).toBe(false);
  expect(draftOwnersMatch({ first: layout }, {}, { ...snapshot, agentSessions: [] })).toBe(true);
});

test("a room conflict retains both text drafts without moving either into agent chat", () => {
  const layouts = { first: openTab(emptyLayout(), { id: "room", kind: "room" }) };
  const old = { kind: "session" as const, projectId: "project", worktreeId: "first",
    conversationId: "source", messageId: "old", revision: "v1", from: 0, length: 1 };
  const next = { ...old, messageId: "new" };
  const saved = { prefs, layouts, prompts: { room: { ...draft("旧消息"), handoffs: [old] } } };
  const result = recoverEdits(saved, layouts, { room: { ...draft("新消息"), handoffs: [next] } }, {} as AppStateSnapshot)!;
  expect(result.layouts.first.groups).toEqual(layouts.first.groups);
  expect(result.prompts).toEqual({ room: { ...draft("新消息\n\n旧消息"), handoffs: [next, old] } });
});

test("retry keeps new input in its workspace and does not carry full access into a recovered draft", () => {
  const saved = readWorkbench(defaults)!;
  const local: DraftTab = { id: "draft:new", kind: "draft", providerId: "mock", policy: "plan_readonly" };
  const typed = { one: draft("新内容"), [local.id]: draft("另一个工作区") };
  const live = { first: layout, second: openTab(emptyLayout(), local) };
  const snapshot = { agentSessions: [{ id: "one", providerId: "codex", policy: "full-access" }] } as AppStateSnapshot;
  const restored = recoverEdits(saved, live, typed, snapshot)!;
  expect(restored.prompts.one).toBe(typed.one);
  expect(restored.prompts[local.id]).toBe(typed[local.id]);
  expect(restored.layouts.second.groups[0].tabs).toEqual([local]);
  const group = restored.layouts.first.groups[0];
  expect(group.active).toBe("one");
  expect(group.tabs).toHaveLength(2);
  expect(group.tabs[1]).toMatchObject({ kind: "draft", providerId: "codex", policy: "plan_readonly" });
  expect(restored.prompts[group.tabs[1].id]).toBe(saved.prompts.one);
  expect(recoverEdits(saved, { second: layout }, typed, snapshot)).toBeUndefined();
});
