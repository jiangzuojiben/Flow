import { useEffect, useState } from "react";
import { Bell, BellOff, Flag, FlagOff } from "lucide-react";
import { toggleFollowUp } from "./activity";
import { useDesk } from "./desk";
import { Action } from "./ui";

export function useMuteLabel(id: string) {
  const until = useDesk(s => s.prefs.mutedUntil[id]);
  const [, refresh] = useState(0);
  useEffect(() => {
    if (!until || until <= Date.now()) return;
    const timer = setTimeout(() => refresh(n => n + 1), until - Date.now() + 1);
    return () => clearTimeout(timer);
  }, [until]);
  return until > Date.now() ? "普通通知已静音至 " + new Date(until).toLocaleString("zh-CN", {
    month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
  }) : undefined;
}

export function WorkspaceReminders({ id, followUp, mute }: { id: string; followUp: boolean; mute?: string }) {
  const setMute = (hours: number) => {
    const { configure, prefs } = useDesk.getState();
    configure({ mutedUntil: { ...prefs.mutedUntil, [id]: Date.now() + hours * 3_600_000 } });
  };
  return <>
    <Action icon={followUp ? <FlagOff/> : <Flag/>} onClick={() => toggleFollowUp(id)}>
      {followUp ? "取消稍后跟进" : "稍后跟进"}
    </Action>
    {mute ? <Action icon={<Bell/>} title={mute} onClick={() => setMute(0)}>恢复普通通知</Action> :
      [1, 24].map(hours => <Action key={hours} icon={<BellOff/>} title="不影响未读、审批和提问"
        onClick={() => setMute(hours)}>静音普通通知 {hours} 小时</Action>)}
  </>;
}
