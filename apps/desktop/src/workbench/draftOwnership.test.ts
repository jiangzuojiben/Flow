import type { AppStateSnapshot, DomainEventRecord } from "@flow/shared";
import { expect, test } from "vitest";
import { ownersOf } from "./draftCommit";
import { draftTargets, retainedTabs, separateConflicts, separateDrafts, withHeldDrafts, withoutRemoved } from "./draftOwnership";
import { emptyLayout, getChat, openTab, removeTab, type Tab } from "./tabs";

const session = { kind: "session", id: "chat" } as const;
const room = { kind: "room", id: "room" } as const;
const bot = { kind: "draft", id: "draft:bot", botId: "bot", policy: "plan_readonly", providerId: "mock" } as const;
const local = { ...bot, id: "draft:local", botId: undefined };
const tabs: Tab[] = [session, room, bot, local];
const first = tabs.reduce((layout, tab) => openTab(layout, tab), emptyLayout());
const layouts = { first, second: openTab(emptyLayout(), { kind: "session", id: "other" }) };
const prompts = Object.fromEntries([...retainedTabs(layouts)].map(id =>
  [id, { text: id, attachments: [{ name: "same.txt", text: "附件" + id }] }]));
const snapshot = {
  projects: [{ id: "a" }, { id: "b" }],
  worktrees: [{ id: "first", projectId: "a" }, { id: "second", projectId: "b" }],
  agentSessions: [{ id: "chat", worktreeId: "first", projectId: "a" }, { id: "other", worktreeId: "second", projectId: "b" }],
  teamRooms: [{ id: "room", worktreeId: "first", projectId: "a" }],
  roleBots: [{ id: "bot" }],
  recentEvents: [],
} as unknown as AppStateSnapshot;
function event(type: string, entityId: string, payload = {}) {
  return { type, entityId, payload, seq: 1, id: "event", createdAt: "" };
}

test.each([
  [session, { agentSessions: snapshot.agentSessions.slice(1) }, event("session.deleted", "chat", { sessionId: "chat" })],
  [room, { teamRooms: [] }, event("team.room.deleted", "room", { roomId: "room" })],
  [bot, { roleBots: [] }, event("bot.deleted", "bot", { botId: "bot" })],
] satisfies [Tab, Partial<AppStateSnapshot>, DomainEventRecord][])("isolate an unavailable tab until confirmed deletion (%#)", (tab, absent, deleted) => {
  const original = { ...layouts, first: removeTab(first, tab.id) };
  const partial = { ...snapshot, ...absent };
  const split = separateDrafts(original, prompts, draftTargets(partial));
  expect([...split.held.keys()]).toEqual([tab.id]);
  expect(split.prompts[tab.id]).toBeUndefined();
  expect(split.prompts.other).toBe(prompts.other);
  expect(retainedTabs(split.layouts)).not.toContain(tab.id);
  const all = withHeldDrafts(split.layouts, split.prompts, split.held);
  const restored = separateDrafts(all.layouts, all.prompts, draftTargets(snapshot));
  expect(restored.held.size).toBe(0);
  expect(restored.prompts).toEqual(prompts);
  expect(restored.layouts.first.closed).toEqual([tab]);
  const mismatch = draftTargets({ ...partial, recentEvents: [{ ...deleted, payload: { sessionId: "other", roomId: "other", botId: "other" } }] });
  expect(separateDrafts(original, prompts, mismatch).held.get(tab.id)?.prompt).toBe(prompts[tab.id]);
  const removed = draftTargets({ ...partial, recentEvents: [deleted] });
  const after = separateDrafts(original, prompts, removed);
  expect(after.held.size).toBe(0);
  expect(after.prompts).toEqual(split.prompts);
  expect(retainedTabs(withoutRemoved(original, removed))).not.toContain(tab.id);
  expect(withoutRemoved(original, draftTargets({ ...snapshot, recentEvents: [deleted] }))).toEqual(original);
});

test("an old project deletion with no worktree proof cannot transfer or discard a same-name project's drafts", () => {
  const partial = {
    ...snapshot, projects: [snapshot.projects[1], { ...snapshot.projects[0], id: "new", name: "A" }],
    worktrees: [snapshot.worktrees[1], { ...snapshot.worktrees[0], id: "new-wt", projectId: "new", name: "first" }],
    agentSessions: snapshot.agentSessions.slice(1), teamRooms: [],
    recentEvents: [event("project.removed", "a", { projectId: "a" })],
  };
  const split = separateDrafts(layouts, prompts, draftTargets(partial));
  expect(split.held.size).toBe(4);
  expect(split.prompts).toEqual({ other: prompts.other });
  const live = { second: split.layouts.second, "new-wt": openTab(emptyLayout(), { ...local, id: "draft:new" }) };
  const all = withHeldDrafts(live, split.prompts, split.held);
  expect(ownersOf(all.layouts, new Set(Object.keys(prompts)))).toEqual(ownersOf(layouts, new Set(Object.keys(prompts))));
  expect(separateDrafts(all.layouts, all.prompts, draftTargets(snapshot)).prompts).toEqual(prompts);
  for (const proof of [event("project.removed", "a", { projectId: "a", worktreeIds: ["first"] }),
    event("worktree.removed", "first", { worktreeId: "first" })]) {
    const removed = draftTargets({ ...partial, recentEvents: [proof] });
    expect(withoutRemoved(layouts, removed)).toEqual({ second: layouts.second });
    expect(separateDrafts(all.layouts, all.prompts, removed).held.size).toBe(0);
    expect(withoutRemoved(layouts, draftTargets({ ...snapshot, recentEvents: [proof] }))).toEqual(layouts);
  }
});

test("reactivation replaces only an untouched welcome tab and keeps a new local edit focused", () => {
  const source = { first: openTab(emptyLayout(), session) };
  const split = separateDrafts(source, { chat: prompts.chat }, draftTargets({ ...snapshot, agentSessions: [] }));
  const welcome = openTab(emptyLayout(), { ...local, placeholder: true });
  const restored = withHeldDrafts({ first: welcome }, {}, split.held);
  expect(restored.layouts.first.groups).toEqual(source.first.groups);
  const edited = withHeldDrafts({ first: welcome }, { [local.id]: prompts[local.id] }, split.held);
  expect(edited.layouts.first.groups[0].active).toBe(local.id);
  expect(edited.prompts).toEqual({ [local.id]: prompts[local.id], chat: prompts.chat });
});

test("a session under another worktree cannot consume, duplicate or overwrite the original prompt", () => {
  const moved = { ...snapshot, agentSessions: [{ ...snapshot.agentSessions[0], worktreeId: "second", projectId: "b" }, snapshot.agentSessions[1]] };
  const split = separateDrafts(layouts, prompts, draftTargets(moved));
  expect([...split.held.keys()]).toEqual([session.id]);
  expect(split.prompts.chat).toBeUndefined();
  const live = { ...split.layouts, second: openTab(split.layouts.second, session) };
  const all = withHeldDrafts(live, split.prompts, split.held);
  expect(ownersOf(all.layouts, new Set([session.id]))).toEqual({ chat: { worktreeId: "first", kind: "session" } });
  expect(all.prompts.chat).toBe(prompts.chat);
  expect(separateDrafts(all.layouts, all.prompts, draftTargets(snapshot)).prompts.chat).toBe(prompts.chat);
});

test.each([session, room])("a read retry separates temporary input from a conflicting $kind", tab => {
  const split = separateDrafts(layouts, prompts, draftTargets({ ...snapshot, agentSessions: [], teamRooms: [] }));
  const live = { second: openTab(emptyLayout(), tab) };
  const typed = { text: "临时输入", attachments: [] };
  const detached = separateConflicts(live, { [tab.id]: typed }, split.held, "mock");
  const note = detached.layouts.second.groups[0].tabs[0];
  expect(note).toMatchObject({ kind: "draft", recoveryOnly: true, policy: "plan_readonly" });
  expect(note.id).not.toBe(tab.id);
  expect(getChat(note, snapshot)).toBeUndefined();
  expect(detached.prompts).toEqual({ [note.id]: typed });
  expect(split.held.get(tab.id)?.prompt).toBe(prompts[tab.id]);
});
