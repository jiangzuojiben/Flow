import { useRef, useState } from "react";
import { ArrowLeft, LocateFixed, X } from "lucide-react";
import { create } from "zustand";
import type { SessionMessageRecord, TeamRoomMessageRecord } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { desk, flow, focusActiveSurface, notice, overlayOpen, selected, useMessageTarget } from "./actions";
import { queueRequest, updatePrompt, useBuffers, useSending } from "./desk";
import { isMessageOrigin, originalQuery, type MessageOrigin } from "./messageOrigin";
import { chatTitle, type Tab } from "./tabs";
import { IconButton } from "./ui";

const missing = "原消息已变更、删除或回退，无法定位。";

function checkOwner(origin: MessageOrigin, allowCli: boolean) {
  const { snapshot, socketSnapshot, switchingSurface, selectedWorktreeId } = flow();
  if (!socketSnapshot || switchingSurface) throw new Error("请等待会话恢复后再试。");
  const { kind, conversationId, worktreeId, projectId } = origin;
  const owner = (kind === "session" ? snapshot.agentSessions : snapshot.teamRooms).find(s => s.id === conversationId);
  if (!owner || owner.worktreeId !== worktreeId || owner.projectId !== projectId || selectedWorktreeId !== worktreeId ||
      !snapshot.worktrees.some(w => w.id === worktreeId && w.projectId === projectId))
    throw new Error("来源已移除或不在当前工作区，无法读取。");
  if (!allowCli && "surface" in owner && (owner.surface !== "chat" || owner.activeTerminalId))
    throw new Error("原会话正在使用 CLI，请先返回聊天。");
}

export async function verifyOrigin(origin: MessageOrigin, allowCli = false) {
  checkOwner(origin, allowCli);
  const { serverUrl, fetchSessionMessages, fetchRoomMessages } = flow();
  const { kind, conversationId, messageId } = origin;
  let query: string | undefined;
  const verify = (fresh: (SessionMessageRecord | TeamRoomMessageRecord)[]) => {
    // Recheck ownership before a late response can populate another workspace.
    checkOwner(origin, allowCli);
    query = originalQuery(origin, fresh.find(m => m.id === messageId));
  };
  await (kind === "session" ? fetchSessionMessages : fetchRoomMessages)(conversationId, verify);
  checkOwner(origin, allowCli);
  const { messagesBySession, roomMessagesByRoom } = flow();
  const rows = kind === "session" ? messagesBySession[conversationId] : roomMessagesByRoom[conversationId];
  // A WebSocket update may have won the race against the HTTP response.
  // Both must still contain this exact revision, even if the text repeats.
  if (serverUrl !== flow().serverUrl || !query || originalQuery(origin, rows?.find(m => m.id === messageId)) !== query)
    throw new Error(missing);
  return { conversationId, messageId, query, occurrence: origin.occurrence };
}

type ReturnTarget = { server: string; origin: MessageOrigin; draftId: string };
const useReturn = create<{ back?: ReturnTarget }>(() => ({}));
let lastRequest = 0;

function destination({ draftId, origin, server }: ReturnTarget): Tab | undefined {
  const { snapshot, serverUrl } = flow();
  const { worktreeId, projectId } = origin;
  const layout = desk().layouts[worktreeId];
  const prompt = useBuffers.getState().prompts[draftId];
  if (server !== serverUrl || !layout || !prompt?.handoffs?.includes(origin) ||
      !snapshot.worktrees.some(w => w.id === worktreeId && w.projectId === projectId)) return;
  const tab = [...layout.groups.flatMap(g => g.tabs), ...layout.closed].find(t => t.id === draftId);
  if (tab?.kind === "draft" && !tab.recoveryOnly) return tab;
  if (tab?.kind === "session" && snapshot.agentSessions.some(s => s.id === draftId && s.worktreeId === worktreeId &&
      s.projectId === projectId && s.surface === "chat" && !s.activeTerminalId)) return tab;
  if (tab?.kind === "room" && snapshot.teamRooms.some(r => r.id === draftId && r.worktreeId === worktreeId &&
      r.projectId === projectId)) return tab;
}

export function LocateSource({ id, origin }: { id: string; origin?: MessageOrigin }) {
  const [busy, setBusy] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const locate = async () => {
    if (!isMessageOrigin(origin)) return notice("此引用缺少可核验的来源，无法定位。");
    const server = flow().serverUrl;
    const back = id === origin.conversationId ? undefined : { server, origin, draftId: id };
    const active = () => button.current && flow().serverUrl === server && !overlayOpen() &&
      flow().activeNav === "workspace" && selected().tab?.id === id;
    if (!active() || busy) return;
    const request = ++lastRequest;
    setBusy(true);
    try {
      const target = await verifyOrigin(origin);
      // A slow read must never reopen a removed draft or steal another tab's focus.
      if (request !== lastRequest || !active()) return;
      if (back) {
        if (!destination(back)) return notice("评审草稿已变更，请重新选择。");
        useReturn.setState({ back });
      } else if (!useBuffers.getState().prompts[id]?.quotes?.some(q => q.origin === origin)) return;
      desk().open(origin.worktreeId, { kind: origin.kind, id: origin.conversationId });
      useMessageTarget.setState({ target });
    } catch (error) {
      if (request === lastRequest && active()) notice(error instanceof Error ? error.message : missing);
    } finally { setBusy(false); }
  };
  return <button type="button" ref={button} className="source-link" aria-label="定位原文" title="定位原文"
    disabled={busy} aria-busy={busy} onClick={() => void locate()}><LocateFixed size={13}/><span>定位原文</span></button>;
}

function SourceName({ origin }: { origin: MessageOrigin }) {
  const { projectId, worktreeId, conversationId, kind } = origin;
  const title = useFlowStore(({ snapshot, selectedWorktreeId }) => {
    if (selectedWorktreeId !== worktreeId || !snapshot.worktrees.some(w => w.id === worktreeId && w.projectId === projectId)) return;
    const owner = (kind === "session" ? snapshot.agentSessions : snapshot.teamRooms)
      .find(s => s.id === conversationId && s.worktreeId === worktreeId && s.projectId === projectId);
    return owner && ("surface" in owner ? chatTitle(owner) : owner.name);
  });
  return <span className="truncate" title={title}>{title ? "交接来源 · " + title : "交接来源不可用"}</span>;
}

export function DraftSources({ id }: { id: string }) {
  const prompt = useBuffers(s => s.prompts[id]);
  const origins = prompt?.handoffs;
  const busy = useSending(s => s.ids.has(id));
  const back = useReturn(s => s.back);
  const server = useFlowStore(s => s.serverUrl);
  const wtId = useFlowStore(s => s.selectedWorktreeId);
  const returning = back?.origin.conversationId === id && back.server === server && back.origin.worktreeId === wtId;
  if (!origins?.length && !returning) return null;
  const goBack = () => {
    if (!returning || selected().tab?.id !== id || overlayOpen()) return;
    if (!flow().socketSnapshot || flow().switchingSurface) return notice("请等待会话恢复后再试。");
    lastRequest++;
    const tab = destination(back);
    useReturn.setState({ back: undefined });
    if (!tab) return notice("评审草稿已发送、移除或不可用。");
    desk().open(back.origin.worktreeId, tab);
    requestAnimationFrame(() => {
      if (!overlayOpen() && selected().tab?.id === tab.id) focusActiveSurface();
    });
  };
  return <div className="draft-sources">
    {returning && <button type="button" className="source-link" onClick={goBack}>
      <ArrowLeft size={13}/>返回评审草稿
    </button>}
    {origins?.map((origin, i) => <div className="draft-source" key={i}>
      <SourceName origin={origin}/>
      <LocateSource id={id} origin={origin}/>
      <IconButton label="移除交接来源" title="仅移除来源链接，保留正文" disabled={busy || !!queueRequest(prompt)} onClick={() => {
        const rest = origins.filter((_, at) => i !== at);
        updatePrompt(id, { handoffs: rest.length ? rest : undefined });
      }}><X/></IconButton>
    </div>)}
  </div>;
}
