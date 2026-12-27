import { isolateHistory, redo, redoDepth, undo, undoDepth } from "@codemirror/commands";
import { Compartment, EditorState, Transaction } from "@codemirror/state";
import { expect, it } from "vitest";
import { diskReplacement, fileHistory, historyFields } from "./editorHistory";

function editor(doc: string) {
  const settings = new Compartment();
  const extensions = [fileHistory, settings.of([])];
  let state = EditorState.create({ doc, extensions });
  const target = {
    get state() { return state; },
    dispatch(tr: Transaction) { state = tr.state; },
  };
  const replace = (insert: string) => ({ changes: { from: 0, to: state.doc.length, insert } });
  return {
    undo: () => undo(target), redo: () => redo(target),
    text: () => state.doc.toString(),
    depth: () => [undoDepth(state), redoDepth(state)],
    edit: (text: string) => target.dispatch(state.update({ ...replace(text), annotations: isolateHistory.of("full") })),
    restore: () => { state = EditorState.fromJSON(state.toJSON(historyFields), { extensions }, historyFields); },
    reload: (text: string) => {
      target.dispatch(state.update({ effects: settings.reconfigure(EditorState.tabSize.of(6)) }));
      const tr = state.update({ ...replace(text), selection: { anchor: text.length } }, diskReplacement());
      expect(tr.annotation(Transaction.remote)).toBe(true);
      target.dispatch(tr);
      expect(state.tabSize).toBe(6);
      expect(state.selection.main.head).toBe(text.length);
    },
  };
}

it("replaces the history of the affected tab only, including after restoring a cached editor", () => {
  const file = editor("AAAA");
  const other = editor("other");
  other.edit("unsaved");
  file.edit("BBBB");
  file.restore();
  expect(file.depth()).toEqual([1, 0]);
  file.reload("CCCC");
  expect(file.undo()).toBe(false);
  expect(file.redo()).toBe(false);
  expect(file.text()).toBe("CCCC");
  file.edit("new");
  file.restore();
  expect(file.undo()).toBe(true);
  expect(file.text()).toBe("CCCC");
  expect(file.undo()).toBe(false);
  expect(file.redo()).toBe(true);
  expect(file.text()).toBe("new");
  expect(other.undo()).toBe(true);
  expect(other.text()).toBe("other");
});

it("drops both branches on successive replacements, including a clean tab with redo history", () => {
  const file = editor("start");
  file.edit("one");
  file.edit("two");
  file.undo();
  expect(file.depth()).toEqual([1, 1]);
  file.reload("new disk");
  expect(file.depth()).toEqual([0, 0]);
  file.edit("scratch");
  file.undo();
  expect(file.depth()).toEqual([0, 1]);
  file.reload("next disk");
  file.restore();
  expect(file.depth()).toEqual([0, 0]);
  expect(file.text()).toBe("next disk");
});

it("accepts a confirmed reload with no text change as a new undo baseline", () => {
  const state = EditorState.create({ doc: "before", extensions: fileHistory });
  const edited = state.update({ changes: { from: 0, to: state.doc.length, insert: "same" } }).state;
  expect(undoDepth(edited)).toBe(1);
  const reload = edited.update(diskReplacement());
  expect(reload.docChanged).toBe(false);
  expect(undoDepth(reload.state)).toBe(0);
  expect(reload.state.doc.toString()).toBe("same");
});
