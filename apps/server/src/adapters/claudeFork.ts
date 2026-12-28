import { randomUUID } from "node:crypto";
import { closeSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { HistoryForkRequired } from "@flow/shared";
import { TranscriptResolver } from "../sessions/transcriptResolver.js";
import { record, records, stringValue } from "./agentRpc.js";
import type { ForkRequest } from "./types.js";

// Claude can emit several assistant records, interleaved with user tool results,
// for one Flow answer. Match entire turns in order, including repeated prompts.
function copyPrefix(req: ForkRequest, providerSessionId: string, env?: NodeJS.ProcessEnv) {
  const { source, history, cwd } = req;
  const log = source.providerSessionId && new TranscriptResolver("").resolveAndParse({
    providerId: "claude", cwd, providerSessionId: source.providerSessionId, knownTranscriptPath: source.transcriptPath, env,
  });
  if (!log || !history.length || history.some(m => m.status !== "completed" || m.source !== "chat")) return;
  const lines: string[] = [];
  let index = 0, answer = "", last = 0;
  function finish() {
    const reply = history[index];
    if (!last || reply?.role !== "assistant" || reply.content.trim() !== answer.trim()) return false;
    index++;
    answer = "";
    return true;
  }
  for (const line of readFileSync(log.transcriptPath, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const row = record(JSON.parse(line));
    if (row.isSidechain) continue;
    if (row.sessionId && row.sessionId !== source.providerSessionId ||
        typeof row.cwd === "string" && relative(cwd, row.cwd)) return;
    const content = record(row.message).content;
    const blocks = records(content);
    const text = typeof content === "string" ? content :
      blocks.filter(b => b.type === "text").map(b => stringValue(b.text)).join("");
    if (row.type === "user" && !row.isMeta && !blocks.some(b => b.type === "tool_result")) {
      if (history[index]?.role === "assistant" && !finish()) return;
      if (index === history.length) break;
      const user = history[index++];
      if (user?.role !== "user" || user.content.trim() !== text.trim() ||
          blocks.filter(b => b.type === "image").length !== (user.imageCount ?? 0)) return;
      last = 0;
    }
    lines.push(JSON.stringify(row.sessionId ? { ...row, sessionId: providerSessionId } : row));
    if (row.type === "assistant" && !row.isMeta) {
      if (history[index]?.role !== "assistant") return;
      answer += text;
      last = lines.length;
    }
  }
  if (index < history.length && !finish() || index !== history.length || !last) return;
  return { path: join(dirname(log.transcriptPath), providerSessionId + ".jsonl"), text: lines.slice(0, last).join("\n") + "\n" };
}

export function forkClaude(req: ForkRequest, env?: NodeJS.ProcessEnv) {
  const providerSessionId = randomUUID();
  let prefix;
  try { prefix = copyPrefix(req, providerSessionId, env); } catch { /* Never echo private transcript content. */ }
  if (!prefix) throw new HistoryForkRequired("无法在 Claude 本地记录中核验所选回答的完整历史。");
  req.signal.throwIfAborted();
  req.beforeCreate();
  const transcriptPath = prefix.path;
  const discard = () => unlinkSync(transcriptPath);
  try {
    const fd = openSync(transcriptPath, "wx", 0o600);
    try {
      try { writeFileSync(fd, prefix.text); } finally { closeSync(fd); }
    } catch (error) { discard(); throw error; }
  } catch { throw new Error("无法保存 Claude 分叉记录。"); }
  return { providerSessionId, transcriptPath, discard };
}
