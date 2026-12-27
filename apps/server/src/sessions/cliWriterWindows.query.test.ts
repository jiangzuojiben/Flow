import { it } from "vitest";
import { runCliWriterCase, type CliWriterMode } from "./cliWriterWindowsHarness.js";

const queryModes: CliWriterMode[] = ["lost query", "restored query", "empty query", "clean"];

it.runIf(process.platform === "win32").each(queryModes)(
  "does not overlap native CLI writers after launcher exit (%s)",
  runCliWriterCase,
);
