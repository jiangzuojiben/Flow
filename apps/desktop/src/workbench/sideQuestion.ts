import type { FlowCommand, SideQuestionFrame } from "@flow/shared";

// Keep the stream local to its popover. Closing it also cancels the HTTP
// request, without touching the main session's WebSocket or abort action.
export async function askSideQuestion(serverUrl: string, cmd: Extract<FlowCommand, { type: "session.sideQuestion" }>,
  signal: AbortSignal, onText: (text: string) => void) {
  const response = await fetch(serverUrl + "/api/command", {
    method: "POST", signal, body: JSON.stringify(cmd),
    headers: { "Content-Type": "application/json", Accept: "application/x-ndjson" },
  });
  if (!response.ok || !response.body) throw new Error("无法启动追问，请检查本地运行时。");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) throw new Error("追问中断，请重试。");
      const lines = (buffer + value).split("\n");
      buffer = lines.pop()!;
      for (const line of lines) {
        const frame: SideQuestionFrame = JSON.parse(line);
        if ("error" in frame) throw new Error(frame.error);
        if ("result" in frame) return frame.result.answer;
        onText(frame.delta);
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}
