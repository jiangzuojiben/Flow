import { describe, expect, it, vi } from "vitest";
import { contextUsage } from "@flow/shared";
import { ClaudeContext, CodexContext, piContext } from "./contextUsage.js";

describe("context window readings", () => {
  it("keeps an explicit zero but rejects missing, unsafe or nonnumeric counts", () => {
    expect(contextUsage(0, 128000, false)).toEqual({ usedTokens: 0, windowTokens: 128000, estimated: false });
    for (const bad of [null, undefined, false, "100", -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(contextUsage(bad, 100, true)).toBeUndefined();
      expect(contextUsage(100, bad, true)).toBeUndefined();
    }
    expect(contextUsage(20, 0, true)).toBeUndefined();
    expect(contextUsage(20, 100, "false")).toBeUndefined();
  });

  it("attributes early Codex readings to the confirmed turn and clears them on compaction or rerouting", () => {
    const publish = vi.fn();
    const context = new CodexContext(publish);
    const report = (turnId: string, used: number, window?: number) => context.observe("thread/tokenUsage/updated", {
      turnId, tokenUsage: { last: { totalTokens: used }, total: { totalTokens: 8000000 }, modelContextWindow: window },
    });
    report("now", 70000, 100000);
    report("old", 99999, 100000);
    expect(publish).not.toHaveBeenCalled();
    context.start("now");
    expect(publish).toHaveBeenCalledWith({ usedTokens: 70000, windowTokens: 100000, estimated: false });
    report("old", 99999, 100000);
    report("", 8, 10);
    expect(publish).toHaveBeenCalledTimes(1);
    const compact = { turnId: "now", item: { type: "contextCompaction" } };
    context.observe("item/started", compact);
    report("now", 99000, 100000);
    expect(publish).toHaveBeenLastCalledWith(undefined);
    context.observe("item/completed", compact);
    report("now", 5200, 100000);
    expect(publish).toHaveBeenLastCalledWith(contextUsage(5200, 100000, false));
    context.observe("model/rerouted", { turnId: "now" });
    expect(publish).toHaveBeenLastCalledWith(undefined);
    report("now", 6200);
    expect(publish).toHaveBeenLastCalledWith(undefined);
    report("now", 3100, 8000);
    context.observe("thread/compacted", { turnId: "now" });
    expect(publish).toHaveBeenLastCalledWith(undefined);
    report("now", 6200, 8000);
    context.observe("thread/compacted", {});
    expect(publish).toHaveBeenLastCalledWith(undefined);
  });

  it("estimates only the latest root Claude response using that model's window, including caches once", () => {
    const context = new ClaudeContext();
    const message = { model: "model-a", usage: { input_tokens: 110, output_tokens: 10,
      cache_read_input_tokens: 800, cache_creation_input_tokens: 80 } };
    const result = { type: "result", usage: { input_tokens: 700000 }, modelUsage: {
      "model-a": { contextWindow: 200000 }, "model-a[1m]": { contextWindow: 1000000 },
      "model-b": { contextWindow: 3000000, inputTokens: 400000 },
    } };
    context.observe({ type: "system", subtype: "init", model: "model-a[1m]" });
    expect(context.observe(result)).toBeUndefined();
    context.observe({ type: "assistant", message: { ...message, usage: { input_tokens: 30000, output_tokens: 1 } } });
    context.observe({ type: "assistant", message });
    context.observe({ type: "assistant", message });
    context.observe({ type: "assistant", message: { ...message, model: "model-b" }, parent_tool_use_id: "sub" });
    expect(context.observe(result)).toEqual(contextUsage(1000, 1000000, true));
    context.observe({ type: "system", subtype: "compact_boundary" });
    expect(context.observe(result)).toBeUndefined();
    context.observe({ type: "assistant", message: { ...message, model: "other" } });
    expect(context.observe(result)).toBeUndefined();
    context.observe({ type: "assistant", message: { ...message, model: "model-b" } });
    expect(context.observe(result)).toEqual(contextUsage(1000, 3000000, true));
    const alias = { canonicalModel: "model-b", contextWindow: 1000000 };
    expect(context.observe({ type: "result", modelUsage: { alias, other: { ...alias, contextWindow: 200000 } } })).toBeUndefined();
    context.observe({ type: "system", subtype: "init", model: "alias" });
    expect(context.observe({ type: "result", modelUsage: { ...result.modelUsage, alias } })).toEqual(contextUsage(1000, 1000000, true));
    context.observe({ type: "assistant", message: { ...message, usage: { input_tokens: 3, output_tokens: -1 } } });
    expect(context.observe(result)).toBeUndefined();
  });

  it("uses the last Claude streaming count once, even if the assistant was emitted before message_delta", () => {
    const context = new ClaudeContext();
    const message = { id: "reply", model: "actual", usage: { input_tokens: 2, output_tokens: 0 } };
    const stream = (event: object) => context.observe({ type: "stream_event", event });
    const result = { type: "result", usage: { output_tokens: 400 }, modelUsage: {
      alias: { canonicalModel: "actual", contextWindow: 200000 },
    } };
    stream({ type: "message_start", message });
    context.observe({ type: "assistant", message });
    for (const output_tokens of [2, 6, 6]) stream({ type: "message_delta", usage: { output_tokens } });
    stream({ type: "message_stop" });
    context.observe({ type: "assistant", message });
    stream({ type: "message_delta", usage: { output_tokens: 12 } });
    expect(context.observe(result)).toEqual(contextUsage(8, 200000, true));
    stream({ type: "message_start", message: { ...message, id: "next" } });
    stream({ type: "message_delta", usage: { output_tokens: 1 } });
    expect(context.observe(result)).toEqual(contextUsage(3, 200000, true));
    context.observe({ type: "conversation_reset" });
    stream({ type: "message_delta", usage: { output_tokens: 9 } });
    expect(context.observe(result)).toBeUndefined();
  });

  it("pairs a Pi response only with the same provider and model", () => {
    const model = { provider: "offline", id: "b", contextWindow: 8192 };
    const msg = { provider: "offline", model: "b", usage: { input: 10, output: 25, cacheRead: 30, cacheWrite: 40 } };
    expect(piContext(msg, model)).toEqual(contextUsage(105, 8192, true));
    expect(piContext({ ...msg, provider: "different" }, model)).toBeUndefined();
    expect(piContext({ ...msg, model: "a" }, model)).toBeUndefined();
    expect(piContext({ ...msg, usage: { totalTokens: 75000 } }, model)).toBeUndefined();
    expect(piContext({ ...msg, usage: { input: 0, output: 0 } }, model)).toBeUndefined();
  });
});
