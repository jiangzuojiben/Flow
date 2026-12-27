import { EditorState, StateEffect, StateField, Transaction, type ChangeDesc } from "@codemirror/state";
import { Decoration, EditorView, keymap, placeholder, WidgetType, type ViewUpdate } from "@codemirror/view";
import { history, historyKeymap, insertNewline, invertedEffects, isolateHistory, redo, standardKeymap } from "@codemirror/commands";
import { pastedRanges, type PasteEdit, type PasteRange } from "./pastedText";

export { undo } from "@codemirror/commands";

// Insertions at either edge belong outside the block. Replacing its entire
// contents deletes it even if the replacement happens to contain the same text.
function moveRanges(ranges: PasteRange[], change: ChangeDesc) {
  return ranges.flatMap(range => {
    const from = change.mapPos(range.from, 1), to = change.mapPos(range.to, -1);
    return from < to ? [{ ...range, from, to }] : [];
  });
}

const setRanges = StateEffect.define<PasteRange[]>();
export const pasteRanges = StateField.define<PasteRange[]>({
  create: () => [],
  update(ranges, tr) {
    // Grouped undo carries inverse effects in reverse chronological order.
    const restore = tr.effects.findLast(effect => effect.is(setRanges));
    if (restore) return restore.value;
    return tr.docChanged ? moveRanges(ranges, tr.changes) : ranges;
  },
});

export function insertPaste(state: EditorState, insert: string) {
  const { from, to } = state.selection.main;
  const changes = { from, to, insert };
  return {
    changes, selection: { anchor: from + insert.length }, scrollIntoView: true, userEvent: "input.paste",
    effects: setRanges.of(pastedRanges(state.field(pasteRanges), changes)), annotations: isolateHistory.of("full"),
  };
}

class PasteWidget extends WidgetType {
  constructor(readonly range: PasteRange, readonly lines: number) { super(); }
  eq(other: PasteWidget) {
    const { from, to, open } = this.range;
    return other.range.from === from && other.range.to === to && other.range.open === open && other.lines === this.lines;
  }
  toDOM(view: EditorView) {
    const { from, to, open } = this.range;
    const chip = document.createElement("span");
    chip.className = "paste-chip";
    const toggle = document.createElement("button"), remove = document.createElement("button");
    toggle.type = remove.type = "button";
    const detail = this.lines > 1 ? this.lines + " 行" : (to - from) + " 字符";
    toggle.textContent = (open ? "▾ " : "▸ ") + "粘贴文本 · " + detail;
    toggle.setAttribute("aria-label", (open ? "收起" : "展开") + "粘贴文本 · " + detail);
    toggle.setAttribute("aria-expanded", String(!!open));
    toggle.onclick = () => {
      const ranges = view.state.field(pasteRanges).map(r => r.from === from ? { ...r, open: !open } : r);
      view.dispatch({
        effects: setRanges.of(ranges), annotations: Transaction.addToHistory.of(false),
        selection: { anchor: open ? to : from }, scrollIntoView: true,
      });
      view.focus();
    };
    remove.textContent = "×";
    remove.disabled = view.state.readOnly;
    remove.title = "移除粘贴文本 · Ctrl+Z 撤销";
    remove.setAttribute("aria-label", "移除粘贴文本 · " + detail);
    remove.onclick = () => {
      if (view.state.readOnly) return;
      view.dispatch({
        changes: { from, to }, selection: { anchor: from }, scrollIntoView: true,
        userEvent: "delete",
      });
      view.focus();
    };
    chip.onmousedown = event => event.preventDefault();
    chip.append(toggle, remove);
    return chip;
  }
}

const marks = EditorView.decorations.compute([pasteRanges], state =>
  Decoration.set(state.field(pasteRanges).flatMap(range => {
    const { from, to, open } = range;
    const widget = new PasteWidget(range, state.doc.lineAt(to).number - state.doc.lineAt(from).number + 1);
    return open ? [
      Decoration.widget({ widget, side: -1 }).range(from),
      Decoration.mark({ class: "paste-content" }).range(from, to),
    ] : [Decoration.replace({ widget }).range(from, to)];
  }), true));

export function pasteExtensions(ranges: PasteRange[]) {
  return [
    pasteRanges.init(() => ranges), marks,
    EditorView.atomicRanges.of(view => Decoration.set(view.state.field(pasteRanges)
      .filter(r => !r.open).map(r => Decoration.replace({}).range(r.from, r.to)))),
    history(), invertedEffects.of(tr => tr.docChanged ? [setRanges.of(tr.startState.field(pasteRanges))] : []),
    EditorState.transactionExtender.of(tr =>
      tr.isUserEvent("delete") && tr.state.field(pasteRanges).length < tr.startState.field(pasteRanges).length
        ? { annotations: isolateHistory.of("full") } : null),
    keymap.of([
      { key: "Mod-Shift-z", run: redo, preventDefault: true },
      { key: "Enter", run: insertNewline, shift: insertNewline }, ...historyKeymap, ...standardKeymap,
    ]),
    // The parent composer routes files through the existing attachment checks.
    EditorView.domEventHandlers({ drop: event => event.dataTransfer?.types.includes("Files") ?? false }),
    EditorView.lineWrapping,
  ];
}

export type InitialPaste = { before: string; ranges: PasteRange[]; edits: PasteEdit[]; current: PasteRange[] };

export function createPasteView(host: HTMLElement, existing: EditorView | null, options: {
  text: string; pastes?: PasteRange[]; readOnly: boolean; label: string; placeholder: string;
  first: InitialPaste | null; onUpdate: (update: ViewUpdate) => void;
}) {
  const { text, pastes, readOnly, first } = options;
  const create = (doc: string, ranges: PasteRange[]) => EditorState.create({
    doc, selection: { anchor: doc.length },
    extensions: [
      pasteExtensions(ranges), EditorState.lineSeparator.of("\n"), placeholder(options.placeholder),
      EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly),
      EditorView.contentAttributes.of({ "aria-label": options.label, "aria-readonly": String(readOnly) }),
      EditorView.updateListener.of(options.onUpdate),
    ],
  });
  // The draft already contains the pastes accepted while the editor loaded.
  // Replay them only for undo/redo and never replace a newer external draft.
  let state = create(first?.before ?? text, first?.ranges ?? pastes ?? []);
  if (first) {
    for (const { from, to, insert } of first.edits) {
      state = state.update({ selection: { anchor: from, head: to } }).state;
      state = state.update(insertPaste(state, insert)).state;
    }
    if (state.doc.toString() !== text) state = create(text, pastes ?? []);
  }
  if (!existing) return new EditorView({ parent: host, state });
  existing.setState(state);
  return existing;
}
