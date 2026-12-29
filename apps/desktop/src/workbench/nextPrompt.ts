import { promptSuggestion, type SessionMessageRecord } from "@flow/shared";

// This fallback never launches a CLI or sends chat history anywhere. Prefer
// the agent's explicit next step, then the last turn's artifacts or failures.
export function nextPrompt(messages: SessionMessageRecord[] | undefined) {
  const reply = messages?.at(-1);
  if (!messages || !reply || reply.role !== "assistant" || reply.status !== "completed") return;
  const request = messages.findLast(m => m.role === "user");
  if (!request || request.sessionId !== reply.sessionId) return;
  const question = request.content.trim().split("\n")[0].slice(0, 600);
  const answer = reply.content.slice(-4000).trim();
  if (/^(?:好(?:的|了)?|谢谢.*|不用了|结束|thanks?(?: you)?|done|stop)[.。!！\s]*$/i.test(question)) return;
  const native = promptSuggestion(reply.promptSuggestion);
  if (native) return native;
  if (!answer && !reply.imageCount && !reply.toolEvents.length) return;

  const chinese = /[\u3400-\u9fff]/.test(question || answer);
  const choose = (zh: string, en: string) => chinese ? zh : en;
  const tail = answer.replace(/^\s*>.*$/gm, "").replace(/\*\*/g, "").trim();
  const offer = chinese
    ? /(?:接下来(?:我)?可以|下一步(?:建议|可以|是)?|我(?:还)?可以(?:继续)?(?:帮你)?|是否需要我)[：:，, ]*([^。\n？！!?]{3,55})[。？！!?]?\s*$/.exec(tail)
    : /(?:I can (?:also )?|Next(?: step)?:\s+|Would you like me to )([^.!?\n]{3,100})[.!?]?\s*$/i.exec(tail);
  if (offer && !/[<>{}\[\]\x60]|(?:删除|推送|发布|部署|付费|授权|delete|publish|deploy|push|pay|grant)/i.test(offer[1])) {
    const suggestion = promptSuggestion(choose("请" + offer[1].replace(/吗$/, ""), "Please " + offer[1]));
    if (suggestion) return suggestion;
  }
  const failed = reply.toolEvents.some(t => t.status === "error") || /(?:未通过|仍然失败|报错|测试失败|\d+ failing|tests? failed)/i.test(tail);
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
