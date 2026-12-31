import { botsForProject, canLaunch, containsExcerpt, formatReply, permissionLabels, type AgentProviderId, type AppStateSnapshot, type RoleBotRecord,
  type SessionMessageRecord, type TeamRoomMessageRecord } from "@flow/shared";
import type { PromptDraft } from "./desk";
import { parseUserMessageAttachments } from "./attachments";
import { matchesSessionPart, normalizeSessionText } from "./conversationSearch";
import { replyTimeline } from "./replyTimeline";
import { messageOrigin, type MessageOrigin } from "./messageOrigin";
import { draftTextLimit, pastedRanges, queueRequest } from "./pastedText";
import { chatTitle, openBeside, openTab, providerNames, worktreeName, type DraftTab, type Layout, type Tab } from "./tabs";

export type HandoffSource = { id: string; messageId?: string; selection?: string; origin?: MessageOrigin };
export type HandoffTarget = {
  key: string;
  kind: "bot" | "agent" | "session" | "draft" | "room";
  name: string;
  detail: string;
  providerId?: AgentProviderId;
  nativeId?: string;
  bot?: RoleBotRecord;
  tab?: Tab;
};

export const handoffGroups = { bot: "新建 Bot 聊天", agent: "新建智能体聊天", session: "已有聊天", draft: "已有草稿", room: "群聊" };

export function filterHandoffTargets(targets: HandoffTarget[], query: string) {
  const parts = normalizeSessionText(query).trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return targets;
  return targets.filter(t => {
    const identifiers = [t.tab?.id, t.nativeId, t.bot?.id].flatMap(id => id ? [normalizeSessionText(id)] : []);
    const index = normalizeSessionText([t.name, t.detail, handoffGroups[t.kind], t.providerId].join(" "));
    return parts.every(part => matchesSessionPart(part, index, identifiers));
  });
}

export function handoffContext(snap: AppStateSnapshot, source: HandoffSource,
  messages: SessionMessageRecord[] = [], roomMessages: TeamRoomMessageRecord[] = []) {
  const chat = snap.agentSessions.find(s => s.id === source.id);
  const room = snap.teamRooms.find(s => s.id === source.id);
  const owner = chat ?? room;
  const wt = snap.worktrees.find(w => w.id === owner?.worktreeId);
  if (!owner || chat && room || !wt || wt.projectId !== owner.projectId) return;
  const bot = chat && botsForProject(snap.roleBots, wt.projectId).find(b => b.id === chat.botId);
  const title = chat ? chatTitle(chat, bot) : room?.name;
  const label = [worktreeName(wt), title].join(" / ");
  const quote = (author: string, text: string) => formatReply("", {
    author: label + " · " + author, text, messageId: source.messageId ?? "",
  }).trimEnd();
  if (!source.messageId) {
    if (!room?.deliverableSummary || source.selection !== undefined || source.origin) return;
    return { wt, label, single: quote("主持人总结", room.deliverableSummary) };
  }
  const turns = chat ? messages.filter(m => m.sessionId === chat.id && m.role !== "system" &&
    m.status === "completed" && m.content.trim()) : roomMessages.filter(m => m.roomId === source.id &&
      m.senderType !== "system" && m.content.trim());
  const at = turns.findIndex(m => m.id === source.messageId);
  if (at < 0) return;
  const agent = chat && (bot?.name ?? providerNames[chat.providerId]);
  const author = (m: typeof turns[number]) => "senderName" in m ? m.senderName : m.role === "user" ? "我" : agent!;
  const current = turns[at];
  const origin = messageOrigin(owner, chat ? "session" : "room", current, source.selection, source.origin?.occurrence);
  const old = source.origin;
  if (old && (old.worktreeId !== wt.id || old.projectId !== wt.projectId || old.kind !== origin.kind ||
      old.conversationId !== source.id || old.messageId !== current.id || old.revision !== origin.revision)) return;
  if (source.selection !== undefined && !containsExcerpt(current.content, source.selection)) return;
  const reply = (m: typeof current) => "role" in m ? replyTimeline(m)?.body || m.content : m.content;
  const single = quote(author(current), source.selection ?? reply(current));
  const recent = (limit: number) => {
    const rows = turns.slice(Math.max(0, at + 1 - limit), at + 1);
    return quote("最近 " + rows.length + " 条消息", rows.map(m => author(m) + "\n" + reply(m)).join("\n\n"));
  };
  // Evidence is opt-in. Never offer the remainder of the selected message,
  // later replies, tool events, private reasoning or inline attachment data.
  const evidence = source.selection ? turns.slice(Math.max(0, at - 3), at).reverse().flatMap(m => {
    const body = "role" in m && m.role === "user" ? parseUserMessageAttachments(m.content).body : reply(m);
    return body.trim() ? [{ id: m.id, label: author(m) + " · " + body.replace(/\s+/g, " ").slice(0, 48),
      text: quote(author(m), body) }] : [];
  }) : [];
  return { wt, label, single, origin, evidence,
    recentFour: !source.selection && at >= 4 ? recent(4) : undefined,
    recent: !source.selection && at > 0 ? recent(6) : undefined };
}

// Only local chat drafts are writable. A CLI may be running an unrelated
// foreground job, so it is never a destination for the handoff.
export function handoffTargets(snap: AppStateSnapshot, wtId: string, sourceId: string, layout?: Layout,
  prompts: Record<string, PromptDraft> = {}) {
  const targets: HandoffTarget[] = [];
  const wt = snap.worktrees.find(w => w.id === wtId);
  if (!wt) return targets;
  const providers = new Set(snap.installedAgents.filter(a => canLaunch(a, "chat")).map(a => a.providerId));
  const bots = new Map(botsForProject(snap.roleBots, wt.projectId).map(b => [b.id, b]));
  for (const bot of bots.values()) {
    if (!providers.has(bot.providerId)) continue;
    targets.push({ key: "bot:" + bot.id, kind: "bot", name: bot.name, bot,
      detail: providerNames[bot.providerId] + " · " + permissionLabels[bot.policy], providerId: bot.providerId });
  }
  for (const providerId of providers) targets.push({ key: "agent:" + providerId, kind: "agent",
    name: providerNames[providerId], detail: "新聊天", providerId });
  for (const s of snap.agentSessions) {
    if (s.id === sourceId || s.worktreeId !== wtId || s.projectId !== wt.projectId || s.surface !== "chat" || s.activeTerminalId ||
        !providers.has(s.providerId) || s.botId && !bots.has(s.botId)) continue;
    const bot = s.botId ? bots.get(s.botId) : undefined;
    const name = chatTitle(s, bot);
    targets.push({ key: "session:" + s.id, kind: "session", name, providerId: s.providerId, nativeId: s.providerSessionId,
      detail: [bot?.name !== name && bot?.name, providerNames[s.providerId], s.model, s.status === "running" && "运行中"]
        .filter(Boolean).join(" · "), tab: { kind: "session", id: s.id } });
  }
  if (layout) {
    const closed = layout.closed.filter(t => prompts[t.id]);
    for (const tab of [...layout.groups.flatMap(g => g.tabs), ...closed]) {
      if (tab.kind !== "draft" || tab.id === sourceId || tab.recoveryOnly || tab.placeholder && !prompts[tab.id] ||
          !providers.has(tab.providerId) || tab.botId && !bots.has(tab.botId)) continue;
      targets.push({ key: tab.id, kind: "draft", tab, providerId: tab.providerId,
        name: chatTitle(tab, tab.botId ? bots.get(tab.botId) : undefined),
        detail: "草稿 · " + providerNames[tab.providerId] });
    }
  }
  for (const r of snap.teamRooms) {
    if (r.id === sourceId || r.worktreeId !== wtId || r.projectId !== wt.projectId) continue;
    targets.push({ key: "room:" + r.id, kind: "room", name: r.name, detail: r.memberBotIds.length + " 位成员 · " + r.topic,
      tab: { kind: "room", id: r.id } });
  }
  return targets;
}

export function prepareHandoff(targets: HandoffTarget[], keys: string[], content: string,
  prompts: Record<string, PromptDraft>, busy: Set<string>, create: (target: HandoffTarget) => DraftTab, instruction = "",
  origin?: MessageOrigin) {
  if (!content.trim() && !instruction.trim() || !keys.length) throw new Error("请填写交接内容并选择接收方。");
  const chosen = new Map(targets.map(t => [t.key, t]));
  return [...new Set(keys)].map(key => {
    const target = chosen.get(key);
    if (!target) throw new Error("接收方已变更，请重新选择。");
    const tab = target.tab ?? create(target);
    const existing = prompts[tab.id];
    if (busy.has(tab.id) || existing && (queueRequest(existing) || existing.pasteMissing)) {
      throw new Error("请先处理“" + target.name + "”中未完成的发送或草稿。");
    }
    const previous = existing?.text ?? "";
    const separator = previous ? "\n\n" : "";
    const text = [previous, content, instruction].filter(Boolean).join("\n\n");
    if (text.length > draftTextLimit) throw new Error("“" + target.name + "”的草稿过长，请缩短交接内容。");
    // A long quote can collapse like a paste, but the new instruction should remain visible.
    const pastes = pastedRanges(existing?.pastes ?? [], { from: previous.length, to: previous.length, insert: separator + content });
    const prompt: PromptDraft = { ...existing, attachments: existing?.attachments ?? [], text, pastes: pastes.length ? pastes : undefined };
    if (origin && content.trim()) prompt.handoffs = [...existing?.handoffs ?? [], origin];
    return { tab, prompt };
  });
}

export function handoffLayout(layout: Layout, tabs: Tab[], beside?: string) {
  if (!tabs.length) return layout;
  if (beside && tabs.length === 1) return openBeside(layout, beside, tabs[0]);
  const next = tabs.reduce((l, tab) => openTab(l, tab, layout.focused), layout);
  return tabs.length > 1 ? openTab(next, tabs[0]) : next;
}
