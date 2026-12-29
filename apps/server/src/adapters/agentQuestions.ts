import type { AgentQuestion } from "@flow/shared";
import type { AgentApprovals } from "./agentApprovals.js";
import { records, stringValue } from "./agentRpc.js";

// Question IDs belong to the CLI and never become frontend form field names.
// Answer sets follow the original question order until they are sent back.
export async function askQuestions(
  provider: "claude" | "codex" | "qwen-code" | "antigravity", sessionId: string, raw: unknown, approvals: AgentApprovals, signal: AbortSignal,
) {
  if (!Array.isArray(raw) || !raw.length || raw.length > 16 || JSON.stringify(raw).length > 48000) return null;
  const questions: AgentQuestion[] = [];
  const ids = new Set<string>();
  for (const q of records(raw)) {
    const header = stringValue(q.header);
    const question = stringValue(q.question) || header;
    const id = provider === "claude" ? question : provider === "codex" ? stringValue(q.id) : String(questions.length);
    // Secret fields require a dedicated credential surface. Never turn one
    // into an ordinary chat form or log it in a conversation.
    if (!question.trim() || !id || ids.has(id) || q.isSecret || question.length > 4096) return null;
    ids.add(id);
    if (q.options != null && (!Array.isArray(q.options) || q.options.length > 24)) return null;
    const options = records(q.options).map(o => ({
      label: stringValue(o.label), description: stringValue(o.description), preview: stringValue(o.preview) || undefined,
    }));
    if (options.some(o => !o.label.trim() || o.label.length > 512) ||
        new Set(options.map(o => o.label)).size !== options.length) return null;
    if (!options.length && provider === "antigravity") return null;
    questions.push({ header, question, options, multiple: (provider === "claude" || provider === "qwen-code") && q.multiSelect === true,
      allowOther: provider !== "antigravity" && !(provider === "codex" && options.length && q.isOther === false) });
  }
  const answers = await approvals.ask(sessionId, questions, signal);
  if (!answers) return null;
  return Object.fromEntries([...ids].map((id, index) => [id, provider === "codex"
    ? { answers: answers[index] } : provider === "qwen-code" ? answers[index].join(", ")
    : questions[index].multiple ? answers[index] : answers[index][0]]));
}
