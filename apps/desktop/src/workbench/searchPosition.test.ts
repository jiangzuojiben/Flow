import { ChangeSet, Text, type ChangeSpec } from "@codemirror/state";
import type { WorkspaceFile, WorkspaceMatch } from "@flow/shared";
import { describe, expect, it } from "vitest";
import { searchPosition, trackEdits } from "./searchPosition";
import { searchRequests, searchSelection } from "./searchSelection";
import { emptyLayout, openTab, type FileSelection } from "./tabs";

const file = { path: "src/dirty.txt", version: "a", text: "header\r\nfirst FOCUSPOINT + tail\r\nlater FOCUSPOINT" };
const match: WorkspaceMatch = {
  path: file.path, fileVersion: file.version, line: 2, column: 7, matchLength: 10, preview: "first FOCUSPOINT",
};

function fixture(source = file) {
  let doc = Text.of(source.text.split(/\r\n?|\n/));
  let buffer: WorkspaceFile | undefined;
  return {
    edit(spec: ChangeSpec) {
      const changes = ChangeSet.of(spec, doc.length);
      const undo = changes.invert(doc);
      doc = changes.apply(doc);
      const next = { ...source, text: doc.toString() };
      trackEdits(buffer, next, changes);
      buffer = next;
      return undo;
    },
    find(hit = match, disk = source) {
      const pos = searchPosition(hit, disk, doc, buffer);
      if (pos) return [doc.lineAt(pos.anchor).number, pos.offset + 1, doc.sliceString(pos.anchor, pos.head)];
    },
  };
}

describe("disk search to editor selection", () => {
  it("tracks CRLF edits at both ends, repeated clicks and undo without expanding the range", () => {
    const f = fixture();
    expect(f.find()).toEqual([2, 7, "FOCUSPOINT"]);
    f.edit({ from: 13, insert: "LOCAL_EDIT " });
    f.edit({ from: 34, insert: "suffix" });
    expect(f.find()).toEqual([2, 18, "FOCUSPOINT"]);
    const undo = f.edit({ from: 24, to: 34, insert: "q" });
    expect(f.find()).toBeUndefined();
    f.edit(undo);
    expect(f.find()).toEqual([2, 18, "FOCUSPOINT"]);
    expect(f.find()).toEqual([2, 18, "FOCUSPOINT"]);
  });

  it("maps inserted and deleted lines, shorter prefixes, and UTF-16 columns", () => {
    const f = fixture();
    f.edit({ from: 0, insert: "中文😀\n" });
    expect(f.find()).toEqual([3, 7, "FOCUSPOINT"]);
    f.edit({ from: 0, to: 12 });
    expect(f.find()).toEqual([1, 7, "FOCUSPOINT"]);
    f.edit({ from: 0, to: 6, insert: "文🍀" });
    expect(f.find()).toEqual([1, 4, "FOCUSPOINT"]);
    f.edit({ from: 3, insert: "文🍀" });
    expect(f.find()).toEqual([1, 7, "FOCUSPOINT"]);
  });

  it("does not substitute another occurrence when an identical neighbour takes its place", () => {
    const f = fixture({ ...file, text: "hit hit hit\r\nhit" });
    const hit = (column: number) => ({ ...match, line: 1, column, matchLength: 3 });
    f.edit({ from: 4, to: 8 });
    expect(f.find(hit(1))).toEqual([1, 1, "hit"]);
    expect(f.find(hit(5))).toBeUndefined();
    expect(f.find(hit(9))).toEqual([1, 5, "hit"]);
    f.edit({ from: 0, insert: "hit " });
    expect(f.find(hit(1))).toEqual([1, 5, "hit"]);
    expect(f.find(hit(5))).toBeUndefined();
    expect(f.find(hit(9))).toEqual([1, 9, "hit"]);
  });

  it("rejects changed or removed hits, including an equal-length edit outside the preview", () => {
    const f = fixture({ ...file, text: "first\r\nfirst " + "x".repeat(300) + "\r\nlater" });
    const long = { ...match, matchLength: 300, preview: "first " + "x".repeat(120) };
    expect(f.find(long)?.[2]).toBe("x".repeat(300));
    f.edit({ from: 200, to: 201, insert: "y" });
    expect(f.find(long)).toBeUndefined();
    f.edit({ from: 6, to: 313 });
    expect(f.find(long)).toBeUndefined();
  });

  it("keeps zero-width results collapsed and refuses deleted anchors", () => {
    const f = fixture();
    const zero = { ...match, matchLength: 0 };
    f.edit({ from: 13, insert: "😀 " });
    expect(f.find(zero)).toEqual([2, 10, ""]);
    f.edit({ from: 16, to: 18 });
    expect(f.find(zero)).toBeUndefined();
  });

  it("fails closed on an external revision, a stale view, missing provenance or out-of-bounds input", () => {
    const f = fixture();
    expect(f.find(match, { ...file, version: "b" })).toBeUndefined();
    expect(f.find({ ...match, path: "other.txt" })).toBeUndefined();
    expect(f.find({ ...match, column: 99 })).toBeUndefined();
    expect(f.find({ ...match, line: 4 })).toBeUndefined();
    expect(f.find({ ...match, matchLength: -1 })).toBeUndefined();
    const doc = Text.of(["another FOCUSPOINT"]);
    expect(searchPosition(match, file, doc)).toBeUndefined();
    expect(searchPosition(match, file, doc, { ...file, text: doc.toString() })).toBeUndefined();
    f.edit({ from: 0, insert: "x" });
    expect(f.find({ ...match, fileVersion: "b" }, { ...file, version: "b" })).toBeUndefined();
  });

  it("keeps queries out of persisted tabs and leaves legacy selections usable", () => {
    const controller = new AbortController();
    const request = {
      match: { ...match, matchLength: 0 }, fields: { query: "(?=FOCUSPOINT)" },
      signal: controller.signal, fail() {},
    };
    const selection = searchSelection(request)!;
    expect(searchRequests.get(selection)).toBe(request);
    const restored = JSON.parse(JSON.stringify(selection));
    expect(restored).toEqual({ column: 7, length: 0, search: true });
    expect(searchRequests.get(restored)).toBeUndefined();
    expect(searchSelection({ ...request, match: { ...match, fileVersion: undefined } })).toBeUndefined();
    controller.abort();
    expect(searchRequests.get(selection)).toBeUndefined();
    const tab = { kind: "file" as const, path: file.path, id: "file:" + file.path, line: 2, selection };
    const layout = openTab(emptyLayout(), tab);
    for (const legacy of [{ column: 7, length: 0 }, { column: 1, length: 3 }, undefined] as (FileSelection | undefined)[]) {
      const opened = { ...tab, selection: legacy };
      expect(openTab(layout, opened).groups[0].tabs).toEqual([opened]);
    }
  });
});
