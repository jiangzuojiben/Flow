import { expect, it } from "vitest";
import { applyTurnDelta, type SessionMessageRecord } from "@flow/shared";
import { replyTimeline } from "./replyTimeline";
import { sourceHit, timelineSearch } from "./timelineSearch";
import { nextPrompt } from "./nextPrompt";

const empty: SessionMessageRecord = {
  id: "reply", sessionId: "chat", role: "assistant", source: "chat", status: "streaming",
  content: "", toolEvents: [], createdAt: "",
};
const step = applyTurnDelta(empty, { type: "text_delta", text: "检查 **入口**", item: { id: "one", phase: "commentary" } });
const tool = { id: "cmd", name: "shell", summary: "检查入口", status: "error" as const };
const activity = applyTurnDelta(step, { type: "tool_activity", tool });
const written = applyTurnDelta(activity, { type: "text_delta", text: "\n入口已修复。", item: { id: "two" } });
const answer = applyTurnDelta(written, { type: "text_delta", text: "", item: { id: "two", phase: "final_answer" } });
const done = { ...answer, status: "completed" as const };

it("keeps native text intact and separates live work from an answer with a late phase", () => {
  expect(replyTimeline(activity)).toEqual({
    body: "", work: [{ index: 0, text: step.content }, { tool }], preview: [{ index: 0, text: step.content }, { tool }],
  });
  expect(done.content).toBe("检查 **入口**\n入口已修复。");
  expect(done.replyParts).toEqual([
    { id: "one", offset: 0, phase: "commentary", toolCount: 0 },
    { id: "two", offset: step.content.length, phase: "final_answer", toolCount: 1 },
  ]);
  expect(replyTimeline(done)).toEqual({
    body: "入口已修复。", work: [{ index: 0, text: step.content }, { tool }], preview: [],
  });
  const matches = timelineSearch("入口")([done]);
  expect([0, 1, 2].map(i => matches.at(i)?.part)).toEqual(["progress", "summary", "body"]);
  expect(matches.indexOf(matches.at(0)!)).toBe(0);
  expect(sourceHit(done, "入口", 0)).toMatchObject({ part: "progress", progressIndex: 0 });
  expect(sourceHit(done, "入口", 1)).toMatchObject({ part: "body", occurrence: 0 });
  const question: SessionMessageRecord = { ...empty, id: "user", role: "user", status: "completed", content: "验证入口" };
  expect(nextPrompt([question, done])).toBeUndefined();
  expect(nextPrompt([question, { ...done, content: done.content + "测试失败" }])).toContain("失败");
});

it("keeps a partial reply readable on interruption, error or missing phase", () => {
  for (const status of ["aborted", "error", "completed"] as const) {
    expect(replyTimeline({ ...activity, status })?.preview).toHaveLength(2);
  }
  expect(replyTimeline({ ...done, replyParts: undefined })).toBeUndefined();
  const changed = applyTurnDelta(answer, { type: "turn_done", outputText: "不同", durationMs: 1, exitCode: 0 });
  expect(replyTimeline(changed)).toBeUndefined();
});

it("preserves soft breaks, code, whitespace and token boundaries in independent items", () => {
  const code = "第一行\n第二行\n\n~~~js\nconst n = 1;\n~~~";
  const a = applyTurnDelta(empty, { type: "text_delta", text: code.slice(0, 8), item: { id: "a" } });
  const b = applyTurnDelta(a, { type: "text_delta", text: code.slice(8), item: { id: "a" } });
  const c = applyTurnDelta(b, { type: "text_delta", text: "\n    next", item: { id: "b" } });
  expect(replyTimeline(c)?.body).toBe(code + "\n\n    next");
  expect(c.replyParts).toHaveLength(2);
});

it("bounds the active preview without reordering work or hiding a long-running plan", () => {
  const operations = Array.from({ length: 200 }, (_, i) => ({
    ...tool, id: "op-" + i, status: i === 0 ? "running" as const : "done" as const,
  }));
  const projected = replyTimeline({ ...step, toolEvents: operations })!;
  expect(projected.work).toHaveLength(201);
  expect(projected.preview).toEqual([projected.work[0], projected.work[1], ...projected.work.slice(-4)]);
});

it("reassembles token chunks across a reconnect without duplicating work", () => {
  const event = { type: "text_delta" as const, item: { id: "two", phase: "final_answer" as const }, text: "\n结果" };
  const snapshot = applyTurnDelta(activity, event, 7);
  const resumed = applyTurnDelta(snapshot, event, 7);
  const next = applyTurnDelta(resumed, { ...event, text: "已验证" }, 8);
  expect(next.replyParts).toBe(snapshot.replyParts);
  expect(replyTimeline(next)?.body).toBe("结果已验证");
});
