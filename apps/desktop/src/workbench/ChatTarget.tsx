import { MessageSquare } from "lucide-react";
import { supportsImages, type AppStateSnapshot } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { desk, fail, flow, notice } from "./actions";
import { checkLimits } from "./attachments";
import { useBuffers, useDesk, type Attachment } from "./desk";
import { getChat, tabName, type Layout, type Tab } from "./tabs";
import { Action, Popup } from "./ui";

function chatTargets(wtId: string, layout: Layout | undefined, snapshot: AppStateSnapshot) {
  return layout?.groups.flatMap(group => group.tabs).filter(t => {
    const chat = getChat(t, snapshot);
    return chat && ("kind" in chat || chat.surface === "chat" && chat.worktreeId === wtId);
  }) ?? [];
}

export function useChatTargets(wtId: string) {
  const snapshot = useFlowStore(s => s.snapshot);
  const layout = useDesk(s => s.layouts[wtId]);
  return { snapshot, chats: chatTargets(wtId, layout, snapshot) };
}

// Transfer user-reviewed context to a local draft, preserving other input.
// Sending the completed prompt always requires a separate user action.
export function appendContext(wtId: string, context: { title: string; prompt: string; attachments: Attachment[] }, target?: Tab) {
  const { snapshot } = flow();
  // A picker may outlive the selected tab or its original agent settings.
  const tab = target ? chatTargets(wtId, desk().layouts[wtId], snapshot).find(t => t.id === target.id && t.kind === target.kind)
    : { ...desk().createDraft(snapshot), title: context.title };
  if (!tab) {
    notice("请先打开这个工作区的聊天。");
    return false;
  }
  if (context.attachments.some(a => a.image)) {
    const chat = getChat(tab, snapshot);
    if (!chat || !supportsImages(chat.providerId, snapshot.installedAgents.find(a => a.providerId === chat.providerId))) {
      notice("当前聊天不支持图片，请改选聊天或仅带入文字。");
      return false;
    }
  }
  const existing = useBuffers.getState().prompts[tab.id];
  const attachments = [...(existing?.attachments ?? []), ...context.attachments];
  try { checkLimits(attachments); } catch (e) { fail(e); return false; }
  const text = [existing?.text, context.prompt].filter(Boolean).join("\n\n");
  flow().selectWorktree(wtId);
  desk().open(wtId, tab);
  useBuffers.getState().setPrompt(tab.id, { ...existing, text, attachments });
  if (innerWidth < 980) desk().configure({ rightOpen: false });
  return true;
}

export function ChatTarget({ wtId, choose }: { wtId: string; choose: (target: Tab) => void }) {
  const { snapshot, chats } = useChatTargets(wtId);
  if (!chats.length) return null;
  return <Popup label="带入已有聊天" align="end" trigger={<MessageSquare/>}>
    <div className="menu-title">追加到聊天草稿</div>
    {chats.map(tab => <Action key={tab.id} icon={<MessageSquare/>}
      onClick={() => choose(tab)}>{tabName(tab, snapshot)}</Action>)}
  </Popup>;
}
