import { it } from "vitest";
import { runCliWriterCase, type CliWriterMode } from "./cliWriterWindowsHarness.js";

const writerModes: CliWriterMode[] = ["partial", "cancel", "sync", "unseen", "exe"];

it.runIf(process.platform === "win32").each(writerModes)(
  "does not overlap native CLI writers after launcher exit (%s)",
  runCliWriterCase,
);
