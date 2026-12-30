import { useEffect, useMemo, useState } from "react";
import { botsForProject, roomParticipants, type WorktreeRecord } from "@flow/shared";
import { ArrowUp, AtSign, Ellipsis, LoaderCircle, Plus, Search, Square, Trash2, Users } from "lucide-react";
import { useFlowStore } from "../store/useFlowStore";
import { createRoom, deleteRoom, desk, flow, overlayOpen, report, show } from "./actions";
import { openActivitySidebar } from "./activity";
import { Timeline, useChatTimeline, type DisplayMessage } from "./Chat";
import { blankPrompt, markSending, updatePrompt, useBuffers, useDesk, useSending } from "./desk";
import { inputMethodActive } from "./inputMethod";
import { QuotePreview } from "./SelectionReply";
import { Action, Avatar, IconButton, Popup } from "./ui";
import { providerNames } from "./tabs";
import { useComposerField } from "./useComposerField";
import { ComposerInput } from "./ComposerInput";
import { DraftWarning } from "./DraftWarning";
import { useDraftStatus } from "./promptDrafts";

export function Room({ id, wt, focused }: { id: string; wt: WorktreeRecord; focused: boolean }) {
  const room = useFlowStore(s => s.snapshot.teamRooms.find(r => r.id === id));
  const bots = useFlowStore(s => s.snapshot.roleBots);
  const agents = useMemo(() => botsForProject(bots, wt.projectId), [bots, wt.projectId]);
  const messages = useFlowStore(s => s.roomMessagesByRoom[id]);
  const connected = useFlowStore(s => s.connected);
  const prompt = useBuffers(s => s.prompts[id] ?? blankPrompt);
  const { text, quotes } = prompt;
  const isolated = useDraftStatus(s => s.readError);
  const { chatFont, sendWithMod } = useDesk(s => s.prefs);
  const reader = useChatTimeline(wt.id, id);
  const sending = useSending(s => s.ids.has(id));
  const mode = useDesk(s => s.prefs.roomModes[id] ?? "all");
  const setMode = (next: typeof mode) => desk().configure({ roomModes: { ...desk().prefs.roomModes, [id]: next } });
  const rounds = mode !== "message";
  const update = (next: Partial<typeof prompt>) => updatePrompt(id, next);
  const { fieldProps, input, composing, prefix, hide, insert } = useComposerField(text,
    (text, pastes) => update({ text, pastes }), prompt.pastes);
  const token = prefix.match(/(?:^|\s)(@[^@\n\s]*)$/)?.[1] ?? "";
  const [index, setIndex] = useState(0);
  const timeline = useMemo<DisplayMessage[]>(() => (messages ?? []).map(message => ({
    id: message.id, sessionId: id, createdAt: message.createdAt, source: "chat", status: "completed",
    toolEvents: [], content: message.content, role: message.senderType === "bot" ? "assistant" :
      message.senderType === "human" ? "user" : "system",
    author: {
      bot: agents.find(b => b.id === message.senderBotId), name: message.senderName,
    },
  })), [messages, id, agents]);

  useEffect(() => {
    if (connected) void flow().fetchRoomMessages(id);
  }, [connected, id]);
  useEffect(() => {
    if (focused && !reader.find && !overlayOpen()) input.current?.focus();
  }, [focused]);
  useEffect(() => { setIndex(0); }, [token]);

  if (!room) return null;
  const running = room.status === "running";
  const members = room.memberBotIds.map(member => agents.find(bot => bot.id === member)).filter(b => !!b);
  const pending = room.status === "escalated_gate";
  const moderator = agents.find(bot => bot.id === room.moderatorBotId);
  const plan = moderator && !running && !pending && rounds && text.trim()
    ? roomParticipants(room, members, moderator, text, mode === "single") : undefined;
  const participants = plan && (plan.rounds ? (plan.mentioned.length ? "指定 " : "") +
    plan.speakers.map(b => b.name).join("、") + " · " + plan.rounds + " 轮" : "");
  const preview = plan && (participants + (plan.summarize ? (participants ? " · " : "") + moderator!.name + " 总结" : ""));
  const choices = token ? members.filter(b => b.name.toLowerCase().includes(token.slice(1).toLowerCase())) : [];
  const mention = (name: string) => insert("@" + name + " ", token);
  const send = async () => {
    if (isolated || running || sending || !text.trim() || !connected || rounds && pending || prompt.pasteMissing) return;
    const last = messages?.length ?? 0;
    input.current?.focus({ preventScroll: true });
    markSending(id, true);
    useBuffers.getState().setPrompt(id, blankPrompt);
    try {
      const follow = reader.handle.current?.beginSend();
      const result = await flow().dispatchCommand({
        type: "team.room.send", roomId: id, message: text, triggerRounds: rounds, singleRound: mode === "single",
        quotes: quotes?.map(({ messageId, text }) => ({ messageId, text })),
      });
      useFlowStore.setState(s => ({ roomMessagesByRoom: { ...s.roomMessagesByRoom, [id]: result.messages } }));
      follow?.();
    } catch (err) {
      if ((flow().roomMessagesByRoom[id]?.length ?? 0) === last && !useBuffers.getState().prompts[id]) {
        useBuffers.getState().setPrompt(id, prompt);
      }
      throw err;
    } finally { markSending(id, false); }
  };
  const stop = () => report(flow().dispatchCommand({ type: "team.room.stop", roomId: id }));
  return <div className="chat" style={{ fontSize: chatFont }}>
    <header className="room-header">
      <Users size={15}/><strong className="truncate">{room.name}</strong>
      <span className="truncate" title={room.topic}>{room.topic}</span>
      <span className="spacer"/>
      <Popup label="群聊成员" trigger={<span className="row">{members.length} 位成员</span>} align="end" className="member-count">
        {members.map(bot => <Action key={bot.id} icon={<Avatar bot={bot} size={20}/>}
          hint={bot.id === room.moderatorBotId ? "主持人" : providerNames[bot.providerId]} onClick={() => show({ type: "bot", bot })}>{bot.name}</Action>)}
      </Popup>
      <Popup label="群聊操作" trigger={<Ellipsis/>} align="end">
        <Action icon={<Search/>} shortcut="find" onClick={() => reader.setFind(true)}>在群聊中查找</Action>
        {room.deliverableSummary && <Action icon={<Users/>} onClick={() => show({ type: "handoff", source: { id } })}>交接群聊总结</Action>}
        <Action icon={<Plus/>} onClick={createRoom}>新建群聊</Action>
        <Action icon={<Trash2/>} disabled={running} danger onClick={() => deleteRoom(room)}>删除群聊</Action>
      </Popup>
    </header>
    <Timeline messages={timeline} wt={wt} focused={focused} {...reader}/>
    <div className="composer-wrap">
      <div className="room-progress">
        {running && <><LoaderCircle size={13} className="animate-spin"/>正在讨论</>}
        {preview && <span className="truncate" title={preview} aria-label="本次讨论安排">{preview}</span>}
        {room.deliverablePlanId && <button className="secondary" onClick={() => flow().setActiveNav("plans")}>查看计划</button>}
        {pending && <button className="primary" onClick={() => openActivitySidebar()}>处理待决事项</button>}
        <div className="spacer"/>{room.currentRound} / {room.maxRounds} 轮
      </div>
      <DraftWarning id={id}/>
      <div className="composer">
        {!!choices.length && <div role="listbox" aria-label="提及群聊成员" className="completion-list">
          {choices.map((bot, i) => <button key={bot.id} role="option" className="menu-row"
            onMouseDown={e => e.preventDefault()} aria-selected={i === index} onClick={() => mention(bot.name)}>
            <Avatar bot={bot} size={19}/><span className="truncate">{bot.name}</span>
          </button>)}
        </div>}
        <QuotePreview id={id} quotes={quotes} input={input}/>
        <ComposerInput aria-label="群聊输入框" {...fieldProps} readOnly={sending && !running}
          clearMissing={prompt.pasteMissing ? () => update({ pasteMissing: undefined }) : undefined}
          placeholder={rounds ? "向群聊发送消息，可 @ 指定成员" : "发一条消息，不触发讨论"} onKeyDown={e => {
            if (composing || inputMethodActive(e.nativeEvent)) return;
            if (choices.length && !e.shiftKey) {
              if (e.key === "Escape") { e.preventDefault(); hide(); return; }
              if (["ArrowDown", "ArrowUp"].includes(e.key)) {
                e.preventDefault();
                setIndex(i => (i + choices.length + (e.key === "ArrowDown" ? 1 : -1)) % choices.length);
                return;
              }
              if (["Enter", "Tab"].includes(e.key) && choices[index]) {
                e.preventDefault(); mention(choices[index].name); return;
              }
            }
            if (e.key === "Escape" && running) stop();
            if (e.key === "Enter" && !e.shiftKey && !e.altKey && (!sendWithMod || e.ctrlKey || e.metaKey)) {
              e.preventDefault(); report(send());
            }
          }}/>
        <div className="composer-tools">
          <Popup label="提及成员" trigger={<AtSign/>} above>
            {members.map(bot => <Action key={bot.id} icon={<Avatar bot={bot} size={19}/>} onClick={() => mention(bot.name)}>{bot.name}</Action>)}
          </Popup>
          <div className="spacer"/>
          <Popup label="讨论模式" className="model-trigger" above align="end"
            trigger={mode === "single" ? "只讨论一轮" : rounds ? "发送并讨论" : "仅发消息"}>
            <Action checked={mode === "all"} onClick={() => setMode("all")}>发送并讨论</Action>
            <Action checked={mode === "single"} onClick={() => setMode("single")}>只讨论一轮</Action>
            <Action checked={!rounds} onClick={() => setMode("message")}>仅发消息</Action>
            <div className="menu-note">点名时只由指定成员讨论一轮。达到上限后，由主持人总结。</div>
          </Popup>
          {running ? <IconButton label="停止讨论" className="send-button" onClick={stop}><Square size={13} fill="currentColor"/></IconButton> :
            <IconButton label="发送到群聊" className="send-button" disabled={isolated || !text.trim() || sending || !connected || rounds && pending || prompt.pasteMissing}
              onClick={() => report(send())}><ArrowUp/></IconButton>}
        </div>
      </div>
    </div>
  </div>;
}
