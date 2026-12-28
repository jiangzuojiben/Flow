import { ArrowRightLeft, LoaderCircle, MessageSquare, SquareTerminal } from "lucide-react";
import { canLaunch, type AgentSessionRecord } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { report, switchSurface } from "./actions";
import { queueRequest, useBuffers, useDesk, useSending } from "./desk";
import { shortcutTitle } from "./keybindings";
import { surfaceAction, type DraftTab } from "./tabs";
import { Action } from "./ui";

export function SurfaceSwitch({ chat, wtId, menu }: {
  chat: DraftTab | AgentSessionRecord; wtId: string; menu?: boolean;
}) {
  const agent = useFlowStore(s => s.snapshot.installedAgents.find(a => a.providerId === chat.providerId));
  const connected = useFlowStore(s => s.connected);
  const switching = useFlowStore(s => s.switchingSurface);
  const active = useFlowStore(s => s.switchingSessionId === chat.id);
  const approval = useFlowStore(s => s.snapshot.agentApprovals?.some(a => a.sessionId === chat.id));
  const sending = useSending(s => s.ids.has(chat.id));
  const reading = useSending(s => !!s.reading[chat.id]);
  const draft = useBuffers(s => s.prompts[chat.id]);
  const keys = useDesk(s => s.prefs.shortcuts);
  const plan = surfaceAction(chat, agent, { sending, reading, approval, pendingReceipt: !!draft && !!queueRequest(draft) });
  const fromCli = plan.target === "chat";
  if ("kind" in chat && chat.recoveryOnly || !agent || !(fromCli ? agent.supportsStructuredChat : agent.supportsInteractiveCli)) return null;
  const blocked = !connected ? "等待连接本地运行时。" : switching ? "正在切换会话，请稍候。" : plan.blocked;
  const note = !canLaunch(agent, plan.target) ? "当前打开方式不可用，请检查智能体设置。" :
    plan.detail + (draft && !plan.separate ? fromCli ? "已保留聊天草稿。" : "草稿会留在聊天中，不会发送到终端。" : "");
  const title = shortcutTitle(plan.label, "switchSurface", keys) + "\n" + (blocked || note);
  const tab = "kind" in chat ? chat : { kind: "session" as const, id: chat.id };
  const run = () => report(switchSurface(wtId, tab));
  const icon = active ? <LoaderCircle size={13} className="animate-spin"/> :
    fromCli ? <MessageSquare size={13}/> : <SquareTerminal size={13}/>;
  if (menu) return <Action icon={icon} title={title} shortcut="switchSurface" disabled={!!blocked} onClick={run}>
    {plan.label}
  </Action>;
  return <button type="button" className="back-chat surface-switch" aria-label={plan.label} title={title}
    aria-busy={active} disabled={!!blocked} onClick={run}>
    {icon}<span>{active ? "切换中…" : fromCli ? plan.label : plan.separate ? "新建 CLI" : "切换至 CLI"}</span>
    {!active && !plan.separate && <ArrowRightLeft size={11} className="surface-arrows"/>}
  </button>;
}
