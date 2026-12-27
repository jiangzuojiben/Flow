import { it } from "vitest";
import { runOwnershipScenario, type OwnershipMode } from "./cliOwnershipWindowsHarness.js";

const handoffModes: OwnershipMode[] = [
  "handoff while closed",
  "handoff after restart",
  "handoff after tab close",
  "handoff with alias",
  "handoff open alias",
];

it.runIf(process.platform === "win32").each(handoffModes)(
  "keeps native transcript ownership across %s",
  runOwnershipScenario,
);
