import type { AgentContextUsage } from "./domain.js";

// Counts and the limit must come from the same reading. Never coerce a missing
// count to zero or pass through arbitrary provider metadata.
export function contextUsage(usedTokens: unknown, windowTokens: unknown, estimated: unknown): AgentContextUsage | undefined {
  if (typeof usedTokens !== "number" || !Number.isSafeInteger(usedTokens) || usedTokens < 0 ||
      typeof windowTokens !== "number" || !Number.isSafeInteger(windowTokens) || windowTokens <= 0 ||
      typeof estimated !== "boolean") return;
  return { usedTokens, windowTokens, estimated };
}
