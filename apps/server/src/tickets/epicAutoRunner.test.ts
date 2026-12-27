import { describe, expect, it } from "vitest";
import { summarizeVerifyFailure } from "./epicAutoRunner.js";

describe("summarizeVerifyFailure", () => {
  it("strips ANSI color codes and extracts failing Vitest details", () => {
    const stderr = [
      "\x1b[31m⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯\x1b[39m",
      "",
      "\x1b[41m\x1b[1m FAIL \x1b[22m\x1b[49m apps/server/src/sessions/catalogTranscripts.test.ts > DSH log",
      "\x1b[31mAssertionError\x1b[39m: expected undefined to deeply equal [ '你好', '已检查' ]",
      " ❯ apps/server/src/sessions/catalogTranscripts.test.ts:110:73",
      "\x1b[31m⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯\x1b[39m",
    ].join("\n");

    const summary = summarizeVerifyFailure(stderr, "");
    expect(summary).not.toContain("\x1b");
    expect(summary).toContain("FAIL apps/server/src/sessions/catalogTranscripts.test.ts");
    expect(summary).toContain("AssertionError: expected undefined");
  });

  it("falls back to stdout tail when stderr is empty", () => {
    const stdout = [
      "building packages...",
      "\x1b[31merror TS2307\x1b[39m: Cannot find module '@flow/shared'",
    ].join("\n");

    expect(summarizeVerifyFailure("", stdout)).toBe(
      "error TS2307: Cannot find module '@flow/shared'"
    );
  });
});
