import { MessageSquare } from "lucide-react";
import type { AppStateSnapshot } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { desk, fail, flow, notice } from "./actions";
import { checkLimits } from "./attachments";
import { useBuffers, useDesk, type Attachment, type PromptDraft } from "./desk";
import { getChat, tabName, type Tab } from "./tabs";
import { Action, Popup } from "./ui";

type ChatContext = { title: string; prompt: string; attachments: Attachment[] } & Pick<PromptDraft, "reviewRefs">;
export function isChatTarget(wtId: string, tab: Tab, snapshot: AppStateSnapshot) {
  const chat = getChat(tab, snapshot);
  return !!chat && (!("surface" in chat) || chat.surface === "chat" && chat.worktreeId === wtId);
}

// Transfer user-reviewed context to a local draft, preserving other input.
// Sending the completed prompt always requires a separate user action.
export function appendContext(wtId: string, context: ChatContext, target?: Tab) {
  const snapshot = flow().snapshot;
  const current = target && desk().layouts[wtId]?.groups.flatMap(g => g.tabs)
    .find(t => t.id === target.id && t.kind === target.kind);
  if (!snapshot.worktrees.some(w => w.id === wtId) || target && (!current || !isChatTarget(wtId, current, snapshot))) {
    notice("请先打开这个工作区的聊天。");
    return false;
  }
  const tab = current ?? { ...desk().createDraft(snapshot), title: context.title };
  const existing = useBuffers.getState().prompts[tab.id];
  const attachments = [...(existing?.attachments ?? [])];
  for (const file of context.attachments) {
    const slot = context.reviewRefs ? attachments.findIndex(item =>
      item.unavailable && !item.image && item.name === file.name) : -1;
    if (slot >= 0) attachments[slot] = file;
    else attachments.push(file);
  }
  try { checkLimits(attachments); } catch (e) { fail(e); return false; }
  const text = [existing?.text, context.prompt].filter(Boolean).join("\n\n");
  flow().selectWorktree(wtId);
  desk().open(wtId, tab);
  useBuffers.getState().setPrompt(tab.id, { ...existing, text, attachments,
    ...(context.reviewRefs && { reviewRefs: context.reviewRefs }) });
  if (innerWidth < 980) desk().configure({ rightOpen: false });
  return true;
}

export function ChatTarget({ wtId, choose }: { wtId: string; choose: (target: Tab) => void }) {
  const snapshot = useFlowStore(s => s.snapshot);
  const layout = useDesk(s => s.layouts[wtId]);
  const chats = layout?.groups.flatMap(group => group.tabs).filter(t => isChatTarget(wtId, t, snapshot));
  if (!chats?.length) return null;
  return <Popup label="带入已有聊天" align="end" trigger={<MessageSquare/>}>
    <div className="menu-title">追加到聊天草稿</div>
    {chats.map(tab => <Action key={tab.id} icon={<MessageSquare/>}
      onClick={() => choose(tab)}>{tabName(tab, snapshot)}</Action>)}
  </Popup>;
}
