import { promptSuggestion, suggestiblePrompt, type AgentPermission, type SessionMessageRecord, type WorktreeDiffSnapshot } from "@flow/shared";
import { replyTimeline } from "./replyTimeline";

export const recentTurns = 5;

export function promptKey(text: string) {
  return text.normalize("NFKC").toLowerCase().trim()
    .replace(/^(?:请(?:帮我)?|帮我|麻烦(?:你)?|please\b|(?:can|could|would) you\b)\s*/, "")
    .replace(/[\s，,。！？!?、：:；;“”"'‘’*\x60]/g, "").replace(/\.+$/, "");
}

// Only use the conclusion. A failed command (even the last one) isn't a
// failed task. Historical transcripts may also lack native phase markers.
function conclusion(reply: SessionMessageRecord) {
  const body = replyTimeline(reply)?.body ?? reply.content;
  return body.slice(-4000)
    .replace(/(?:\x60{3}|~~~)[\s\S]*?(?:\x60{3}|~~~|$)/g, "")
    .replace(/^[ \t]*(?:>|#|\|).*$/gm, "")
    .replace(/\x60([^\x60\n]*)\x60/g, (_, code: string) => /^[\w.-]+\.\w+$/.test(code) ? code : "")
    .replace(/\*\*/g, "").trim();
}

// null means a Git checkout is waiting for a fresh diff. undefined is a
// plain project where the turn's own file events are the only evidence.
type Changes = Pick<WorktreeDiffSnapshot, "capturedAt" | "changedFiles" | "isClean" | "error"> & { root: string };

function untestedFile(reply: SessionMessageRecord, answer: string, diff?: Changes | null) {
  if (diff === null || diff?.error || diff?.isClean ||
      (diff && Date.parse(diff.capturedAt) < Date.parse(reply.createdAt) + (reply.durationMs ?? 0))) return;
  // Intersect this turn's edits with the current checkout. Providers may
  // report absolute paths, including ones outside the active worktree.
  const root = diff?.root.replaceAll("\\", "/").replace(/\/?$/, "/");
  const pending = diff && new Set(diff.changedFiles.filter(f => f.status !== "D" && f.status !== "U").map(f => f.path));
  const edited = new Set<string>();
  for (const tool of reply.toolEvents) {
    if (tool.status !== "done") continue;
    for (const change of tool.files ?? []) {
      if (change.action !== "add" && change.action !== "update") continue;
      let path = change.path.replaceAll("\\", "/").replace(/^\.\//, "");
      if (root && /^(?:[a-z]:)?\//i.test(path)) {
        if (!path.startsWith(root)) continue;
        path = path.slice(root.length);
      }
      if (!pending || pending.has(path)) edited.add(path);
    }
  }
  const files = [...edited];
  const path = files.length === 1 ? files[0] : files.find(file => answer.includes(file));
  const name = path?.split("/").at(-1);
  if (name && /^[\p{L}\p{N}_][\p{L}\p{N}_. -]{0,63}$/u.test(name)) return name;
}

function localSuggestion(reply: SessionMessageRecord, chinese: boolean, diff?: Changes | null) {
  const answer = conclusion(reply);
  const last = answer.split(/[。！？!?\n]|\.\s+/).filter(line => line.trim()).at(-1)?.trim().replace(/\.$/, "") ?? "";
  const offer = chinese
    ? /(?:^|[，,；;]\s*)(?:接下来(?:我)?可以|下一步(?:建议|可以|是|(?=[：:]))|我(?:还)?可以|(?:是否)?需要我)[：:，, ]*([^。]{3,60})$/.exec(last)
    : /^(?:I can (?:also )?|Next(?: step)?:\s+|Would you like me to )(.{3,110})$/i.exec(last);
  if (offer) {
    const action = offer[1].replace(/^(?:继续)?(?:帮你|为你)?/, "").replace(/吗$/, "").trim();
    if (action.length < 3 || /^(?:不|没|暂无|无需|你|我|已|继续|下一步|是否|可以|no\b|nothing\b)/i.test(action)) return;
    if (!/[<>{}\[\]@/\\|$;\x60]|(?:删除|推送|发布|部署|付费|授权|提交|合并|delete|publish|deploy|push|pay|grant|commit|merge)/i.test(action) &&
        !/^(?:continue|proceed)$/i.test(action))
      return chinese ? "请" + action : "Please " + action;
    return;
  }

  // Match an explicit, unresolved outcome, not mentions, examples, negated
  // failures, zero counts, or an earlier failure followed by a recovery.
  if (/[?？]$/.test(answer)) return;
  const result = last.split(/[，,；;]/).at(-1)?.trim().replace(/^(?:[-*] |验证结果[：:]\s*)/, "") ?? "";
  const zh = /^(?:(?:目前|仍有|还有|剩余|共)\s*)?(?:[1-9]\d*\s*[个项条]?\s*)?(单元测试|回归测试|集成测试|测试|构建|编译|类型检查|验证)(?:仍然?|依然|还是|尚)?(?:未通过|失败|报错)$/.exec(result);
  const en = /^(?:(?:the|[1-9]\d*)\s+)?((?:unit |integration )?tests?|build|type ?check|compilation) (?:is |are )?(?:still )?(?:failed|failing|did not pass)$/i.exec(result);
  if (zh || en) {
    if (chinese) return "请定位失败原因，修复后重新运行" + (zh?.[1] ?? "检查");
    return "Please diagnose the failing " + (en?.[1] ?? "checks") + ", fix the issue and rerun the checks";
  }

  if (/(?:未(?:运行|执行|进行)|还没(?:有)?(?:跑|运行)|尚未跑)(?:相关)?(?:单元|回归)?测试|\btests? (?:were |have )?not (?:been )?run\b/i.test(result)) {
    const file = untestedFile(reply, answer, diff);
    if (file)
      return chinese ? "请运行 " + file + " 的相关测试" : "Please run the tests for " + file;
  }
  if (reply.imageCount)
    return chinese ? "请对照原始需求检查画面，列出还需要调整的细节" : "Compare the preview with my request and list any remaining visual issues";
}

export function nextPrompt(messages: SessionMessageRecord[] | undefined, policy?: AgentPermission, diff?: Changes | null) {
  const reply = messages?.at(-1);
  const request = messages?.at(-2);
  if (!messages || reply?.role !== "assistant" || reply.status !== "completed" || reply.source !== "chat" ||
      request?.role !== "user" || request.status !== "completed" || request.source !== "chat" || request.steeredTo ||
      request.sessionId !== reply.sessionId || !suggestiblePrompt(request.content, policy)) return;
  // null explicitly reserves the turn for a native prediction. A provider
  // may decline to suggest anything. Never fill the wait with a local guess.
  const suggestion = promptSuggestion(reply.promptSuggestion === undefined
    ? localSuggestion(reply, /[\u3400-\u9fff]/.test(request.content), diff) : reply.promptSuggestion);
  if (!suggestion) return;
  const key = promptKey(suggestion);
  if (!key || key === promptKey(reply.content.slice(-300))) return;
  let turns = 0;
  for (let i = messages.length - 2; i >= 0; i--) {
    const m = messages[i];
    if (m.sessionId !== reply.sessionId) break;
    if (m.role === "assistant" && ++turns > recentTurns) break;
    const text = m.role === "user" ? m.content : m.promptSuggestion;
    if (text && text.length < 512 && promptKey(text) === key) return;
  }
  return suggestion;
}
