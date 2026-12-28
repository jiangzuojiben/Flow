import { describe, expect, it } from "vitest";
import { EditorState, type Transaction, type TransactionSpec } from "@codemirror/state";
import { redo, undo } from "@codemirror/commands";
import { insertPaste, pasteExtensions, pasteRanges } from "./pasteEditor";
import { clipboardText, draftTextLimit, loadPromptTexts, longPaste, savePromptTexts, shouldResetPasteEditor, type PasteDraft } from "./pastedText";

const log = Array.from({ length: 16 }, (_, i) => "日志行 " + i).join("\n");

function field(text = "") {
  let state = EditorState.create({ doc: text, extensions: pasteExtensions([]) });
  const target = { get state() { return state; }, dispatch(tr: Transaction) { state = tr.state; } };
  const apply = (spec: TransactionSpec) => { state = state.update(spec).state; };
  const select = (anchor: number, head = anchor) => apply({ selection: { anchor, head } });
  return {
    apply, select, paste: (text = log) => apply(insertPaste(state, text)),
    undo: () => undo(target), redo: () => redo(target),
    get body() { return state.doc.toString(); },
    get cursor() { return state.selection.main.head; },
    get ranges() { return state.field(pasteRanges); },
    get blocks() { return state.field(pasteRanges).map(r => state.doc.sliceString(r.from, r.to)); },
  };
}

describe("粘贴文本", () => {
  it("only folds long text and normalizes Windows line endings before checking the budget", () => {
    expect(longPaste("短句\n第二行")).toBe(false);
    expect(longPaste("a".repeat(1023))).toBe(false);
    expect(longPaste("中".repeat(1024))).toBe(true);
    expect(longPaste("a\n".repeat(11) + "z")).toBe(true);
    const data = { getData: () => "甲\r\n乙\r丙", types: ["text/plain"] };
    expect(clipboardText(data, 5)).toBe("甲\n乙\n丙");
    expect(() => clipboardText(data, 4)).toThrow("超过");
    expect(() => clipboardText({ ...data, getData() { throw new Error("denied"); } }, 8)).toThrow("无法读取");
    expect(() => clipboardText({ ...data, getData: () => "" }, 8)).toThrow("无法读取");
    expect(() => clipboardText({ ...data, getData: () => "a\0b" }, 8)).toThrow("空字符");
  });

  it("keeps identical pastes separate before, inside and after ordinary text", () => {
    const f = field("前🙂替换后");
    f.select(3, 5);
    f.paste();
    expect(f.cursor).toBe(3 + log.length);
    f.select(0);
    f.paste();
    f.select(f.body.length);
    f.paste();
    expect(f.body).toBe(log + "前🙂" + log + "后" + log);
    expect(f.blocks).toEqual([log, log, log]);
    const [first, middle] = f.ranges;
    f.apply({ changes: { from: middle.from, to: middle.to } });
    expect(f.body).toBe(log + "前🙂后" + log);
    expect(f.ranges[0]).toEqual(first);
    expect(f.blocks).toEqual([log, log]);
    f.undo();
    expect(f.blocks).toEqual([log, log, log]);
    f.redo();
    expect(f.body).toBe(log + "前🙂后" + log);
    f.undo();
    f.undo();
    f.undo();
    f.undo();
    expect(f.body).toBe("前🙂替换后");
    expect(f.ranges).toEqual([]);
    f.redo();
    expect(f.body).toBe("前🙂" + log + "后");
    expect(f.blocks).toEqual([log]);
  });

  it("updates both edges and restores ranges across grouped edits and replacement", () => {
    const f = field();
    f.paste();
    f.paste();
    f.apply({ changes: { from: log.length, insert: "中" }, userEvent: "input.type" });
    f.apply({ changes: { from: log.length + 1, insert: "间" }, userEvent: "input.type" });
    expect(f.body).toBe(log + "中间" + log);
    expect(f.blocks).toEqual([log, log]);
    f.undo();
    expect(f.body).toBe(log + log);
    expect(f.blocks).toEqual([log, log]);
    f.redo();
    expect(f.body).toBe(log + "中间" + log);
    expect(f.blocks).toEqual([log, log]);
    f.select(0, f.body.length);
    f.paste("新".repeat(1024));
    expect(f.blocks).toEqual(["新".repeat(1024)]);
    f.undo();
    expect(f.blocks).toEqual([log, log]);
    f.apply({ changes: { from: 0, to: f.body.length, insert: "纯文本" } });
    expect(f.ranges).toEqual([]);
    f.undo();
    expect(f.blocks).toEqual([log, log]);
  });

  it("resets back to native textarea on external/batched clears while keeping in-editor empty undo alive", () => {
    expect(shouldResetPasteEditor({ editing: false, text: "", readOnly: false, editorText: "old" })).toBe(false);
    expect(shouldResetPasteEditor({ editing: true, text: "still here", readOnly: false, editorText: "old" })).toBe(false);
    expect(shouldResetPasteEditor({
      editing: true, text: "", pastes: [{ from: 0, to: 1 }], readOnly: false, editorText: "old",
    })).toBe(false);
    // User deleted the final block directly inside CodeMirror: keep editor mounted for Ctrl+Z.
    expect(shouldResetPasteEditor({ editing: true, text: "", pastes: [], readOnly: false, editorText: "" })).toBe(false);
    // Batched Composer send/queue/follow-up clear (setPrompt(blank) + setSending(false)).
    expect(shouldResetPasteEditor({ editing: true, text: "", readOnly: false, editorText: log })).toBe(true);
    // Room send clear while readOnly is true.
    expect(shouldResetPasteEditor({ editing: true, text: "", readOnly: true, editorText: log })).toBe(true);
    // Attachment-only send after manually deleting all text in CodeMirror.
    expect(shouldResetPasteEditor({ editing: true, text: "", pastes: [], readOnly: true, editorText: "" })).toBe(true);
    // Programmatic clear before CodeMirror finished mounting.
    expect(shouldResetPasteEditor({ editing: true, text: "", readOnly: false, editorText: undefined })).toBe(true);
  });
});

describe("粘贴文本草稿", () => {
  const draft: PasteDraft = { text: "前" + log + "后", pastes: [{ from: 1, to: log.length + 1 }] };
  const save = (data: Record<string, PasteDraft>) => savePromptTexts(Object.entries(data), new Set(Object.keys(data)));

  it("stores one copy of the raw prompt in the same record as optional ranges, preserving old drafts", () => {
    const old = { text: "原来的正文 [Pasted text](orca-paste:literal)" };
    const { serialized, skipped } = save({ old, chat: draft });
    expect(skipped).toBe(false);
    expect(JSON.parse(serialized).chat).toBe(draft.text);
    expect(serialized.match(/日志行 0/g)).toHaveLength(1);
    expect(loadPromptTexts(serialized)).toEqual({ old, chat: draft });
    expect(loadPromptTexts(JSON.stringify({ old: old.text }))).toEqual({ old });
    expect(savePromptTexts([["closed", draft]], new Set()).serialized).toBe("{}");
    const pending = { ...draft, pasteMissing: true as const };
    expect(loadPromptTexts(save({ chat: pending }).serialized).chat).toEqual(pending);
  });

  it("flags missing, out-of-range or overlapping folds and never substitutes guessed data", () => {
    const data = JSON.parse(save({ chat: draft }).serialized);
    for (const bad of [null, {}, { length: 0, ranges: [[0, 1]] },
      ...[[[0, 5], [3, 6]], [[-1, 3]], [[1.2, 5]], [[0, 9999]], [[]], []]
        .map(ranges => ({ length: draft.text.length, ranges }))]) {
      data.$pasteRanges.chat = bad;
      expect(loadPromptTexts(JSON.stringify(data)).chat).toEqual({ text: draft.text, pasteMissing: true });
    }
    const missing = JSON.parse(save({ chat: draft }).serialized);
    delete missing.chat;
    const recovered = loadPromptTexts(JSON.stringify(missing));
    expect(recovered.chat).toEqual({ text: "", pasteMissing: true });
    expect(loadPromptTexts(save(recovered).serialized)).toEqual(recovered);
    expect(() => loadPromptTexts("corrupt")).toThrow();
    expect(() => loadPromptTexts("[]")).toThrow();
  });

  it("shows the actual text for review if a same-length draft or its offsets were changed", () => {
    const data = JSON.parse(save({ chat: draft }).serialized);
    data.chat = draft.text.replace("日志行", "其他行");
    expect(loadPromptTexts(JSON.stringify(data)).chat).toEqual({ text: data.chat, pasteMissing: true });
    data.chat = draft.text;
    data.$pasteRanges.chat.ranges[0][0] = 0;
    expect(loadPromptTexts(JSON.stringify(data)).chat).toEqual({ text: draft.text, pasteMissing: true });
  });

  it("retains an explicit missing record when the combined draft limit evicts an older paste", () => {
    const newest = { text: "x".repeat(draftTextLimit) };
    const { serialized, skipped } = save({ chat: draft, newest });
    expect(skipped).toBe(true);
    expect(serialized).not.toContain("日志行");
    expect(loadPromptTexts(serialized)).toEqual({ chat: { text: "", pasteMissing: true }, newest });
  });
});
