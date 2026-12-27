import { it } from "vitest";
import { runOwnershipScenario, type OwnershipMode } from "./cliOwnershipWindowsHarness.js";

// Two unbound CLIs can share a provider directory. Drive both through ordinary
// commands, without faking job or exit events. Split across sibling test files
// so Vitest schedules the slow Windows ConPTY cases across multiple workers.
const syncModes: OwnershipMode[] = [
  "B returns first",
  "A syncs after restart",
  "both active",
  "A already gone",
];

it.runIf(process.platform === "win32").each(syncModes)(
  "keeps native transcript ownership across %s",
  runOwnershipScenario,
);
