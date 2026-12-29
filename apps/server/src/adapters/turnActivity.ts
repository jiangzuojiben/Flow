import type { SessionToolEvent } from "@flow/shared";
import { records, stringValue } from "./agentRpc.js";

/** Codex turn/plan/updated and ACP plan carry snapshots, not append-only tasks. */
export function planActivity(items: unknown): SessionToolEvent | undefined {
  const steps = records(items).slice(0, 100).flatMap(entry => {
    const text = stringValue(entry.step ?? entry.content ?? entry.text).trim().slice(0, 500);
    if (!text) return [];
    const done = entry.status === "completed" || entry.completed === true;
    const active = entry.status === "inProgress" || entry.status === "in_progress";
    return [{ text, done, active }];
  });
  if (!steps.length) return;
  const current = steps.find(step => step.active && !step.done);
  const done = steps.filter(step => step.done).length;
  return {
    id: "flow:turn-plan", name: "todo_list",
    summary: [done + " / " + steps.length, current?.text].filter(Boolean).join(" · "),
    status: done === steps.length ? "done" : "running",
    outputPreview: steps.map(step => (step.done ? "✓ " : step.active ? "› " : "○ ") + step.text).join("\n").slice(0, 4000),
  };
}

/** Preserve the tail of a command's output between partial tool updates. */
export function appendToolOutput(tool: SessionToolEvent, delta: string) {
  return { ...tool, outputPreview: ((tool.outputPreview ?? "") + delta).slice(-4000) };
}
