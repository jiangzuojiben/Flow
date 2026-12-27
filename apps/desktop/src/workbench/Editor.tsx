import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers } from "@codemirror/view";
import { defaultKeymap, history, historyField, historyKeymap, indentWithTab } from "@codemirror/commands";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { bracketMatching, defaultHighlightStyle, foldGutter, indentOnInput, syntaxHighlighting } from "@codemirror/language";
import { openSearchPanel, searchKeymap } from "@codemirror/search";
import { oneDarkHighlightStyle } from "@codemirror/theme-one-dark";
import { CodeXml, Copy, Eye, MessageSquarePlus, RefreshCw, Save, WrapText } from "lucide-react";
import type { WorkspaceFile, WorktreeRecord } from "@flow/shared";
import { copyText, flow, notice, report, show } from "./actions";
import { useBuffers, useDesk } from "./desk";
import { type Tab } from "./tabs";
import { IconButton } from "./ui";
import Reply from "./Reply";
import { contextText } from "./review";
import { useColorScheme } from "./useAppearance";

const wrapping = new Compartment();
const highlighting = new Compartment();
const highlights = {
  dark: [EditorView.darkTheme.of(true), syntaxHighlighting(oneDarkHighlightStyle)],
  light: [EditorView.darkTheme.of(false), syntaxHighlighting(defaultHighlightStyle)],
};

async function language(path: string) {
  const ext = path.toLowerCase().split(".").at(-1)!;
  if (/^[mc]?[jt]sx?$/.test(ext)) {
    const { javascript } = await import("@codemirror/lang-javascript");
    return javascript({ typescript: ext.includes("ts"), jsx: ext.endsWith("x") });
  }
  switch (ext) {
    case "json": return (await import("@codemirror/lang-json")).json();
    case "md": case "markdown": return (await import("@codemirror/lang-markdown")).markdown();
    case "css": return (await import("@codemirror/lang-css")).css();
    case "html": case "htm": return (await import("@codemirror/lang-html")).html();
    case "py": return (await import("@codemirror/lang-python")).python();
    default: return [];
  }
}

const theme = EditorView.theme({
  "&": { height: "100%", color: "var(--text)", backgroundColor: "var(--canvas)", fontSize: "var(--editor-font-size)" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--font-mono)", lineHeight: "1.6" },
  ".cm-content": { padding: "12px 0", caretColor: "var(--text)" },
  ".cm-content ::selection, .cm-content::selection": { backgroundColor: "var(--selection)", color: "var(--selection-text)" },
  ".cm-gutters": { backgroundColor: "var(--canvas)", color: "var(--muted)", border: "none" },
  ".cm-activeLine, .cm-activeLineGutter": { backgroundColor: "var(--hover)" },
  ".cm-panels, .cm-tooltip": { backgroundColor: "var(--surface)", color: "var(--text)" },
  ".cm-searchMatch": { backgroundColor: "var(--match-bg)", outline: "1px solid var(--warning)" },
});

// Keep undo/selection local to the open tab. Serialized state avoids retaining
// destroyed views, event listeners and React closures. Never write it to disk.
const historyFields = { history: historyField };
const recent = new Map<string, { state: ReturnType<EditorState["toJSON"]>; x: number; y: number }>();
function isOpen(key: string) {
  const wt = key.slice(0, key.indexOf(":"));
  return useDesk.getState().layouts[wt]?.groups.some(g => g.tabs.some(t => wt + ":" + t.id === key));
}
useDesk.subscribe(() => {
  for (const key of recent.keys()) if (!isOpen(key)) recent.delete(key);
});

export function Editor({ wt, tab, focused }: {
  wt: WorktreeRecord; tab: Extract<Tab, { kind: "file" }>; focused: boolean;
}) {
  const key = wt.id + ":" + tab.id;
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const base = useRef<WorkspaceFile | null>(null);
  const dirty = useBuffers(s => !!s.files[key]);
  const wrap = useDesk(s => s.prefs.wrapLines);
  const scheme = useColorScheme();
  const font = useDesk(s => s.prefs.codeFontFamily);
  const size = useDesk(s => s.prefs.editorFont);
  const markdown = /\.(md|markdown)$/i.test(tab.path);
  const [preview, setPreview] = useState(false);
  const toggleWrap = () => useDesk.getState().configure({ wrapLines: !useDesk.getState().prefs.wrapLines });
  const context = () => {
    const { doc, selection } = view.current!.state;
    const range = selection.main;
    const line = doc.lineAt(range.from);
    const finish = doc.lineAt(Math.max(range.from, range.to - 1));
    const excerpt = range.empty ? line.text : doc.sliceString(range.from, range.to);
    return { wtId: wt.id, path: tab.path, from: line.number, to: finish.number, excerpt };
  };
  const review = () => {
    const scope = context();
    if (scope.excerpt.length > 4000) return notice("请选中 4,000 个字符以内的代码。");
    show({ type: "review", scope });
  };
  const [reload, setReload] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const saving = useRef(false);
  const save = async () => {
    const file = useBuffers.getState().files[key];
    if (!file || saving.current) return;
    saving.current = true;
    try {
      const result = await flow().dispatchCommand({ type: "files.save", worktreeId: wt.id, file });
      base.current = result.file;
      const current = useBuffers.getState().files[key];
      useBuffers.getState().setFile(key, current && current !== file
        ? { ...current, version: result.file.version } : undefined);
      notice("已保存 " + tab.path);
    } finally {
      saving.current = false;
    }
  };
  useEffect(() => {
    let stale = false;
    setError("");
    setLoaded(false);
    Promise.all([flow().dispatchCommand({ type: "files.read", worktreeId: wt.id, path: tab.path }), language(tab.path)])
      .then(([{ file }, syntax]) => {
      if (stale || !host.current) return;
      const buffer = useBuffers.getState().files[key];
      const original = file.text.replace(/\r\n/g, "\n");
      base.current = { ...file, text: original, version: buffer?.version ?? file.version };
      const doc = buffer?.text ?? original;
      const cached = recent.get(key);
      recent.delete(key);
      const extensions: Extension[] = [
          lineNumbers(), highlightActiveLine(), highlightActiveLineGutter(), history(),
          indentOnInput(), bracketMatching(), foldGutter(), syntax, theme, highlighting.of(highlights[scheme]),
          wrapping.of(useDesk.getState().prefs.wrapLines ? EditorView.lineWrapping : []),
          keymap.of([
            { key: "Mod-s", run: () => { report(save()); return true; } },
            ...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab,
          ]),
          EditorView.updateListener.of(update => {
            if (!update.docChanged || !base.current) return;
            const text = update.state.doc.toString();
            useBuffers.getState().setFile(key, text === base.current.text.replace(/\r\n/g, "\n") ? undefined :
              { ...base.current, text });
          }),
      ];
      const restore = cached && cached.state.doc === doc;
      const state = restore ? EditorState.fromJSON(cached.state, { extensions }, historyFields) :
        EditorState.create({ doc, extensions });
      const editor = new EditorView({ parent: host.current, state });
      if (restore) editor.scrollDOM.scrollTo(cached.x, cached.y);
      view.current = editor;
      setLoaded(true);
    }).catch(e => { if (!stale) setError(e.message); });
    return () => {
      stale = true;
      const editor = view.current;
      if (editor && isOpen(key)) {
        recent.set(key, {
          state: editor.state.toJSON(historyFields),
          x: editor.scrollDOM.scrollLeft, y: editor.scrollDOM.scrollTop,
        });
        if (recent.size > 12) recent.delete(recent.keys().next().value!);
      }
      editor?.destroy();
      view.current = null;
    };
  }, [wt.id, tab.path, key, reload]);
  useLayoutEffect(() => {
    const editor = view.current;
    if (loaded && editor && highlighting.get(editor.state) !== highlights[scheme]) {
      editor.dispatch({ effects: highlighting.reconfigure(highlights[scheme]) });
    }
  }, [scheme, loaded]);
  useLayoutEffect(() => { view.current?.requestMeasure(); }, [font, size]);
  useEffect(() => {
    view.current?.dispatch({ effects: wrapping.reconfigure(wrap ? EditorView.lineWrapping : []) });
  }, [wrap]);
  useEffect(() => {
    const editor = view.current;
    if (!loaded || !editor || !tab.line) return;
    const pos = editor.state.doc.line(Math.max(1, Math.min(tab.line, editor.state.doc.lines))).from;
    editor.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: "center" }) });
    // A search result requests a single jump, not a permanent cursor position.
    useDesk.getState().update(wt.id, l => ({ ...l, groups: l.groups.map(group => ({
      ...group, tabs: group.tabs.map(t => t.id === tab.id ? { ...tab, line: undefined } : t),
    })) }));
  }, [tab.line, loaded]);
  useEffect(() => {
    const editor = view.current;
    if (!focused || !loaded || !editor) return;
    if (!preview) editor.focus();
    const find = () => { setPreview(false); openSearchPanel(editor); };
    const handle = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
        document.querySelector("dialog[open], .popup") || !(event.target as Element)?.closest?.(".editor-pane") && !preview) return;
      const { code, altKey, shiftKey } = event;
      const mod = event.ctrlKey || event.metaKey;
      let run: (() => void) | undefined;
      if (mod && shiftKey && code === "KeyV" && markdown) run = () => setPreview(v => !v);
      if (mod && !shiftKey && !altKey && code === "KeyS") run = () => report(save());
      if (mod && !shiftKey && !altKey && code === "KeyH") run = find;
      if (!mod && altKey && code === "KeyZ") run = toggleWrap;
      if (!preview && mod && altKey && code === "KeyC") run = () => copyText(contextText(context()));
      if (!preview && mod && shiftKey && code === "KeyA") run = review;
      if (!run) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) run();
    };
    window.addEventListener("flow:find", find);
    window.addEventListener("keydown", handle, true);
    return () => {
      window.removeEventListener("flow:find", find);
      window.removeEventListener("keydown", handle, true);
    };
  }, [focused, loaded, preview]);
  const refresh = () => { useBuffers.getState().setFile(key, undefined); setReload(i => i + 1); };
  return <div className="editor-pane">
    <div className="editor-header">
      <span className="truncate">{tab.path}</span>
      <div className="spacer"/>
      {markdown && <IconButton label={preview ? "返回编辑 (Ctrl+Shift+V)" : "预览 Markdown (Ctrl+Shift+V)"}
        disabled={!loaded} aria-pressed={preview} onClick={() => setPreview(v => !v)}>{preview ? <CodeXml/> : <Eye/>}</IconButton>}
      {!preview && <>
        <IconButton label="添加评审意见 (Ctrl+Shift+A)" disabled={!loaded} onClick={review}><MessageSquarePlus/></IconButton>
        <IconButton label="自动换行 (Alt+Z)" aria-pressed={wrap} onClick={toggleWrap}><WrapText/></IconButton>
      </>}
      <IconButton label="复制相对路径" onClick={() => copyText(tab.path)}><Copy/></IconButton>
      <IconButton label="重新加载文件" onClick={() => dirty ? show({
        type: "confirm", title: "重新加载文件？", message: "将放弃当前文件中未保存的更改。", accept: "重新加载", run: refresh,
      }) : refresh()}><RefreshCw/></IconButton>
      <IconButton label="保存文件 (Ctrl+S)" disabled={!dirty} onClick={() => report(save())}><Save/></IconButton>
    </div>
    {error && <div className="empty-note">{error}</div>}
    {preview && <article tabIndex={0} className="markdown-preview message-body">
      <Reply content={view.current?.state.doc.toString() ?? ""} wt={wt} path={tab.path}/>
    </article>}
    <div ref={host} className="editor-content" hidden={preview}/>
  </div>;
}
