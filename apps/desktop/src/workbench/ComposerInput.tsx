import { useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type KeyboardEventHandler } from "react";
import { clipboardText, draftTextLimit, longPaste, pastedRanges, shouldResetPasteEditor } from "./pastedText";
import type { InitialPaste } from "./pasteEditor";
import type { useComposerField } from "./useComposerField";
import "./pastedText.css";

type Props = ReturnType<typeof useComposerField>["fieldProps"] & {
  "aria-label": string;
  placeholder: string;
  readOnly: boolean;
  onKeyDown: KeyboardEventHandler<HTMLElement>;
  onFiles?: (files: FileList) => void;
  clearMissing?: () => void;
};

export function ComposerInput(props: Props) {
  const { input, editor, text, pastes, readOnly, style, onKeyDown, onFiles, clearMissing, setCursor, onChange } = props;
  const host = useRef<HTMLDivElement>(null);
  const first = useRef<InitialPaste | null>(null);
  const refocus = useRef(false);
  const latest = useRef(props);
  const [driver, setDriver] = useState<typeof import("./pasteEditor") | null>();
  const [editing, setEditing] = useState(!!pastes?.length);
  const [removed, setRemoved] = useState(false);
  const [error, setError] = useState("");
  const needed = editing || !!pastes?.length;
  const rich = !!driver && needed;

  useEffect(() => {
    if (!needed || driver !== undefined) return;
    let active = true;
    import("./pasteEditor").then(module => {
      if (!active) return;
      refocus.current = document.activeElement === input.current;
      setDriver(module);
    }, () => {
      if (!active) return;
      first.current = null;
      setDriver(null);
      setError("无法加载折叠编辑器，已保留正文。请使用纯文本编辑。");
    });
    return () => { active = false; };
  }, [needed, driver]);

  // Use the native textarea until the first block. Keep the editor after
  // deleting the final block so undo/redo still work, up to the next send.
  useLayoutEffect(() => { latest.current = props; });
  useLayoutEffect(() => {
    const view = editor.current;
    const active = document.activeElement;
    const focused = active === input.current || (refocus.current && (!active || active === document.body));
    if (shouldResetPasteEditor({ editing, text, pastes, readOnly, editorText: view?.state.doc.toString() })) {
      refocus.current = focused;
      first.current = null;
      setEditing(false);
      setRemoved(false);
      return;
    }
    if (!rich) {
      if (refocus.current) input.current?.focus({ preventScroll: true });
      refocus.current = false;
      return;
    }
    if (!editing) setEditing(true);
    if (view && view.state.doc.toString() === text && view.state.readOnly === readOnly) return;
    if (readOnly && !view?.state.readOnly) refocus.current = focused;
    setRemoved(false);
    editor.current = driver.createPasteView(host.current!, view, {
      text, pastes, readOnly, first: first.current, label: props["aria-label"], placeholder: props.placeholder,
      onUpdate(update) {
        const pos = update.state.selection.main.head;
        const ranges = update.state.field(driver.pasteRanges);
        const previous = update.startState.field(driver.pasteRanges);
        if (update.docChanged) {
          setError("");
          setRemoved(ranges.length < previous.length && update.transactions.some(tr => tr.isUserEvent("delete")));
          latest.current.onChange(update.state.doc.toString(), pos, ranges);
        } else if (update.selectionSet) latest.current.setCursor(pos);
      },
    });
    input.current = editor.current.contentDOM;
    if (!readOnly) {
      if (focused || first.current) editor.current.focus();
      refocus.current = false;
    }
    first.current = null;
  }, [driver, rich, editing, text, pastes, readOnly]);
  useLayoutEffect(() => {
    editor.current?.requestMeasure();
  }, [style.fontFamily, style.fontSize]);
  useLayoutEffect(() => () => {
    editor.current?.destroy();
    editor.current = null;
  }, [rich]);

  const paste = (e: ClipboardEvent<HTMLElement>) => {
    if (e.defaultPrevented) return;
    if (readOnly) { e.preventDefault(); return; }
    setError("");
    if (!e.clipboardData) {
      e.preventDefault();
      setError("无法读取剪贴板中的文字，请重新复制后再粘贴。");
      return;
    }
    if (e.clipboardData.files.length) {
      e.preventDefault();
      if (onFiles) onFiles(e.clipboardData.files);
      else setError("群聊暂不支持文件附件，请粘贴纯文本。");
      return;
    }
    const field = input.current;
    const view = editor.current;
    const selected = props.selection();
    if (!selected) { e.preventDefault(); return; }
    const { from, to } = selected;
    const length = field instanceof HTMLTextAreaElement ? field.value.length : text.length;
    let value: string;
    try {
      value = clipboardText(e.clipboardData, draftTextLimit - length + to - from);
    } catch (err) {
      e.preventDefault();
      setError((err as Error).message);
      return;
    }
    if (!value || driver === null || !longPaste(value) && !needed && !first.current) return;
    e.preventDefault();
    if (view && driver) {
      view.dispatch(longPaste(value) ? driver.insertPaste(view.state, value) : {
        ...view.state.replaceSelection(value), scrollIntoView: true, userEvent: "input.paste",
      });
    }
    else if (field instanceof HTMLTextAreaElement) {
      const batch = first.current ??= { before: field.value, ranges: pastes ?? [], edits: [], current: pastes ?? [] };
      const edit = { from, to, insert: value };
      batch.edits.push(edit);
      batch.current = pastedRanges(batch.current, edit);
      field.setRangeText(value, from, to, "end");
      onChange(field.value, field.selectionStart, batch.current);
      setEditing(true);
    }
  };
  const events = {
    onCompositionStart: props.onCompositionStart, onCompositionEnd: props.onCompositionEnd, onBlur: props.onBlur,
    onPasteCapture: paste, onKeyDownCapture: (e: React.KeyboardEvent<HTMLElement>) => {
      if (e.target === input.current) onKeyDown(e);
    },
  };
  return <>
    {error && <div role="alert" className="composer-alert">{error}
      <button className="underline" onClick={() => setError("")}>关闭</button></div>}
    {clearMissing && <div role="alert" className="composer-alert">
      粘贴文本记录已失效。请核对正文，重新粘贴缺失的内容。
      <button className="underline" onClick={clearMissing}>移除失效记录</button>
    </div>}
    {rich && removed && !readOnly && <div role="status" className="paste-undo">
      已移除粘贴文本
      <button title="撤销移除 · Ctrl+Z" onClick={() => {
        if (editor.current && driver.undo(editor.current)) editor.current.focus();
      }}>撤销移除</button>
    </div>}
    {rich ? <div className="paste-editor" style={style} ref={host} {...events}/> :
      <textarea {...events} style={style} rows={1} ref={el => { input.current = el; }} value={text} readOnly={readOnly || needed && driver === undefined}
        aria-label={props["aria-label"]} spellCheck={false} placeholder={props.placeholder}
        onSelect={e => setCursor(e.currentTarget.selectionStart)}
        onChange={e => { setError(""); onChange(e.target.value, e.target.selectionStart); }}/>}
  </>;
}
