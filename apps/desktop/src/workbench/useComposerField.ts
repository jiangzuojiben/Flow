import { useLayoutEffect, useRef, useState } from "react";
import { fontStack } from "./appearance";
import { useDesk } from "./desk";
import type { EditorView } from "@codemirror/view";
import type { PasteRange } from "./pastedText";

// Restore the caret as part of the same commit that inserts a completion.
// Waiting for the next animation frame loses keystrokes in background windows.
export function useComposerField(text: string, update: (text: string, pastes?: PasteRange[]) => void, pastes?: PasteRange[]) {
  const input = useRef<HTMLElement>(null);
  const editor = useRef<EditorView>(null);
  const caret = useRef<number | null>(null);
  const [composing, setComposing] = useState(false);
  const [cursor, setCursor] = useState(0);
  const [hideHints, setHideHints] = useState(false);
  const fontSize = useDesk(s => s.prefs.chatFont);
  const fontFamily = fontStack(useDesk(s => s.prefs.chatFontFamily || s.prefs.uiFontFamily));

  useLayoutEffect(() => {
    const field = input.current;
    if (!(field instanceof HTMLTextAreaElement)) return;
    field.style.height = "0";
    field.style.height = field.scrollHeight + "px";
  }, [text, fontFamily, fontSize]);
  useLayoutEffect(() => {
    const field = input.current;
    if (!(field instanceof HTMLTextAreaElement) || caret.current === null) return;
    const next = caret.current;
    caret.current = null;
    field.focus({ preventScroll: true });
    field.setSelectionRange(next, next);
  });
  const selection = () => {
    const field = input.current;
    return field instanceof HTMLTextAreaElement
      ? { from: field.selectionStart, to: field.selectionEnd }
      : editor.current?.state.selection.main;
  };
  const insert = (value: string, token = "") => {
    const field = input.current;
    const view = editor.current;
    const selected = selection();
    if (!selected || view?.state.readOnly || field instanceof HTMLTextAreaElement && field.readOnly) return;
    const start = token ? cursor - token.length : selected.from;
    const end = token ? cursor : selected.to;
    const prefix = !token && start > 0 && !/\s/.test(text[start - 1]) ? " " : "";
    if (view) {
      view.dispatch({ changes: { from: start, to: end, insert: prefix + value },
        selection: { anchor: start + prefix.length + value.length }, scrollIntoView: true, userEvent: "input.complete" });
      view.focus();
      return;
    }
    caret.current = start + prefix.length + value.length;
    setHideHints(false);
    setCursor(caret.current);
    update(text.slice(0, start) + prefix + value + text.slice(end));
  };
  const fieldProps = {
    input, editor, text, pastes, setCursor, selection, style: { fontFamily, fontSize },
    onCompositionStart: () => setComposing(true),
    onCompositionEnd: () => setComposing(false),
    onChange: (value: string, position: number, ranges?: PasteRange[]) => {
      setCursor(position);
      setHideHints(false);
      update(value, ranges);
    },
    onBlur: () => setHideHints(true),
  };
  const lastPaste = pastes?.findLast(r => r.from < cursor);
  return {
    fieldProps, input, insert, composing, setCursor, hide: () => setHideHints(true),
    prefix: composing || hideHints ? "" : text.slice(lastPaste?.to ?? 0, cursor),
  };
}
