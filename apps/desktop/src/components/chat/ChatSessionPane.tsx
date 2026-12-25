import { useEffect, useRef, useState } from "react";
import {
  Send,
  Square,
  Wrench,
  CheckCircle2,
  Loader2,
  AlertTriangle,
  TerminalSquare,
  Brain,
  Bot,
  User,
} from "lucide-react";
import type { AgentSessionRecord, SessionMessageRecord } from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";

interface ChatSessionPaneProps {
  session: AgentSessionRecord;
  messages: SessionMessageRecord[];
}

export function ChatSessionPane({ session, messages }: ChatSessionPaneProps) {
  const { dispatchCommand, switchSessionSurface } = useFlowStore();
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  const isRunning = session.status === "running";

  const handleSend = async (promptOverride?: string) => {
    const text = (promptOverride ?? input).trim();
    if (!text || isRunning || sending) return;
    setSending(true);
    if (!promptOverride) setInput("");
    try {
      await dispatchCommand({
        type: "session.send",
        sessionId: session.id,
        prompt: text,
      });
    } finally {
      setSending(false);
    }
  };

  const handleAbort = async () => {
    await dispatchCommand({
      type: "session.abort",
      sessionId: session.id,
    });
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void handleSend();
    }
  };

  return (
    <div className="flex h-full flex-col bg-[#070b12]">
      {/* Message Timeline */}
      <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
        {messages.length === 0 ? (
          <div className="mx-auto mt-10 max-w-xl rounded-2xl border border-slate-800/80 bg-slate-900/50 p-6 text-center">
            <Bot className="mx-auto h-8 w-8 text-cyan-400" />
            <h3 className="mt-3 text-sm font-semibold text-slate-100">
              {session.providerId.toUpperCase()} 结构化 Chat 会话已就绪
            </h3>
            <p className="mt-1.5 text-xs leading-relaxed text-slate-400">
              当前策略：<strong className="text-slate-200">{session.policy}</strong>。对话开始后将自动捕获底层{" "}
              <code>providerSessionId</code>，可随时点击右上角 <strong>Chat | CLI</strong> 无缝切换进交互式命令行继续操作，再切回 Chat 自动同步记录。
            </p>
            <div className="mt-4 flex flex-wrap justify-center gap-2">
              <button
                type="button"
                onClick={() =>
                  void handleSend(
                    "请检查当前工作区目录结构，指出 src/csvExporter.ts 中的问题并给出最小修复方案（先只分析，不要改文件）。"
                  )
                }
                className="rounded-lg border border-slate-700 bg-slate-800/80 px-3 py-1.5 text-xs text-slate-200 transition hover:border-cyan-500/50 hover:text-cyan-200"
              >
                分析 FlowSandbox 问题
              </button>
              {session.providerId === "mock" && (
                <button
                  type="button"
                  onClick={() =>
                    void handleSend(
                      "测试隔离 Worktree 改码与实时 Diff [MOCK_EDIT:mock-check.ts]"
                    )
                  }
                  className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 text-xs text-emerald-200 transition hover:bg-emerald-500/20"
                >
                  Mock 模拟改码并触发 Diff
                </button>
              )}
              <button
                type="button"
                onClick={() => void switchSessionSurface(session.id, "cli")}
                className="flex items-center gap-1 rounded-lg border border-cyan-500/30 bg-cyan-500/10 px-3 py-1.5 text-xs text-cyan-300 transition hover:bg-cyan-500/20"
              >
                <TerminalSquare className="h-3.5 w-3.5" />
                <span>直接切至 CLI 终端模式</span>
              </button>
            </div>
          </div>
        ) : (
          messages.map((msg) => {
            const isUser = msg.role === "user";
            return (
              <div
                key={msg.id}
                className={`flex gap-3 ${isUser ? "justify-end" : "justify-start"}`}
              >
                {!isUser && (
                  <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-cyan-500/30 bg-cyan-500/10 text-cyan-300">
                    <Bot className="h-4 w-4" />
                  </div>
                )}

                <div
                  className={`max-w-[82%] rounded-2xl px-4 py-3 text-xs leading-relaxed ${
                    isUser
                      ? "bg-cyan-500/15 text-cyan-50 ring-1 ring-cyan-500/30"
                      : "border border-slate-800/90 bg-slate-900/75 text-slate-200"
                  }`}
                >
                  {/* Message Meta Badges */}
                  <div className="mb-1.5 flex items-center gap-2 text-[10px] text-slate-400">
                    <span className="font-semibold text-slate-300">
                      {isUser ? "You" : session.providerId.toUpperCase()}
                    </span>
                    {msg.source === "cli_imported" && (
                      <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 font-medium text-emerald-300">
                        <TerminalSquare className="h-2.5 w-2.5" />
                        Synced from CLI
                      </span>
                    )}
                    {msg.status === "streaming" && (
                      <span className="inline-flex items-center gap-1 text-cyan-300">
                        <Loader2 className="h-2.5 w-2.5 animate-spin" />
                        streaming...
                      </span>
                    )}
                    {msg.status === "aborted" && (
                      <span className="text-amber-400">aborted</span>
                    )}
                    {msg.status === "error" && (
                      <span className="inline-flex items-center gap-1 text-rose-400">
                        <AlertTriangle className="h-2.5 w-2.5" />
                        error
                      </span>
                    )}
                  </div>

                  {/* Collapsible Thinking / Reasoning */}
                  {msg.thinking && (
                    <details className="mb-2 rounded-lg border border-slate-800 bg-slate-950/70 px-2.5 py-1.5">
                      <summary className="flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-400 select-none">
                        <Brain className="h-3 w-3 text-purple-400" />
                        <span>Thinking / Reasoning</span>
                      </summary>
                      <pre className="mt-1.5 whitespace-pre-wrap font-mono text-[11px] text-slate-400">
                        {msg.thinking}
                      </pre>
                    </details>
                  )}

                  {/* Tool Activity Cards */}
                  {msg.toolEvents.length > 0 && (
                    <div className="mb-2 space-y-1">
                      {msg.toolEvents.map((tool) => (
                        <div
                          key={tool.id}
                          className="rounded-lg border border-slate-800/80 bg-slate-950/80 px-2.5 py-1.5 font-mono text-[11px]"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5 text-cyan-300">
                              <Wrench className="h-3 w-3 shrink-0" />
                              <span className="font-semibold">{tool.name}</span>
                              <span className="truncate text-slate-400">{tool.summary}</span>
                            </div>
                            {tool.status === "done" ? (
                              <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                            ) : tool.status === "error" ? (
                              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
                            ) : (
                              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-cyan-400" />
                            )}
                          </div>
                          {tool.outputPreview && (
                            <div className="mt-1 truncate text-[10px] text-slate-500">
                              {tool.outputPreview}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Message Body */}
                  <div className="whitespace-pre-wrap break-words font-sans text-[13px] leading-relaxed">
                    {msg.content || (msg.status === "streaming" ? "…" : "")}
                  </div>
                </div>

                {isUser && (
                  <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-slate-700 bg-slate-800 text-slate-200">
                    <User className="h-4 w-4" />
                  </div>
                )}
              </div>
            );
          })
        )}
        <div ref={bottomRef} />
      </div>

      {/* Bottom Prompt Composer */}
      <div className="border-t border-slate-800/80 bg-slate-950/85 p-3">
        <div className="flex items-end gap-2 rounded-xl border border-slate-800 bg-slate-900/90 p-2 focus-within:border-cyan-500/60">
          <textarea
            rows={2}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            disabled={isRunning}
            placeholder={
              isRunning
                ? "Agent 正在执行当前回合（可点击右侧 Stop 中止）..."
                : `向 ${session.providerId.toUpperCase()} 发送指令（Enter 发送，Shift+Enter 换行）...`
            }
            className="max-h-36 flex-1 resize-none bg-transparent px-2 py-1 text-xs text-slate-100 placeholder-slate-500 focus:outline-none disabled:opacity-60"
          />

          {isRunning ? (
            <button
              type="button"
              onClick={() => void handleAbort()}
              className="flex items-center gap-1.5 rounded-lg bg-rose-500/90 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-rose-500"
            >
              <Square className="h-3.5 w-3.5 fill-current" />
              <span>Stop</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void handleSend()}
              disabled={!input.trim() || sending}
              className="flex items-center gap-1.5 rounded-lg bg-cyan-500 px-3.5 py-2 text-xs font-semibold text-slate-950 transition hover:bg-cyan-400 disabled:opacity-40"
            >
              <Send className="h-3.5 w-3.5" />
              <span>发送</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
