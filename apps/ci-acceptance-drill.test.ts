import { it } from "vitest";

it("demonstrates a required check failure on the disposable CI acceptance branch", () => {
  throw new Error("Expected failure for the Flow branch protection drill. Do not merge.");
});
