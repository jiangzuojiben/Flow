import { useEffect, useMemo } from "react";
import { create } from "zustand";
import { messageRevision, type AgentPermission, type SessionMessageRecord, type WorktreeRecord } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { nextPrompt, promptKey, recentTurns } from "./nextPrompt";

type Seen = { scope: string; reply: string; key: string; action: "shown" | "accepted" | "dismissed" };
const storageKey = "flow.promptPredictions.v1";
const limit = 256;

// Keep only short fingerprints for this window, never prompts, server URLs,
// draft text or model output. Session storage also survives a renderer reload.
function fingerprint(content: string) {
  return messageRevision({ content, createdAt: "", role: "" });
}

function restore(): Seen[] {
  try {
    const rows = JSON.parse(sessionStorage.getItem(storageKey) ?? "[]");
    if (Array.isArray(rows)) return rows.slice(-limit).filter(row => row &&
      typeof row.scope === "string" && typeof row.reply === "string" &&
      typeof row.key === "string" && ["shown", "accepted", "dismissed"].includes(row.action));
  } catch { /* Storage may be unavailable. */ }
  return [];
}

export const usePredictionHistory = create(() => ({ seen: restore() }));

function remember(entry: Seen) {
  const { seen } = usePredictionHistory.getState();
  if (seen.some(row => row.scope === entry.scope && row.reply === entry.reply &&
      (row.action !== "shown" || (row.key === entry.key && entry.action === "shown")))) return;
  const next = seen.filter(row => row.scope !== entry.scope || row.reply !== entry.reply || row.key !== entry.key);
  next.push(entry);
  const bounded = next.slice(-limit);
  usePredictionHistory.setState({ seen: bounded });
  try { sessionStorage.setItem(storageKey, JSON.stringify(bounded)); } catch { /* Still remembered in memory. */ }
}

export function usePromptPrediction(messages: SessionMessageRecord[] | undefined,
  policy: AgentPermission, enabled: boolean, git?: WorktreeRecord) {
  const server = useFlowStore(s => s.serverUrl);
  const diff = useFlowStore(s => enabled && git && s.activeDiff?.worktreeId === git.id &&
    s.activeDiff.branch === git.branch ? s.activeDiff : null);
  const root = git?.path;
  const seen = usePredictionHistory(s => s.seen);
  const candidate = useMemo(() => {
    if (!enabled || !messages) return;
    const text = nextPrompt(messages, policy, root ? diff && { ...diff, root } : undefined);
    if (!text) return;
    const last = messages.at(-1)!;
    const scope = fingerprint(JSON.stringify([server, last.sessionId]));
    const reply = fingerprint(last.id);
    const key = fingerprint(promptKey(text));
    const recent = new Map<string, number>();
    for (let i = messages.length - 2; i >= 0 && recent.size < 2 * recentTurns; i--) {
      const message = messages[i];
      if (message.role === "assistant" && message.sessionId === last.sessionId)
        recent.set(fingerprint(message.id), recent.size + 1);
    }
    return { text, entry: { scope, reply, key, action: "shown" as const }, recent };
  }, [server, messages, policy, enabled, root, diff]);
  const visible = candidate && !seen.some(row => {
    if (row.scope !== candidate.entry.scope) return false;
    if (row.reply === candidate.entry.reply) return row.action !== "shown";
    // Escape is a stronger negative signal than moving on. Accepted edits
    // also participate via the messages actually sent, checked in nextPrompt.
    const cooldown = row.action === "dismissed" ? 2 * recentTurns : recentTurns;
    return row.key === candidate.entry.key && (candidate.recent.get(row.reply) ?? Infinity) <= cooldown;
  });
  useEffect(() => {
    if (visible) remember(candidate.entry);
  }, [candidate, visible]);
  return {
    prediction: visible ? candidate.text : undefined,
    accept: () => { if (visible) remember({ ...candidate.entry, action: "accepted" }); },
    dismissPrediction: () => { if (visible) remember({ ...candidate.entry, action: "dismissed" }); },
  };
}
