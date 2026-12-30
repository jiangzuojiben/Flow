import { useEffect, useState } from "react";
import { RefreshCw, Search } from "lucide-react";
import { useFlowStore } from "../store/useFlowStore";
import { flow, focusActiveSurface, overlayOpen, selected, show } from "./actions";
import { Timeline } from "./Chat";
import { DecisionHistory } from "./DecisionHistory";
import { useBuffers, useDesk } from "./desk";
import { inputMethodActive } from "./inputMethod";
import { matchShortcut } from "./keybindings";
import { Modal } from "./ui";

export function SessionHistory({ id, title, onDismiss }: { id: string; title: string; onDismiss?: () => void }) {
  const messages = useFlowStore(s => s.messagesBySession[id]);
  const session = useFlowStore(s => s.snapshot.agentSessions.find(a => a.id === id));
  const connected = useFlowStore(s => !!s.socketSnapshot);
  const switching = useFlowStore(s => s.switchingSessionId === id);
  const draft = useBuffers(s => !!s.prompts[id]);
  const shortcuts = useDesk(s => s.prefs.shortcuts);
  const [find, setFind] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [loading, setLoading] = useState(true);
  const read = () => {
    setLoading(true);
    void flow().fetchSessionMessages(id).finally(() => setLoading(false));
  };
  useEffect(() => { if (connected) read(); }, [id, connected]);
  const sync = async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      const count = await flow().syncSessionTranscript(id);
      setFeedback(count ? "已同步 " + count + " 条新消息" : "未发现新的本地消息");
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err));
    } finally { setSyncing(false); }
  };
  const dismiss = () => {
    if (onDismiss) return onDismiss();
    show(null);
    requestAnimationFrame(() => {
      if (!overlayOpen() && selected().tab?.id === id) focusActiveSurface();
    });
  };
  const status = !connected ? "正在重连…" : !session ? "会话已移除" : syncing ? "正在同步…" : feedback ||
    (session.surface === "cli" ? session.providerSessionId ? "已关联原生会话 · 同步不会关闭终端" : "待识别原生会话 · 同步不会关闭终端" :
      "Chat · " + (messages?.length ?? 0) + " 条消息");
  return <Modal title={"聊天记录 · " + title} width={820} close={dismiss}>
    <div className="history-body" data-autofocus tabIndex={-1} onKeyDown={e => {
      if (inputMethodActive(e.nativeEvent) || e.defaultPrevented || matchShortcut(e.nativeEvent, "global", shortcuts) !== "find") return;
      e.preventDefault();
      setFind(true);
      e.currentTarget.querySelector<HTMLInputElement>(".inline-find input")?.select();
    }}>
      <div className="history-tools">
        <span className="truncate" role="status" title={status}>{status}</span>
        {draft && <span>有聊天草稿</span>}
        <div className="spacer"/>
        <button type="button" className="secondary" disabled={!messages?.length} onClick={() => setFind(!find)}>
          <Search size={13}/>查找
        </button>
        <button type="button" className="secondary" disabled={!connected || !session || switching || syncing || session.status === "running"}
          onClick={() => void sync()}><RefreshCw size={13} className={syncing ? "animate-spin" : ""}/>同步本地记录</button>
      </div>
      <div className="history-preview">
        {messages?.length ? <Timeline messages={messages} find={find} setFind={setFind} session={session}/> : <div className="empty-note">
          {messages ? "暂无聊天记录" : loading ? "正在读取聊天记录…" :
            <button type="button" className="secondary" onClick={read}>重新读取聊天记录</button>}
        </div>}
      </div>
      {session && <DecisionHistory session={session}/>}
    </div>
  </Modal>;
}
