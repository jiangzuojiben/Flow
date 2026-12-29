import type { AppStateSnapshot } from "@flow/shared";

export function worktreeSource(value: string, projectId: string,
  snapshot: Pick<AppStateSnapshot, "teamTickets" | "localTempTickets">, branches: string[]) {
  const text = value.trim();
  if (!text) return;
  const key = text.replace(/^#/, "").toUpperCase();
  const ticket = [...snapshot.teamTickets, ...snapshot.localTempTickets].find(t =>
    t.projectId === projectId && t.id.toUpperCase() === key);
  if (ticket) return {
    title: ticket.title.slice(0, 100), source: "Flow 工单 " + ticket.id,
    branch: ticket.branch && branches.includes(ticket.branch) ? ticket.branch : undefined,
  };
  if (branches.includes(text)) return {
    title: text.split("/").at(-1)!.slice(0, 100), source: "分支 " + text, branch: text,
  };
  if (!/^https?:\/\//i.test(text)) return;
  try {
    // Never look up a remote issue or carry credentials/query tokens into the note.
    const url = new URL(text);
    const parts = url.pathname.split("/").filter(Boolean);
    const title = parts.slice(-2).join("-") || url.hostname;
    return { title: title.slice(0, 100), source: url.origin + url.pathname, remote: true };
  } catch { return; }
}
