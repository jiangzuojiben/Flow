import { expect, test } from "vitest";
import { allWorkspaces, liveBoardSelection, readBoardSelection } from "./boardFilters";

test("only explicitly saved board metadata survives and a removed project resets the entire filter", () => {
  expect(readBoardSelection(undefined)).toBeUndefined();
  expect(readBoardSelection({ project: "p", filter: "unknown" })).toBeUndefined();
  expect(readBoardSelection({ project: ["p"], filter: "all" })).toBeUndefined();
  const saved = readBoardSelection({ project: "p", filter: "pending", query: "正文", extra: ["草稿"] })!;
  expect(saved).toEqual({ project: "p", filter: "pending" });
  expect(liveBoardSelection(saved, [{ id: "p" }])).toEqual(saved);
  expect(liveBoardSelection(saved, [{ id: "new" }])).toEqual(allWorkspaces);
  expect(liveBoardSelection({ project: "", filter: "unread" }, [])).toEqual({ project: "", filter: "unread" });
});
