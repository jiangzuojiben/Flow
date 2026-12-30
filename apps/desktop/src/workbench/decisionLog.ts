import { useMemo } from "react";
import { create } from "zustand";
import type { AgentApproval, AgentSessionRecord } from "@flow/shared";
import type { AnswerDraft } from "./pendingDrafts";

// Store a small, display-only receipt in the renderer. Nothing from this
// module is a message, command, draft or live request identifier.
type Session = Pick<AgentSessionRecord, "projectId" | "worktreeId" | "id">;
export type AgentReply = AnswerDraft[] | string | null;
export const choiceLabel = (label: string) => label.replace(/\s*[(（](?:recommended|推荐)[)）]\s*$/i, "") || label;
const outcomes = ["已回答", "已跳过", "已允许一次", "已允许", "已拒绝", "已取消", "已处理", "已失效", "已处理或撤回", "结果未核实"] as const;
type Outcome = typeof outcomes[number];
type Item = { text: string; choices: string[]; custom: boolean; omitted?: boolean };
type Receipt = { at: number; outcome: Outcome; questions: Item[]; messageId?: string };
export type DecisionLog = { records: Receipt[]; temporary?: boolean };
const limit = 30;
const useLogs = create<Map<string, DecisionLog>>(() => new Map());
const prefix = (server: string) => "flow.decisions.v1." + new URL(server).origin + ".";
export const decisionLogKey = (server: string, s: Session) => prefix(server) + JSON.stringify([s.projectId, s.worktreeId, s.id]);

// Only short, ordinary question/choice text may leave the live form. Reject
// commands, URLs, credentials and opaque tokens as a whole, before truncation.
function safeText(value: string, length: number) {
  if (typeof value !== "string" || value.length > length ||
      !/^[\p{L}\p{N}\p{M} .,，。?？!！、：()（）「」“”‘’'_\-+]+$/u.test(value) ||
      /secret|credential|token|passw(or)?d|bearer|authorization|(?:api|private|access)[-_ ]?key|\b(?:sk-|ghp_|AKIA)|密钥|密码|口令|令牌|凭证|验证码|私钥|身份证|[\da-z_-]{24,}|\d{6}/i.test(value))
    return "";
  return value.trim();
}

function resolvedOutcome(request: AgentApproval, reply: AgentReply): Outcome {
  if (request.questions) return Array.isArray(reply) ? "已回答" : "已跳过";
  if (!reply || reply === "cancel") return "已取消";
  const kind = request.options.find(o => o.optionId === reply)?.kind;
  if (kind === "allow_once") return "已允许一次";
  if (kind === "allow_always") return "已允许";
  if (kind === "reject_once" || kind === "reject_always") return "已拒绝";
  return "已处理";
}

export function decisionSummary(request: AgentApproval, reply: AgentReply, resolved: boolean | "gone" | undefined, messageId?: string): Receipt {
  const outcome = resolved === true ? resolvedOutcome(request, reply) : resolved === false ? "已失效" :
    resolved === "gone" ? "已处理或撤回" : "结果未核实";
  const questions = (request.questions ?? []).map((q, index) => {
    const answer = outcome === "已回答" && Array.isArray(reply) ? reply[index] : undefined;
    const text = safeText(q.question, 320);
    // Match explicit checkboxes/radios only. A typed answer can coincide
    // with an option label and must still never be stored as a selection.
    const choices = text && answer ? q.options.filter(o => answer.selected.includes(o.label))
      .map(o => safeText(choiceLabel(o.label), 80)).filter(Boolean) : [];
    const omitted = answer && choices.length < answer.selected.length;
    return { text, choices, custom: !!answer?.other.trim(), omitted: omitted || undefined };
  });
  return { at: Date.now(), outcome, questions, ...(messageId && { messageId }) };
}

export function readDecisionLog(key: string): DecisionLog {
  try {
    const records = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (Array.isArray(records)) return { records: records.slice(0, limit).map(({ at, outcome, questions, messageId }: Receipt) => {
      if (!Number.isFinite(at) || !Number.isFinite(new Date(at).getTime()) || !outcomes.includes(outcome)) throw new Error();
      const anchor = typeof messageId === "string" && /^[\w-]{1,128}$/.test(messageId) ? { messageId } : {};
      return { at, outcome, ...anchor, questions: questions.slice(0, 16).map(({ text, choices, custom, omitted }) => {
        const question = safeText(text, 320);
        const answered = outcome === "已回答";
        return { text: question, custom: answered && custom === true, omitted: answered && omitted === true || undefined,
          choices: answered && question ? choices.slice(0, 24).map(c => safeText(c, 80)).filter(Boolean) : [] };
      }) };
    }) };
  } catch { /* Unavailable or malformed local storage must not block interaction. */ }
  return { records: [] };
}

export function useDecisionLog(key?: string): DecisionLog {
  const log = useLogs(s => key ? s.get(key) : undefined);
  return useMemo(() => log ?? (key ? readDecisionLog(key) : { records: [] }), [key, log]);
}

export function recordDecision(key: string, receipt: Receipt) {
  const prior = useLogs.getState().get(key) ?? readDecisionLog(key);
  const log: DecisionLog = { records: [receipt, ...prior.records].slice(0, limit) };
  try { localStorage.setItem(key, JSON.stringify(log.records)); }
  catch { log.temporary = true; }
  useLogs.setState(s => new Map(s).set(key, log), true);
}

export function retainDecisionLogs(server: string, sessions: Session[]) {
  const scope = prefix(server);
  const live = new Set(sessions.map(s => decisionLogKey(server, s)));
  const expired = (key: string) => key.startsWith(scope) && !live.has(key);
  const kept = new Map(useLogs.getState());
  for (const key of kept.keys()) if (expired(key)) kept.delete(key);
  if (kept.size !== useLogs.getState().size) useLogs.setState(kept, true);
  try {
    for (const key of Object.keys(localStorage)) if (expired(key)) localStorage.removeItem(key);
  } catch { /* Storage may be disabled. */ }
}
