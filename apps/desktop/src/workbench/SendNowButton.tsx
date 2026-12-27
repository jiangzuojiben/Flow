import { CircleStop, CornerDownRight, Send } from "lucide-react";
import type { AgentSessionRecord, QueuedPrompt, SendNow } from "@flow/shared";
import { flow, report, show } from "./actions";

const actions = {
  steer: { label: "补充指令", hint: "立即补充指令，当前回合继续运行", Icon: CornerDownRight },
  interrupt: { label: "停止后发送", hint: "停止当前回合，再单独发送这条消息", Icon: CircleStop },
  send: { label: "立即发送", hint: "只发送这条消息，其他待发消息保持暂停", Icon: Send },
};

export function SendNowButton({ session, item, disabled, send }: {
  session: AgentSessionRecord;
  item?: QueuedPrompt;
  disabled: boolean;
  send: (target: SendNow) => Promise<void>;
}) {
  const turn = session.turn;
  if (session.surface !== "chat" || session.activeTerminalId) return null;
  if (turn?.sendingId) return item?.id === turn.sendingId ? <small role="status">发送中…</small> : null;
  const kind = session.status === "running" ? turn?.action
    : session.status === "idle" || session.status === "error" ? "send" : undefined;
  if (!kind) return item ? null : <small className="queue-only" title="当前回合暂不接受即时消息">仅可排队</small>;
  const { label, hint, Icon } = actions[kind];
  const submit = () => {
    if (kind === "send") return report(send({ kind }));
    if (!turn) return;
    if (kind === "steer") return report(send({ kind, turnId: turn.id }));
    // Capture the original turn and item, even as the dialog stays open over
    // a natural completion, a new turn, an edit, or a switch to the CLI.
    show({
      type: "confirm", title: "停止当前回合并发送？", accept: "停止并发送",
      message: "当前回复会中断，已经执行的命令和文件改动不会撤销。停止后只发送这条消息，其余待发消息将暂停。",
      run: async () => {
        const current = flow().snapshot.agentSessions.find(s => s.id === session.id);
        if (!flow().connected || current?.surface !== "chat" || current.turn?.id !== turn.id ||
            current.turn.action !== kind || item && !current.queue?.items.some(q => q.id === item.id && q.revision === item.revision))
          throw new Error("回合或消息已变更，请返回聊天重新确认。");
        await send({ kind, turnId: turn.id, confirmed: true });
      },
    });
  };
  return <button className={"send-now " + kind} type="button" disabled={disabled} aria-label={label}
    title={hint} onClick={event => { if (event.detail <= 1) submit(); }}><Icon size={14}/><span>{label}</span></button>;
}
