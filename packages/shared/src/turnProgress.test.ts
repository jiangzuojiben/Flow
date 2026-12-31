import { describe, expect, it } from "vitest";
import type { SessionMessageRecord, SessionToolEvent } from "./domain.js";
import { applyTurnDelta, describeProgress, formatTurnDuration } from "./turnProgress.js";

const live: SessionMessageRecord = {
  id: "reply", sessionId: "chat", role: "assistant", source: "chat", status: "streaming",
  content: "", toolEvents: [], createdAt: "2026-12-01T00:00:00Z", progress: "starting",
};

describe("live agent replies", () => {
  it("ignores replayed deltas and cannot reopen completed or interrupted turns", () => {
    const delta = { type: "text_delta" as const, text: "同一段文字" };
    const current = applyTurnDelta(live, delta, 5);
    expect(applyTurnDelta(current, delta, 4)).toBe(current);
    expect(applyTurnDelta(current, delta, 5)).toBe(current);
    const final = applyTurnDelta(current, { type: "turn_done", outputText: "", durationMs: 3456, exitCode: 0 }, 6);
    expect(final).toMatchObject({ progress: undefined, content: delta.text, status: "completed", durationMs: 3456 });
    expect(applyTurnDelta(final, delta, 7)).toBe(final);
    expect(applyTurnDelta(live, { type: "turn_done", outputText: "Next step: run tests",
      durationMs: 10, exitCode: 0, nativeSuggestion: true }).promptSuggestion).toBeNull();
    expect(applyTurnDelta({ ...current, status: "aborted" }, delta, 8).content).toBe(delta.text);
  });

  it("updates a tool in place and prioritizes live commands over a running plan", () => {
    const tool: SessionToolEvent = { id: "cmd", name: "shell", status: "running", summary: "git status" };
    const plan: SessionToolEvent = { id: "plan", name: "todo_list", status: "running", summary: "计划" };
    const first = applyTurnDelta(live, { type: "tool_activity", tool }, 1);
    const both = applyTurnDelta(first, { type: "tool_activity", tool: plan }, 2);
    expect(describeProgress(both)).toEqual({ phase: "tool", tool });
    const done = applyTurnDelta(both, { type: "tool_activity", tool: { ...tool, status: "done" } }, 3);
    expect(done.toolEvents).toHaveLength(2);
    expect(both.toolEvents[0].status).toBe("running");
    expect(describeProgress(done)).toEqual({ phase: "tool", tool: plan });
    for (const phase of ["stopping", "compacting", "retrying", "finishing"] as const) {
      expect(describeProgress({ ...both, progress: phase })).toEqual({ phase });
    }
  });

  it("keeps public summaries separate from the reply and preserves partial text on failure", () => {
    const thought = applyTurnDelta(live, { type: "thinking_delta", text: "核对依赖" }, 1);
    const reply = applyTurnDelta(thought, { type: "text_delta", text: "有两个依赖" }, 2);
    expect(describeProgress(thought).phase).toBe("thinking");
    expect(describeProgress(reply).phase).toBe("responding");
    expect(applyTurnDelta(reply, { type: "turn_error", message: "中断" }, 3))
      .toMatchObject({ status: "error", thinking: "核对依赖", content: "有两个依赖" });
  });

  it("formats elapsed time consistently across seconds, minutes and hours", () => {
    expect([-1000, 59999, 60000, 3599999, 3600000, 3661000].map(formatTurnDuration))
      .toEqual(["0 秒", "59 秒", "1:00", "59:59", "1:00:00", "1:01:01"]);
  });
});
