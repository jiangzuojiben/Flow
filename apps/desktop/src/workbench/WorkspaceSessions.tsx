import { useMemo, useState } from "react";
import { FilePenLine, SquareTerminal, Users } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import type { AppStateSnapshot } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { focusActiveSurface, overlayOpen, selected } from "./actions";
import { useBuffers, useDesk } from "./desk";
import { inputMethodActive } from "./inputMethod";
import { openFromList, useNoticeTarget } from "./notifications";
import { sessionRows, type SessionRow } from "./sessionRows";
import { recentTabs, type Layout } from "./tabs";
import { AgentIcon } from "./ui";
import "./workspaceSessions.css";

type Conversations = { rows: SessionRow[]; sessions: number; drafts: number };

export function useWorkspaceSessions(snapshot: AppStateSnapshot, unread: string[], visible: boolean) {
  const layouts = useDesk(s => s.layouts);
  // Only draft presence matters. Typing into an existing draft shouldn't rebuild the sidebar.
  const prompts = useBuffers(useShallow(s => Object.fromEntries(Object.keys(s.prompts).map(id => [id, true]))));
  const byWorktree = useMemo(() => {
    const groups = new Map<string, Conversations>();
    if (!visible) return groups;
    for (const row of sessionRows(snapshot, layouts, unread, prompts)) {
      const id = row.wt.id;
      const group = groups.get(id) ?? { rows: [], sessions: 0, drafts: 0 };
      group.rows.push(row);
      if (row.tab.kind !== "draft") group.sessions++;
      if (row.hasDraft) group.drafts++;
      groups.set(id, group);
    }
    return groups;
  }, [visible, snapshot, layouts, unread, prompts]);
  // Keep disclosure independent of project/Bot folding and changes of workspace group.
  const [expanded, setExpanded] = useState<string[]>([]);
  const toggle = (id: string) => setExpanded(ids => ids.includes(id) ? ids.filter(i => i !== id) : [...ids, id]);
  return { byWorktree, expanded, toggle };
}

export type SidebarSessions = ReturnType<typeof useWorkspaceSessions>;

function priority(row: SessionRow) {
  return row.requests.length ? 0 : row.hasDraft ? 1 : 2;
}

function orderedRows(rows: SessionRow[], layout?: Layout) {
  const rank = new Map<string, number>();
  if (layout) {
    // Visits are pane-local. Prefer the focused pane, then visits in the other
    // panes, before tabs the runtime appended without the user opening them.
    const groups = layout.groups.slice();
    const [focused] = groups.splice(layout.focused, 1);
    if (focused) groups.unshift(focused);
    for (const group of groups) {
      const visited = new Set([group.active, ...(group.recent ?? []), group.previous]);
      for (const tab of recentTabs(group)) {
        if (visited.has(tab.id)) rank.set(tab.id, rank.size);
      }
    }
    for (const tab of [...groups.flatMap(g => g.tabs), ...layout.closed]) {
      if (!rank.has(tab.id)) rank.set(tab.id, rank.size);
    }
  }
  return rows.toSorted((a, b) => priority(a) - priority(b) ||
    (rank.get(a.tab.id) ?? rank.size) - (rank.get(b.tab.id) ?? rank.size) ||
    (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") || a.tab.id.localeCompare(b.tab.id));
}

function duplicateHints(rows: SessionRow[]) {
  const titles = new Map<string, SessionRow[]>();
  for (const row of rows) {
    const title = row.title.trim().replace(/\s+/g, " ");
    const group = titles.get(title) ?? [];
    group.push(row);
    titles.set(title, group);
  }
  const hints = new Map<string, string>();
  for (const group of titles.values()) {
    if (group.length < 2) continue;
    const subtitles = new Map<string, number>();
    for (const { subtitle } of group) subtitles.set(subtitle, 1 + (subtitles.get(subtitle) ?? 0));
    const ids = new Set(group.map(row => row.tab.id.slice(-6)));
    for (const { tab, subtitle } of group) {
      const id = ids.size === group.length ? tab.id.slice(-6) : tab.id;
      const ambiguous = !subtitle || subtitles.get(subtitle) !== 1;
      hints.set(tab.id, [ambiguous && "#" + id, subtitles.size > 1 && subtitle].filter(Boolean).join(" · "));
    }
  }
  return hints;
}

function openSession({ tab, wt }: SessionRow) {
  // A gate's destination is the inbox. This list always opens its source tab.
  openFromList(tab.kind === "draft" ? { kind: "draft", id: tab.id, worktreeId: wt.id }
    : { kind: tab.kind, id: tab.id, worktreeId: wt.id, failed: false });
  requestAnimationFrame(() => {
    const current = selected();
    if (current.wt?.id === wt.id && current.tab?.id === tab.id && current.tab.kind === tab.kind &&
        !overlayOpen() && !useNoticeTarget.getState().confirmation) focusActiveSurface();
  });
}

export function WorkspaceSessionList({ id, name, rows, onCollapse }: {
  id: string; name: string; rows: SessionRow[]; onCollapse: () => void;
}) {
  const worktreeId = rows[0].wt.id;
  const layout = useDesk(s => s.layouts[worktreeId]);
  const connected = useFlowStore(s => !!s.socketSnapshot);
  const current = useFlowStore(s => s.activeNav === "workspace" && s.selectedWorktreeId === worktreeId);
  const active = current && layout?.groups[layout.focused]?.active;
  const ordered = useMemo(() => orderedRows(rows, layout), [rows, layout]);
  const hints = useMemo(() => duplicateHints(rows), [rows]);
  return <ul id={id} className="wt-sessions" aria-label={name + " 的会话和草稿"} onKeyDown={e => {
    if (e.ctrlKey || e.altKey || e.metaKey || inputMethodActive(e.nativeEvent)) return;
    if (e.key === "Escape" || e.key === "ArrowLeft") {
      e.preventDefault();
      onCollapse();
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    e.preventDefault();
    const buttons = [...e.currentTarget.querySelectorAll("button")];
    const next = e.key === "Home" ? 0 : e.key === "End" ? buttons.length - 1 :
      buttons.indexOf(e.target as HTMLButtonElement) + (e.key === "ArrowDown" ? 1 : -1);
    buttons[(next + buttons.length) % buttons.length]?.focus();
  }}>
    {ordered.map(row => {
      const { tab, title, requests, unread, hasDraft } = row;
      const hint = hints.get(tab.id);
      const status = requests.length > 1 ? requests.length + " 项待回应" : requests[0]?.status ?? row.status;
      const attached = hasDraft && tab.kind !== "draft";
      const label = [title, hint, status, attached && "有草稿", unread && "未读"].filter(Boolean).join(" · ");
      const kind = tab.kind === "draft" ? "草稿" : tab.kind === "room" ? "群聊" : "会话";
      return <li key={tab.kind + ":" + tab.id}>
        <button type="button" className="wt-session" disabled={!connected}
          aria-label={"打开" + kind + " " + label} aria-current={active === tab.id ? "page" : undefined}
          title={[label, requests.length > 1 && requests.map(r => r.status).join(" · "), !connected && "正在重连…"]
            .filter(Boolean).join("\n")}
          onClick={() => openSession(row)}>
          <span className="wt-session-icon" aria-hidden="true">
            {tab.kind === "draft" ? <FilePenLine size={13}/> : row.surface === "cli" ? <SquareTerminal size={13}/> :
              row.providerId ? <AgentIcon id={row.providerId} size={13}/> : <Users size={13}/>}
            {unread && <span className="message-dot"/>}
          </span>
          <span className="wt-session-name">
            <span className="truncate">{title}</span>
            {hint && <small className="truncate">{hint}</small>}
          </span>
          <span className="wt-session-state" data-tone={requests.length || row.attention ? "warning" :
            row.running ? "running" : tab.kind === "draft" ? "draft" : undefined}>
            <span>{status}</span>
            {attached && <span className="wt-session-draft">有草稿</span>}
          </span>
        </button>
      </li>;
    })}
  </ul>;
}
