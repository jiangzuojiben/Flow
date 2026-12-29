import { useEffect, useState } from "react";
import { ArrowUpRight, CalendarDays, RefreshCw } from "lucide-react";
import type { FlowCommandResultMap } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { flow, openChat } from "./actions";
import { providerNames, worktreeName } from "./tabs";
import { Action, Modal } from "./ui";
import "./localUsage.css";

type Row = FlowCommandResultMap["usage.history"]["rows"][number];

function usageDays(rows: Row[]) {
  const days = new Map<string, Map<string, Row>>();
  for (const row of rows) {
    if (!days.has(row.date)) days.set(row.date, new Map());
    days.get(row.date)!.set(row.sessionId, row);
  }
  return [...days].map(([date, sessions]) => ({ date, rows: [...sessions.values()] }));
}

function bySession(rows: Row[]) {
  const sessions = new Map<string, Row>();
  for (const row of rows) {
    const total = sessions.get(row.sessionId);
    if (!total) sessions.set(row.sessionId, { ...row });
    else {
      total.turns += row.turns;
      total.characters += row.characters;
      total.timedTurns += row.timedTurns;
      if (row.durationMs !== null) total.durationMs = (total.durationMs ?? 0) + row.durationMs;
    }
  }
  return [...sessions.values()].sort((a, b) => (b.durationMs ?? -1) - (a.durationMs ?? -1) || b.turns - a.turns);
}

function day(offset: number) {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-");
}

function summary(rows: Row[]) {
  const turns = rows.reduce((n, row) => n + row.turns, 0);
  const chars = rows.reduce((n, row) => n + row.characters, 0);
  const timed = rows.reduce((n, row) => n + row.timedTurns, 0);
  const ms = rows.reduce((n, row) => n + (row.durationMs ?? 0), 0);
  const duration = !timed ? "未知" : (ms < 60000 ? (ms / 1000).toFixed(1) + " 秒" :
    Math.floor(ms / 60000) + " 分 " + Math.floor(ms / 1000) % 60 + " 秒") + (timed < turns ? `（仅 ${timed} 轮）` : "");
  return `${turns} 轮 · 回复 ${chars.toLocaleString()} 字符 · 耗时 ${duration}`;
}

export function UsageAction({ open }: { open: () => void }) {
  return <Action icon={<CalendarDays/>} onClick={open}>本地用量历史</Action>;
}

export function LocalUsage({ close }: { close: () => void }) {
  const snapshot = useFlowStore(s => s.snapshot);
  const connected = useFlowStore(s => s.connected);
  const server = useFlowStore(s => s.serverUrl);
  const [project, setProject] = useState(() => flow().selectedProjectId ?? "");
  const [from, setFrom] = useState(() => day(-6));
  const [to, setTo] = useState(() => day(0));
  const [refresh, setRefresh] = useState(0);
  const [combined, setCombined] = useState(false);
  const [result, setResult] = useState<{ key: string; rows?: Row[] }>();
  const key = JSON.stringify([server, project, from, to, refresh]);
  const invalid = !from || !to || from > to || Date.parse(to) - Date.parse(from) >= 31 * 86400000;
  useEffect(() => {
    setResult(undefined);
    if (!connected || invalid) return;
    const controller = new AbortController();
    const { signal } = controller;
    void flow().dispatchCommand({ type: "usage.history", projectId: project || undefined, from, to }, signal)
      .then(({ rows }) => { if (!signal.aborted) setResult({ key, rows }); },
        () => { if (!signal.aborted) setResult({ key }); });
    return () => controller.abort();
  }, [key, connected, invalid]);
  const projects = new Map(snapshot.projects.map(p => [p.id, p]));
  const sessions = new Map(snapshot.agentSessions.map(s => [s.id, s]));
  const trees = new Map(snapshot.worktrees.map(w => [w.id, w]));
  const days = usageDays((result?.key === key ? result.rows ?? [] : []).filter(r => {
    const session = sessions.get(r.sessionId);
    return session?.projectId === r.projectId && session.worktreeId === r.worktreeId &&
      trees.get(r.worktreeId)?.projectId === r.projectId && (!project || r.projectId === project) &&
      r.date >= from && r.date <= to;
  }));
  const all = days.flatMap(d => d.rows);
  const totals = bySession(all);
  const sections = combined ? [{ date: "", rows: totals }] : days;
  return <Modal title="本地用量历史" close={close} width={660}>
    <div className="form-body local-usage">
      <div className="usage-filters">
        <label>项目<select data-autofocus value={project} onChange={e => setProject(e.target.value)}>
          <option value="">全部项目</option>
          {snapshot.projects.map(p => <option key={p.id} value={p.id}>{p.name} · {p.repoPath}</option>)}
          {project && !projects.has(project) && <option value={project}>项目已移除</option>}
        </select></label>
        <label>开始日期<input type="date" value={from} onChange={e => setFrom(e.target.value)}/></label>
        <label>结束日期<input type="date" value={to} onChange={e => setTo(e.target.value)}/></label>
        <button className="secondary" onClick={() => { setFrom(day(-6)); setTo(day(0)); }}>近 7 天</button>
        <button className="icon-btn" aria-label="刷新本地用量" disabled={!connected || invalid}
          onClick={() => setRefresh(n => n + 1)}><RefreshCw/></button>
      </div>
      <p className="modal-sub">按本地发起日汇总 Flow 保留的已完成聊天，排除导入消息、分叉继承的消息和模拟会话。耗时为各轮用时之和。</p>
      <p>消耗令牌数未知 · 费用估算未知（无单价）</p>
      <p className="modal-sub">回复字符数和最近上下文令牌数均不代表累计消耗。账户额度请查看配额面板。</p>
      {invalid ? <p role="alert">请选择有效日期范围，最多 31 天。</p>
        : !connected ? <p role="status">运行时已断开</p>
        : result?.key !== key ? <p role="status">正在读取本地记录…</p>
        : !result.rows ? <p role="alert">无法读取用量，请稍后刷新。</p>
        : !all.length ? <p role="status">所选范围暂无已完成的聊天记录。</p> : <>
          <div className="usage-switch">
            <strong role="status">合计 {totals.length} 个会话 · {summary(all)}</strong>
            <button className="secondary" aria-pressed={combined} onClick={() => setCombined(!combined)}>按会话汇总</button>
          </div>
          <div className="usage-days">
            {sections.map(({ date, rows }) => <section key={date} aria-label={date || "会话汇总"}>
              <h3>{date ? <><time dateTime={date}>{date}</time>{rows.length} 个会话 · {summary(rows)}</>
                : "所选日期内的会话 · 按已记录耗时从长到短"}</h3>
              {rows.map(row => {
                const s = sessions.get(row.sessionId)!;
                const usage = s.contextUsage;
                return <button type="button" key={s.id} onClick={() => {
                  const live = flow().snapshot.agentSessions.find(a => a.id === s.id);
                  if (!flow().connected || server !== flow().serverUrl || live?.worktreeId !== row.worktreeId ||
                      live.projectId !== row.projectId) return;
                  close();
                  openChat(s.worktreeId, s.id);
                }}>
                  <span><strong>{s.title}</strong> · {providerNames[s.providerId]} <ArrowUpRight size={13}/></span>
                  <small>{projects.get(s.projectId)?.name} / {worktreeName(trees.get(s.worktreeId)!)} · #{s.id.slice(0, 8)}</small>
                  <span>{summary([row])}</span>
                  {usage && s.status === "idle" && s.lastTurnCompletedAt && new Date(s.lastTurnCompletedAt).toLocaleDateString() ===
                    new Date(row.date + "T00:00:00").toLocaleDateString() &&
                    <small>最近上下文 {usage.estimated && "约 "}{usage.usedTokens.toLocaleString()} 令牌</small>}
                </button>;
              })}
            </section>)}
          </div>
        </>}
    </div>
  </Modal>;
}
