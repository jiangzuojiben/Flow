import { contextUsage, type AgentContextUsage } from "@flow/shared";
import { record, stringValue, type ObjectValue } from "./agentRpc.js";

// A turn/start reply and the first notifications can share a single stdout
// chunk. Stage only the latest reading per turn until the reply confirms its ID.
export class CodexContext {
  private turnId = "";
  private readings = new Map<string, { compacting: boolean; usage?: AgentContextUsage }>();

  constructor(private publish: (usage?: AgentContextUsage) => void) {}

  start(turnId: string) {
    this.turnId = turnId;
    const pending = this.readings.get(turnId);
    if (pending) this.publish(pending.usage);
  }

  observe(method: string, params: ObjectValue) {
    const id = stringValue(params.turnId) || (method === "thread/compacted" ? this.turnId : "");
    if (!id && method === "thread/compacted") this.readings.clear();
    if (!id || this.turnId && id !== this.turnId) return;
    const reading = this.readings.get(id) ?? { compacting: false };
    if (method === "thread/tokenUsage/updated") {
      if (reading.compacting) return;
      const usage = record(params.tokenUsage);
      // total is cumulative spend. A zero last count is an unmeasured request.
      const last = record(usage.last).totalTokens;
      reading.usage = last === 0 ? undefined : contextUsage(last, usage.modelContextWindow, false);
    } else if (method === "thread/compacted" || method === "model/rerouted" ||
        (method === "item/started" || method === "item/completed") && record(params.item).type === "contextCompaction") {
      reading.compacting = method === "item/started";
      reading.usage = undefined;
    } else return;
    if (!this.readings.has(id) && this.readings.size >= 8) this.readings.delete(this.readings.keys().next().value!);
    this.readings.set(id, reading);
    if (this.turnId) this.publish(reading.usage);
  }
}

// The latest assistant response already includes prior history. Count each
// cache segment once, never accumulate model calls, tool steps or subagents.
function responseTokens(input: unknown, output: unknown, read: unknown = 0, write: unknown = 0) {
  let total = 0;
  for (const count of [input, output, read, write]) {
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) return;
    total += count;
  }
  return total || undefined;
}

export class ClaudeContext {
  private initial = "";
  private latest?: { id: string; model: string; usage: ObjectValue; streaming: boolean; updated: boolean };

  observe(frame: ObjectValue) {
    if (frame.parent_tool_use_id != null || frame.isSidechain || frame.isReplay) return;
    const event = frame.type === "stream_event" ? record(frame.event) : undefined;
    if (frame.type === "system" && frame.subtype === "init") this.initial = stringValue(frame.model);
    if (frame.type === "conversation_reset" || frame.type === "system" && frame.subtype === "compact_boundary") {
      this.latest = undefined;
    } else if (frame.type === "assistant" || event?.type === "message_start") {
      const message = record(event ? event.message : frame.message);
      const id = stringValue(message.id), model = stringValue(message.model);
      const same = id && this.latest?.id === id && this.latest.model === model ? this.latest : undefined;
      if (same?.updated) return;
      this.latest = { id, model, usage: { ...same?.usage, ...record(message.usage) },
        streaming: !!id && (!!event || !!same?.streaming), updated: false };
    } else if (event?.type === "message_delta" && this.latest?.streaming && event.usage) {
      // With partial messages Claude can emit the assistant before the final
      // output count. Deltas replace counts for this response, never add them.
      this.latest.usage = { ...this.latest.usage, ...record(event.usage) };
      this.latest.updated = true;
    } else if (event?.type === "message_stop" && this.latest) {
      this.latest.streaming = false;
    } else if (frame.type === "result" && !frame.is_error && this.latest?.model.trim()) {
      // modelUsage also contains side calls. Only its window is relevant, and
      // only for the model that produced this response (which may omit [1m]).
      const { model, usage } = this.latest;
      const used = responseTokens(usage.input_tokens, usage.output_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens);
      const models = record(frame.modelUsage);
      const initMatches = this.initial.replace(/\[1m\]$/i, "") === model || record(models[this.initial]).canonicalModel === model;
      const key = initMatches && this.initial && Object.hasOwn(models, this.initial) ? this.initial : model;
      const matches = Object.hasOwn(models, key) ? [models[key]]
        : Object.values(models).filter(m => record(m).canonicalModel === model);
      if (matches.length === 1) return contextUsage(used, record(matches[0]).contextWindow, true);
    }
  }
}

export function piContext(message: ObjectValue, model: ObjectValue) {
  if (!stringValue(model.provider).trim() || !stringValue(model.id).trim() ||
      message.provider !== model.provider || message.model !== model.id) return;
  const usage = record(message.usage);
  return contextUsage(responseTokens(usage.input, usage.output, usage.cacheRead, usage.cacheWrite), model.contextWindow, true);
}
