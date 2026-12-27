import { it } from "vitest";
import { runDeletedChatScenario, type DeletedChatMode } from "./cliOwnershipWindowsHarness.js";

// Pure structured chat B creates a native JSONL in the same workspace while
// unbound CLI A is alive. Deleting B must never let A adopt B's transcript.
const deletedChatModes: DeletedChatMode[] = [
  "deleted chat after sync",
  "deleted chat without prior sync",
  "multiple chats late and unknown ID",
  "two services same SQLite delete race",
];

it.runIf(process.platform === "win32").each(deletedChatModes)(
  "never lets an unbound CLI adopt a deleted or unknown independent chat: %s",
  runDeletedChatScenario,
);
