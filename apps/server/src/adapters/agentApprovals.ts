import { randomUUID } from "node:crypto";
import type { AgentApproval, AgentQuestion } from "@flow/shared";

type Reply = string | string[][] | null;

// Permission prompts are live capabilities. They are removed on cancellation
// or process exit and never become replayable workspace history.
export class AgentApprovals {
  private pending = new Map<string, { request: AgentApproval; settle: (choice: Reply) => void }>();
  constructor(private notify: () => void) {}

  list() { return Array.from(this.pending.values(), item => item.request); }

  async request(input: Omit<AgentApproval, "id" | "questions">, signal: AbortSignal) {
    if (!input.options.length) return null;
    const reply = await this.wait(input, signal);
    return typeof reply === "string" ? reply : null;
  }

  async ask(sessionId: string, questions: AgentQuestion[], signal: AbortSignal) {
    if (!questions.length) return null;
    const reply = await this.wait({ sessionId, questions, title: questions[0].question, options: [] }, signal);
    return Array.isArray(reply) ? reply : null;
  }

  private wait(input: Omit<AgentApproval, "id">, signal: AbortSignal): Promise<Reply> {
    if (signal.aborted) return Promise.resolve(null);
    const id = randomUUID();
    return new Promise(resolve => {
      const cancel = () => settle(null);
      const settle = (choice: Reply) => {
        signal.removeEventListener("abort", cancel);
        this.pending.delete(id);
        this.notify();
        resolve(choice);
      };
      this.pending.set(id, { request: { ...input, id }, settle });
      signal.addEventListener("abort", cancel, { once: true });
      this.notify();
    });
  }

  respond(id: string, optionId: string | null) {
    const pending = this.pending.get(id);
    if (!pending) return { resolved: false };
    if (optionId !== null && !pending.request.options.some(o => o.optionId === optionId)) {
      throw new Error("此审批选项不存在");
    }
    pending.settle(optionId);
    return { resolved: true };
  }

  answer(id: string, answers: string[][]) {
    const pending = this.pending.get(id);
    if (!pending) return { resolved: false };
    const questions = pending.request.questions;
    if (!questions || !Array.isArray(answers) || answers.length !== questions.length) throw new Error("问题与回答不匹配");
    const result = questions.map((question, index) => {
      const values = answers[index];
      if (!Array.isArray(values) || !values.length || values.length > (question.multiple ? question.options.length + 1 : 1) ||
          values.some(v => typeof v !== "string" || v.length > 4096 || !v.trim())) throw new Error("请检查每个问题的回答");
      const choices = new Set(question.options.map(o => o.label));
      const custom = values.filter(v => !choices.has(v));
      if (custom.length && question.allowOther === false) throw new Error("请选择列出的选项");
      if (new Set(values).size !== values.length || custom.length > 1)
        throw new Error("每个问题只能填写一条自定义回答");
      return values;
    });
    pending.settle(result);
    return { resolved: true };
  }
}
