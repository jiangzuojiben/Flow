import { replyTimeline } from "./replyTimeline";
import { promptSuggestion, type AgentPermission, type SessionMessageRecord } from "@flow/shared";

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

// This fallback never launches a CLI or sends chat history anywhere. Prefer
// the agent's explicit next step, then the last turn's artifacts or failures.
export function nextPrompt(messages: SessionMessageRecord[] | undefined, policy?: AgentPermission) {
  const reply = messages?.at(-1);
  if (!messages || !reply || reply.role !== "assistant" || reply.status !== "completed") return;
  const request = messages.findLast(m => m.role === "user");
  if (!request || request.sessionId !== reply.sessionId) return;
  const question = request.content.trim().split("\n")[0].slice(0, 600);
  const timeline = replyTimeline(reply);
  const answer = (timeline?.body ?? reply.content).slice(-4000).trim();
  if (/^(?:好(?:的|了)?|谢谢.*|不用了|结束|thanks?(?: you)?|done|stop)[.。!！\s]*$/i.test(question)) return;
  const chinese = /[\u3400-\u9fff]/.test(question.replace(/^\/plan\b/i, "").trim() || answer);
  const choose = (zh: string, en: string) => chinese ? zh : en;
  // A steer is displayed as a second user message before the same reply.
  // Keep the original constraints until the next independent request.
  const start = messages.findLastIndex(m => m.role === "user" && !m.steeredTo);
  const inputs = request.steeredTo === reply.id ? messages.slice(Math.max(start, 0)) : [request];
  if (inputs.some(m => m.role === "user" && m.sessionId === reply.sessionId && readOnlyRequest(m.content, policy)))
    return choose("请列出主要风险、验收标准和待确认事项", "List the main risks, acceptance criteria and open questions");
  const native = promptSuggestion(reply.promptSuggestion);
  if (native) return native;
  if (!answer && !reply.imageCount && !reply.toolEvents.length) return;
  const tail = answer.replace(/^\s*>.*$/gm, "").replace(/\*\*/g, "").trim();
  const offer = chinese
    ? /(?:接下来(?:我)?可以|下一步(?:建议|可以|是)?|我(?:还)?可以(?:继续)?(?:帮你)?|是否需要我)[：:，, ]*([^。\n？！!?]{3,55})[。？！!?]?\s*$/.exec(tail)
    : /(?:I can (?:also )?|Next(?: step)?:\s+|Would you like me to )([^.!?\n]{3,100})[.!?]?\s*$/i.exec(tail);
  if (offer && !/[<>{}\[\]\x60]|(?:删除|推送|发布|部署|付费|授权|delete|publish|deploy|push|pay|grant)/i.test(offer[1])) {
    const suggestion = promptSuggestion(choose("请" + offer[1].replace(/吗$/, ""), "Please " + offer[1]));
    if (suggestion) return suggestion;
  }
  const final = timeline && reply.replyParts?.some(part => part.phase === "final_answer");
  const failed = (!final && reply.toolEvents.some(t => t.status === "error")) || /(?:未通过|仍然失败|报错|测试失败|\d+ failing|tests? failed)/i.test(tail);
  if (failed) return choose("请定位失败原因，修复后重新验证", "Please diagnose the failure, fix it and rerun the checks");
  const changed = reply.toolEvents.flatMap(t => t.files ?? []).findLast(f => f.action === "add" || f.action === "update");
  const filename = changed?.path.split(/[\\/]/).at(-1);
  if (filename && /^[\p{L}\p{N}_. -]{1,64}$/u.test(filename)) {
    return choose("请检查 " + filename + " 的改动并补充测试", "Review the changes in " + filename + " and add tests");
  }
  if (reply.imageCount || /!\[[^\]]*\]\(|\.(?:png|jpe?g|webp|mp4|webm)\)/i.test(tail))
    return choose("请对照原始需求检查画面，列出还需要调整的细节", "Compare the preview with my request and list any remaining visual issues");
  if (/[?？]$/.test(tail)) return choose("你推荐哪个方案？请说明理由", "Which approach do you recommend and why?");
  if (/方案|计划|步骤|plan\b|approach/i.test(question))
    return choose("请按这个方案实现并验证", "Implement this plan and verify it");
  if (/测试|验证|回归|test\b|verify/i.test(question))
    return choose("请补充边界情况的测试并汇总结果", "Cover the edge cases and summarize the test results");
  if (/解释|什么|原因|如何|why\b|explain|how\b/i.test(question))
    return choose("请用一个具体例子说明", "Show me a concrete example");
  if (/实现|修复|更新|修改|重构|添加|优化|[a-z]+\.(?:tsx?|js|py|go)|\b(?:fix|add|update|implement|refactor)\b/i.test(question + "\n" + tail))
    return choose("请检查这次改动是否有遗漏，并运行相关测试", "Review the changes for gaps and run the relevant tests");
  return choose("请给出下一步的具体建议", "What would you recommend as the next step?");
}
