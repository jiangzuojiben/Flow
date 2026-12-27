import { MessageSquare } from "lucide-react";
import { useFlowStore } from "../store/useFlowStore";
import { desk, fail, flow, notice } from "./actions";
import { checkLimits } from "./attachments";
import { useBuffers, useDesk, type Attachment } from "./desk";
import { getChat, tabName, type Tab } from "./tabs";
import { Action, Popup } from "./ui";

// Transfer user-reviewed context to a local draft, preserving other input.
// Sending the completed prompt always requires a separate user action.
export function appendContext(wtId: string, context: { title: string; prompt: string; attachments: Attachment[] }, target?: Tab) {
  if (target) {
    const chat = getChat(target, flow().snapshot);
    if (!chat || "surface" in chat && chat.surface !== "chat" ||
      !desk().layouts[wtId]?.groups.some(g => g.tabs.some(t => t.id === target.id))) {
      notice("请先打开这个工作区的聊天。");
      return false;
    }
  }
  const tab = target ?? { ...desk().createDraft(flow().snapshot), title: context.title };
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
  const snapshot = useFlowStore(s => s.snapshot);
  const layout = useDesk(s => s.layouts[wtId]);
  const chats = layout?.groups.flatMap(group => group.tabs).filter(t => {
    const chat = getChat(t, snapshot);
    return chat && (!("surface" in chat) || chat.surface === "chat");
  });
  if (!chats?.length) return null;
  return <Popup label="带入已有聊天" align="end" trigger={<MessageSquare/>}>
    <div className="menu-title">追加到聊天草稿</div>
    {chats.map(tab => <Action key={tab.id} icon={<MessageSquare/>}
      onClick={() => choose(tab)}>{tabName(tab, snapshot)}</Action>)}
  </Popup>;
}
