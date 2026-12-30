import { create } from "zustand";
import type { AgentApproval, AppStateSnapshot, DecisionGateRecord } from "@flow/shared";

export type AnswerDraft = { selected: string[]; other: string };
export const requestKey = (r: Pick<AgentApproval, "sessionId" | "id">) => JSON.stringify([r.sessionId, r.id]);
const gateKey = (g: DecisionGateRecord) => JSON.stringify([g.projectId, g.sourceType, g.sourceId, g.id]);

// Answers and decision notes may contain secrets. Keep them separate from
// persisted composer drafts and only for the lifetime of their live request.
function pendingDrafts<T>() {
  const useValues = create<Map<string, T>>(() => new Map());
  function useDraft(key: string) {
    const value = useValues(values => values.get(key));
    const update = (next: T) => useValues.setState(values => new Map(values).set(key, next), true);
    return [value, update] as const;
  }
  function retain(keys: () => string[]) {
    const current = useValues.getState();
    if (!current.size) return;
    const live = new Set(keys());
    const kept = new Map([...current].filter(([key]) => live.has(key)));
    if (kept.size !== current.size) useValues.setState(kept, true);
  }
  return { useDraft, retain };
}

const questions = pendingDrafts<AnswerDraft[]>();
const questionSteps = pendingDrafts<number>();
const decisions = pendingDrafts<string>();

export function useQuestionDraft(request: AgentApproval) {
  const key = requestKey(request);
  const [saved, setDraft] = questions.useDraft(key);
  // A delayed auto-advance changes only the page, never a stale answer.
  const [step = 0, setStep] = questionSteps.useDraft(key);
  const draft = saved ?? request.questions?.map(() => ({ selected: [] as string[], other: "" })) ?? [];
  const update = (index: number, next: AnswerDraft) => setDraft(draft.map((r, i) => i === index ? next : r));
  return { draft, update, step, setStep };
}

export function useDecisionDraft(gate: DecisionGateRecord) {
  const [note, setNote] = decisions.useDraft(gateKey(gate));
  return [note ?? "", setNote] as const;
}

export function retainPendingDrafts(snapshot: AppStateSnapshot) {
  const openQuestions = () => (snapshot.agentApprovals ?? []).filter(r => r.questions).map(requestKey);
  questions.retain(openQuestions);
  questionSteps.retain(openQuestions);
  decisions.retain(() => snapshot.decisionGates.filter(g => g.status === "needs_you").map(gateKey));
}
