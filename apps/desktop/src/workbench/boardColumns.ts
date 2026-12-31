import { providerNames, worktreeName } from "./tabs";
import { defaultWorkspaceView, matchesWorkspace, stageGroups, workspaceGroups } from "./workspaceList";
import { isRequestFilter, requestLabels, type RequestStatus } from "./sessionRequests";

import type { BoardFilter } from "./boardFilters";
export type { BoardFilter } from "./boardFilters";
export type BoardRow = ReturnType<typeof filterBoard>[number]["rows"][number];

function normalize(text: string) {
  return text.normalize("NFKC").toLowerCase().replaceAll("\\", "/");
}

// The board sees all projects, even while the sidebar is collapsed or filtered.
// Index once per snapshot so typing doesn't repeat the activity joins or sorting.
export function boardColumns(snap: Parameters<typeof workspaceGroups>[0], pinned: string[], unread: string[], followUp: string[] = []) {
  const groups = workspaceGroups(snap, {
    pinned, followUp, collapsed: [], workspaceView: { ...defaultWorkspaceView, sortBy: "recent", groupBy: "stage" },
  }, unread);
  const messages = new Set(unread);
  return stageGroups.map(group => {
    const items = groups.find(g => g.id === group.id)?.rows ?? [];
    const rows = items.map(row => {
      const { wt, project } = row;
      const waiting = new Map<string, RequestStatus[]>();
      for (const { target, gate, status } of row.requests) {
        const source = "sessionId" in target ? "session:" + target.sessionId :
          gate && (gate.sourceType === "session" || gate.sourceType === "teamwork") ? gate.sourceType + ":" + gate.sourceId : undefined;
        if (!source) continue;
        const statuses = waiting.get(source) ?? [];
        statuses.push(status);
        waiting.set(source, statuses);
      }
      const conversations = [...row.sessions, ...row.rooms].map(item => {
        const title = "topic" in item ? item.name : item.title;
        const provider = "topic" in item ? "群聊" : providerNames[item.providerId];
        const statuses = waiting.get(("topic" in item ? "teamwork:" : "session:") + item.id) ?? [];
        const issue = "topic" in item ? undefined : row.issues.get(item.id);
        const running = item.status === "running" && !statuses.length && ("topic" in item || item.surface !== "cli");
        return { item, title, unread: messages.has(item.id), running, statuses, issue,
          index: normalize([title, provider, issue, ...statuses].join(" ")) };
      }).sort((a, b) => Number(b.unread) - Number(a.unread) || Number(b.running) - Number(a.running) ||
        b.item.updatedAt.localeCompare(a.item.updatedAt));
      const index = normalize([project.name, worktreeName(wt), project.isGitRepo ? wt.branch : "本地文件夹",
        wt.comment, wt.path, group.label].join(" "));
      return { ...row, index, conversations };
    });
    return { ...group, rows };
  });
}

export function filterBoard(columns: ReturnType<typeof boardColumns>, query: string, projectId: string, filter: BoardFilter) {
  const words = normalize(query).trim().split(/\s+/).filter(Boolean);
  const subtype = isRequestFilter(filter) ? requestLabels[filter] : undefined;
  return columns.map(({ stage, label, rows }) => ({
    stage, label, total: rows.length,
    rows: rows.flatMap(row => {
      if (projectId && row.project.id !== projectId || !matchesWorkspace(row, filter)) return [];
      // Expose the exact conversation that matched. Never combine terms from unrelated chats.
      const remaining = words.filter(word => !row.index.includes(word));
      const conversation = row.conversations.find(chat =>
        (filter !== "running" && filter !== "unread" || chat[filter]) &&
        (filter !== "pending" || chat.statuses.length > 0) && (!subtype || chat.statuses.includes(subtype)) &&
        (filter !== "exception" || chat.issue) &&
        remaining.every(word => chat.index.includes(word)));
      if (remaining.length && !conversation) return [];
      const requests = subtype ? row.requests.filter(r => r.status === subtype) : row.requests;
      return [{ ...row, requests, decision: requests[0]?.target, conversation }];
    }),
  }));
}
