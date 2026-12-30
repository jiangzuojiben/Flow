import { describe, expect, it } from "vitest";
import { formatReply, type AppStateSnapshot, type SessionMessageRecord, type TeamRoomMessageRecord } from "@flow/shared";
import type { PromptDraft } from "./desk";
import { filterHandoffTargets, handoffContext, handoffLayout, handoffTargets, prepareHandoff } from "./handoff";
import { assignQueueRequest, draftTextLimit, loadPromptTexts, queueRequest, savePromptTexts } from "./pastedText";
import { messageOrigin, originalQuery } from "./messageOrigin";
import { emptyLayout, openTab, removeTab, splitTab, type DraftTab } from "./tabs";

const wt = { projectId: "app", worktreeId: "work" };
const chat = { ...wt, id: "original", title: "评估方案", providerId: "mock", surface: "chat" };
const room = { ...wt, id: "room", memberBotIds: ["qa"], name: "评审组", topic: "流程", deliverableSummary: "测试完成" };
const snap = {
  worktrees: [{ id: "work", name: "main", projectId: "app" }],
  agentSessions: [chat, { ...chat, id: "check" }, { ...chat, id: "other", worktreeId: "elsewhere" },
    { ...chat, id: "shell", surface: "cli" }, { ...chat, id: "disabled", providerId: "codex" }],
  roleBots: [{ id: "qa", name: "QA", providerId: "mock" }],
  installedAgents: [{ providerId: "mock", installed: true, supportsStructuredChat: true },
    { providerId: "codex", installed: true, enabled: false, supportsStructuredChat: true }],
  teamRooms: [room, { ...room, id: "other-room", worktreeId: "elsewhere" }],
} as unknown as AppStateSnapshot;
const draft: DraftTab = { id: "draft:alpha", kind: "draft", providerId: "mock", policy: "plan_readonly" };
const tab = { id: chat.id, kind: "session" as const };
const layout = openTab(openTab(emptyLayout(), tab), draft);
const targets = handoffTargets(snap, "work", chat.id, layout);
const message = (id: string, more: Partial<SessionMessageRecord> = {}): SessionMessageRecord => ({
  sessionId: chat.id, id, content: "turn " + id, source: "chat", status: "completed", role: "assistant",
  thinking: "PRIVATE", createdAt: "2026-02-02", toolEvents: [{ name: "tool", summary: "secret", id: "1", status: "done" }],
  ...more,
});

describe("agent handoff", () => {
  it("offers only visible, finished text from the source, up to the selected reply", () => {
    const messages = [
      ...Array.from({ length: 8 }, (_, i) => message(String(i))),
      message("background", { sessionId: "other" }), message("system", { role: "system" }),
      message("hidden", { status: "streaming" }), message("cutoff", { content: "校验\n@QA" }), message("later"),
    ];
    const source = { id: chat.id, messageId: "cutoff" };
    const context = handoffContext(snap, source, messages);
    expect(context?.single).toContain("> 校验\n> @QA");
    expect(context?.single).not.toContain("turn 7");
    expect(context?.recent).toContain("turn 3");
    expect(context?.recent).not.toMatch(/turn 2|later|background|system|hidden|PRIVATE|secret/);
    expect(context?.recentFour).toContain("最近 4 条消息");
    expect(context?.recentFour).toContain("turn 5");
    expect(context?.recentFour).not.toMatch(/turn 4|later|background|system|hidden|PRIVATE|secret/);
    const selected = handoffContext(snap, { ...source, selection: "校" }, messages);
    expect(selected?.single).toMatch(/> 校$/);
    expect(selected?.recent).toBeUndefined();
    expect(handoffContext(snap, { ...source, messageId: "hidden" }, messages)).toBeUndefined();
    expect(handoffContext(snap, { ...source, id: "missing" }, messages)).toBeUndefined();
  });

  it("keeps the selected occurrence through a handoff, without embedding its offsets in text", () => {
    const anchor = message("anchor", { content: "先查空队列。再查空**队列**。" });
    const origin = messageOrigin(chat, "session", anchor, "空队列", 1);
    const source = { id: chat.id, messageId: anchor.id, selection: "空队列", origin };
    const context = handoffContext(snap, source, [anchor])!;
    expect(context.origin).toEqual(origin);
    expect(originalQuery(context.origin!, anchor)).toBe("空队列");
    expect(context.single).toMatch(/> 空队列$/);
    expect(context.single).not.toMatch(/occurrence|先查|再查|anchor/);
  });

  it("keeps selection provenance separate from editable text and explicitly chosen evidence", () => {
    const anchor = message("answer-id", { content: "前文 **样本17** 值得关注\n\n样本18" });
    const before = message("before", { role: "user", content: "仅此证据\n\n附件 memo.txt\n不公开" });
    const source = { id: chat.id, messageId: anchor.id, selection: "样本17 值得关注" };
    const context = handoffContext(snap, source, [before, anchor, message("later")])!;
    expect(context.single).not.toMatch(/前文|样本18|仅此证据|不公开|answer-id/);
    expect(context.evidence?.map(e => e.id)).toEqual(["before"]);
    expect(context.evidence![0].text).toContain("仅此证据");
    expect(context.evidence![0].text).not.toMatch(/不公开|memo|PRIVATE|secret/);
    const origin = context.origin!;
    expect(originalQuery(origin, anchor)).toBe("样本17 值得关注");
    const changed = { ...anchor, content: anchor.content + "编辑了另一个段落" };
    expect(handoffContext(snap, { ...source, origin }, [changed])).toBeUndefined();
    expect(handoffContext(snap, { ...source, selection: "伪造内容" }, [anchor])).toBeUndefined();
    expect(originalQuery(origin, changed)).toBeUndefined();
    expect(originalQuery(origin, { ...anchor, sessionId: "wrong" })).toBeUndefined();
    const [{ prompt }] = prepareHandoff(targets, ["session:check"], context.single, {}, new Set(), () => draft, "验收说明", origin);
    expect(prompt.text).toBe(context.single + "\n\n验收说明");
    const restored = loadPromptTexts(savePromptTexts([["check", prompt]], new Set(["check"])).serialized).check;
    expect(restored.handoffs).toEqual([origin]);
    expect(originalQuery(restored.handoffs![0], anchor)).toBe("样本17 值得关注");
    const outgoing = formatReply(restored.text, restored.quotes);
    expect(outgoing).not.toMatch(/answer-id|original|样本18|conversationId|revision/);
    expect(outgoing).toContain("验收说明");
    expect(savePromptTexts([["check", prompt]], new Set()).empty).toBe(true);
  });

  it("keeps the actual room speaker and permits handing off the moderator's summary", () => {
    const messages = [{ roomId: room.id, id: "r", senderName: "原发言人", senderType: "bot", content: "检查" }] as TeamRoomMessageRecord[];
    expect(handoffContext(snap, { id: room.id, messageId: "r" }, [], messages)?.single).toContain("评审组 · 原发言人");
    expect(handoffContext(snap, { id: room.id })?.single).toContain("主持人总结\n> 测试完成");
  });

  it("excludes the current conversation, unavailable providers, other worktrees and every CLI", () => {
    expect(targets.map(t => t.key)).toEqual(["bot:qa", "agent:mock", "session:check", draft.id, "room:room"]);
    const closed = removeTab(layout, draft.id);
    expect(handoffTargets(snap, "work", chat.id, closed).some(t => t.key === draft.id)).toBe(false);
    expect(handoffTargets(snap, "work", chat.id, closed, { [draft.id]: { text: "typed", attachments: [] } })
      .some(t => t.key === draft.id)).toBe(true);
    expect(handoffTargets(snap, "missing", chat.id, layout)).toEqual([]);
    expect(handoffTargets(snap, "work", room.id, layout).some(t => t.tab?.id === room.id)).toBe(false);
    const limited = { ...snap, roleBots: [{ ...snap.roleBots[0], projectIds: ["other"] }],
      agentSessions: snap.agentSessions.map(s => s.id === "check" ? { ...s, activeTerminalId: "t" } : s) };
    expect(handoffTargets(limited, "work", chat.id, layout).map(t => t.key)).toEqual(["agent:mock", draft.id, "room:room"]);
  });

  it("disambiguates recipients by native or Flow ID, even when they have the same title", () => {
    const recipient = { ...snap.agentSessions[1], title: "评审会话" };
    const available = handoffTargets({ ...snap, agentSessions: [snap.agentSessions[0],
      { ...recipient, id: "shown-005-001", providerSessionId: "Native-Test-001" },
      { ...recipient, id: "shown-006-002", providerSessionId: "Native-Test-002" },
      { ...recipient, id: "secret", providerSessionId: "Native-Test-003", worktreeId: "elsewhere" },
    ] }, "work", chat.id, layout);
    const matches = (query: string) => filterHandoffTargets(available, query).map(t => t.tab?.id);
    expect(matches("评审会话 ＭＯＣＫ")).toEqual(["shown-005-001", "shown-006-002"]);
    expect(matches("005")).toEqual([]);
    expect(matches("评审 id:005")).toEqual(["shown-005-001"]);
    expect(matches("Native-Test-002")).toEqual(["shown-006-002"]);
    expect(matches("shown-005-001")).toEqual(["shown-005-001"]);
    expect(matches("Native-Test-003")).toEqual([]);
    expect(matches("评审会话 id:001 id:002")).toEqual([]);
  });

  it("preserves quote, attachment, reviews and paste offsets, and creates independent drafts only once", () => {
    const prompt: PromptDraft = {
      text: "a".repeat(1200), pastes: [{ from: 0, to: 1200 }], attachments: [{ name: "m", text: "user" }],
      quotes: [{ author: "我", text: "q", messageId: "old" }], reviewRefs: [],
    };
    const plans = prepareHandoff(targets, ["session:check", "bot:qa", "session:check"], "b".repeat(1100),
      { check: prompt }, new Set(), () => draft);
    expect(plans).toHaveLength(2);
    expect(plans[0].prompt).toMatchObject({ ...prompt, text: prompt.text + "\n\n" + "b".repeat(1100),
      pastes: [{ from: 0, to: 1200 }, { from: 1200, to: 2302 }] });
    expect(plans[1].prompt.attachments).toEqual([]);
    expect(plans[1].prompt.quotes).toBeUndefined();
    expect(prompt.text).toHaveLength(1200);
  });

  it("rejects a stale, busy, unconfirmed or oversized destination before publishing any edits", () => {
    const old: PromptDraft = { text: "unchanged", attachments: [] };
    const send = (key: string, busy = new Set<string>(), extra = "append") =>
      prepareHandoff(targets, ["room:room", key], extra, { room: old, check: old }, busy, () => draft);
    expect(() => send("session:other")).toThrow(/重新选择/);
    expect(() => send("session:check", new Set(["check"]))).toThrow(/未完成/);
    expect(() => send("session:check", new Set(), "x".repeat(draftTextLimit))).toThrow(/过长/);
    const request = assignQueueRequest(old);
    expect(() => send("session:check")).toThrow(/未完成/);
    expect(queueRequest(old)).toBe(request);
    expect(old.text).toBe("unchanged");
  });

  it("keeps the task instruction outside a collapsed quote", () => {
    const quote = "> " + "a".repeat(1500);
    const requested = "@QA 请验证";
    const [{ prompt }] = prepareHandoff(targets, ["room:room"], quote, {}, new Set(), () => draft, requested);
    expect(prompt.pastes).toEqual([{ from: 0, to: quote.length }]);
    expect(prompt.text.slice(prompt.pastes![0].to)).toBe("\n\n" + requested);
  });

  it("retains the source pane and tab metadata, with no duplicate pane if already split", () => {
    const pinned = { ...draft, pinned: true, color: "blue" as const };
    const l = removeTab(openTab(layout, pinned), draft.id);
    const beside = handoffLayout(l, [draft], chat.id);
    expect(beside.groups.map(g => g.active)).toEqual([chat.id, draft.id]);
    expect(beside.groups[1].tabs[0]).toMatchObject({ pinned: true, color: "blue" });
    const existing = splitTab(layout, { kind: "room", id: "room" }, "right");
    const next = handoffLayout(existing, [{ kind: "room", id: "room" }], chat.id);
    expect(next.groups).toHaveLength(2);
    expect(next.focused).toBe(1);
    expect(next.groups[0].active).toBe(chat.id);
  });
});
