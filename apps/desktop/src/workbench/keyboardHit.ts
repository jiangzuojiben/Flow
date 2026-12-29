import { StateEffect, StateField } from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";

// The browser only paints a native selection in the focused input.
export const showKeyboardHit = StateEffect.define<boolean>();
export const keyboardHit = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(previous, transaction) {
    if (transaction.effects.some(effect => effect.is(showKeyboardHit))) {
      const range = transaction.newSelection.main;
      if (!range.empty) return Decoration.set([Decoration.mark({ class: "cm-keyboard-hit" }).range(range.from, range.to)]);
    }
    return transaction.selection || transaction.docChanged ? Decoration.none : previous;
  },
  provide: field => EditorView.decorations.from(field),
});
