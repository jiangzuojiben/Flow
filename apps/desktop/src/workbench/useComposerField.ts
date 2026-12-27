import { useLayoutEffect, useRef, useState } from "react";
import { fontStack } from "./appearance";
import { useDesk } from "./desk";

// Restore the caret as part of the same commit that inserts a completion.
// Waiting for the next animation frame loses keystrokes in background windows.
export function useComposerField(text: string, update: (text: string) => void) {
  const input = useRef<HTMLTextAreaElement>(null);
  const caret = useRef<number | null>(null);
  const [composing, setComposing] = useState(false);
  const [cursor, setCursor] = useState(0);
  const [hideHints, setHideHints] = useState(false);
  const fontSize = useDesk(s => s.prefs.chatFont);
  const fontFamily = fontStack(useDesk(s => s.prefs.chatFontFamily || s.prefs.uiFontFamily));

  useLayoutEffect(() => {
    const field = input.current;
    if (!field) return;
    field.style.height = "0";
    field.style.height = field.scrollHeight + "px";
  }, [text, fontFamily, fontSize]);
  useLayoutEffect(() => {
    const field = input.current;
    if (!field || caret.current === null) return;
    const next = caret.current;
    caret.current = null;
    field.focus({ preventScroll: true });
    field.setSelectionRange(next, next);
  });
  const insert = (value: string, token = "") => {
    const field = input.current!;
    const start = token ? cursor - token.length : field.selectionStart;
    const end = token ? cursor : field.selectionEnd;
    const prefix = !token && start > 0 && !/\s/.test(text[start - 1]) ? " " : "";
    caret.current = start + prefix.length + value.length;
    setHideHints(false);
    setCursor(caret.current);
    update(text.slice(0, start) + prefix + value + text.slice(end));
  };
  const fieldProps = {
    ref: input, rows: 1, value: text, spellCheck: false, style: { fontFamily, fontSize },
    onCompositionStart: () => setComposing(true),
    onCompositionEnd: () => setComposing(false),
    onSelect: (e: React.SyntheticEvent<HTMLTextAreaElement>) => setCursor(e.currentTarget.selectionStart),
    onChange: (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      setCursor(e.target.selectionStart);
      setHideHints(false);
      update(e.target.value);
    },
    onBlur: () => setHideHints(true),
  };
  return {
    fieldProps, input, insert, composing, setCursor, hide: () => setHideHints(true),
    prefix: composing || hideHints ? "" : text.slice(0, cursor),
  };
}
