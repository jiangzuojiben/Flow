import type { AgentPermission } from "./agents.ts";

// Check the whole request, including constraints below the first line. Do not
// try to infer whether an arbitrary agent suggestion is safe to execute.
export function readOnlyRequest(text: string, policy?: AgentPermission) {
  return policy === "plan_readonly" || /^[ \t]*\/plan\b/im.test(text) ||
    /(?:只|仅)(?:需|要|做|进行)?(?:分析|规划|评估|审查|审阅|讨论|解释|列出|给出?方案|提供方案)/.test(text) ||
    /(?:^|[\s，。；：])只读(?:模式|规划|分析|评审|[\s，。；：]|$)/m.test(text) ||
    /(?:不要?|不用|不许|不得|不需要?|别|禁止|无需)\s*(?:直接|实际|进行|做任何)?(?:改(?!变)|修改|更改|变更|动代码|动文件|动手|写入|写代码|实施|实现|执行|运行|落地)/.test(text) ||
    /(?:^|[\s，。；：])(?:请)?(?:暂缓|推迟|等我确认后?再|确认后再)\s*(?:执行|实施|修改|动手|写入|运行|改代码)/m.test(text) ||
    /\b(?:hold off on|wait for (?:my )?(?:approval|confirmation) before)\s+(?:edit|writ|chang|modif|implement|execut|run)/i.test(text) ||
    /\b(?:(?:analysis|plan(?:ning)?|review)[ -]only|(?:only|just)\s+(?:analy[sz]e|plan|review|explain))\b/i.test(text) ||
    /(?:^[ \t]*|\b(?:stay|remain|strictly|keep (?:it|this))\s+)read[ -]only\b|\bread[ -]only\s+(?:analysis|review|audit|mode)\b/im.test(text) ||
    /\b(?:do not|don['’]t|never|without|no)\s+(?:edit|writ|chang|modif|implement|execut|run|touch)/i.test(text);
}

// Both the composer and the server decide from the direct human request,
// never the history or a system prompt prepended for a provider.
export function suggestiblePrompt(text: string, policy?: AgentPermission) {
  const request = text.trim();
  return !!request && !request.startsWith("/") && !readOnlyRequest(request, policy) &&
    !/^(?:好的?|好了|可以了|谢了|谢谢(?:你|啦|了)?|多谢|不用了|结束|到此为止|就这样|thanks?(?: you)?|thank you|done|stop|ok(?:ay)?)[.。！!，,～~\s]*$/i.test(request);
}

export function canSampleCodex(text: string, policy: AgentPermission) {
  return (policy === "ask" || policy === "auto" || policy === "worktree_write" || policy === "full-access") &&
    suggestiblePrompt(text, policy);
}

// Keep one visible, editable user message. Markup, protocol responses and
// invisible characters can hide the actual text behind a short preview.
export function promptSuggestion(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const text = value.trim().replace(/^(?:"([^"]+)"|“([^”]+)”|‘([^’]+)’)$/, "$1$2$3").trim();
  if (!text || text.length > 240 || text.split(/\s+/).length > 28 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text) ||
      /^(?:NO_PREDICTION\b|null\b|undefined\b|none\b|[\[{/@!$#<>\x60]|~~~|[-+*•]\s|\d+[.)]\s)/i.test(text) ||
      /^(?:assistant|user|system|prediction|(?:predicted )?(?:next )?(?:user )?(?:suggestion|message|prompt)|follow[- ]?up|预测(?:消息)?|建议|用户|助手)\s*[:：]/i.test(text) ||
      /<\/?(?:think(?:ing)?|thought|analysis|assistant|system|tool_call|suggestion)\b/i.test(text)) return;
  // Discard repeated sentences or a provider stuck in a generation loop.
  const compact = text.normalize("NFKC").toLowerCase().replace(/[\s\p{P}]/gu, "");
  if (/^(.{6,}?)\1+$/u.test(compact) || /(.{6,}?)\1{2,}/u.test(compact)) return;
  return text;
}
