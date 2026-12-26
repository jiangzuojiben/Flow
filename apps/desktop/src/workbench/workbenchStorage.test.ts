import type { AppStateSnapshot } from "@flow/shared";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { defaults, type PromptDraft } from "./desk";
import { draftsAtRisk, saveDrafts, useDraftStatus } from "./promptDrafts";
import { emptyLayout, openTab, removeTab, type DraftTab } from "./tabs";
import { draftOwnersMatch, readWorkbench, recoverEdits, saveWorkbench } from "./workbenchStorage";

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
  expect(saveWorkbench({ prefs: defaults, layouts: {} })).toBe(false);
  await saveDrafts({}, new Set(), defaults, true);
  expect(localStorage.setItem).not.toHaveBeenCalled();
  expect(localStorage.removeItem).not.toHaveBeenCalled();
});

test.each([
  null, "{", "null", JSON.stringify({ state, version: 2 }),
  JSON.stringify({ state: { layouts: state.layouts } }),
  JSON.stringify({ state: { ...state, prefs: { rememberDrafts: true } } }),
  JSON.stringify({ state: { ...state, prefs: { ...prefs, rememberDrafts: false } } }),
  JSON.stringify({ state: { ...state, prefs: { ...prefs, rememberDraftAttachments: null } } }),
  JSON.stringify({ state: { prefs, layouts: {} } }),
  JSON.stringify({ state: { prefs, layouts: { first: { ...layout, groups: [{}] } } } }),
  JSON.stringify({ state: { prefs, layouts: { first: layout, second: layout } } }),
])("a missing, incompatible or incomplete profile cannot authorize cleanup (case %#)", raw => {
  if (raw === null) data.delete(workbench);
  else data.set(workbench, raw);
  expect(readWorkbench(defaults)).toBeUndefined();
  expect(useDraftStatus.getState().readError).toBe(true);
  expect(saveWorkbench(state)).toBe(false);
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
});

test("a failed preference commit prevents opt-out from deleting still-referenced drafts", async () => {
  const original = new Map(data);
  const off = { ...prefs, rememberDrafts: false, rememberDraftAttachments: false };
  vi.mocked(localStorage.setItem).mockImplementationOnce(() => { throw new Error("denied"); });
  expect(saveWorkbench({ ...state, prefs: off })).toBe(false);
  await saveDrafts({}, new Set(), off, true);
  expect(draftsAtRisk()).toBe(true);
  expect(data).toEqual(original);
  expect(saveWorkbench({ ...state, prefs: off })).toBe(true);
  expect(useDraftStatus.getState().preferencesError).toBe(false);
});

test("validate owner and session identities against the first snapshot before reconciling open and closed tabs", () => {
  const saved = readWorkbench(defaults)!;
  const snapshot = {
    worktrees: [{ id: "first" }, { id: "second" }], agentSessions: [{ id: "one", worktreeId: "first" }],
    teamRooms: [], roleBots: [],
  } as unknown as AppStateSnapshot;
  const closed = removeTab(layout, "one");
  expect(draftOwnersMatch({ first: layout }, saved.prompts, snapshot)).toBe(true);
  expect(draftOwnersMatch({ first: closed }, saved.prompts, snapshot)).toBe(true);
  expect(draftOwnersMatch({ second: layout }, saved.prompts, snapshot)).toBe(false);
  expect(draftOwnersMatch({ second: closed }, saved.prompts, snapshot)).toBe(false);
  expect(draftOwnersMatch({ first: layout }, { ...saved.prompts, orphan: draft("新输入") }, snapshot)).toBe(false);
  expect(draftOwnersMatch({ first: layout }, saved.prompts, { ...snapshot, agentSessions: [] })).toBe(false);
  expect(draftOwnersMatch({ first: layout }, {}, { ...snapshot, agentSessions: [] })).toBe(true);
});

test("a room conflict retains both text drafts without moving either into agent chat", () => {
  const layouts = { first: openTab(emptyLayout(), { id: "room", kind: "room" }) };
  const saved = { prefs, layouts, prompts: { room: draft("旧消息") } };
  const result = recoverEdits(saved, layouts, { room: draft("新消息") }, {} as AppStateSnapshot)!;
  expect(result.layouts.first.groups).toEqual(layouts.first.groups);
  expect(result.prompts).toEqual({ room: draft("新消息\n\n旧消息") });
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
