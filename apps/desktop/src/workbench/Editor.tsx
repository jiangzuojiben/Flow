import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers } from "@codemirror/view";
import { defaultKeymap, historyKeymap, indentWithTab } from "@codemirror/commands";
import { Compartment, EditorSelection, EditorState, MapMode, Transaction, type Extension } from "@codemirror/state";
import { diff } from "@codemirror/merge";
import { bracketMatching, defaultHighlightStyle, foldGutter, indentOnInput, syntaxHighlighting } from "@codemirror/language";
import { openSearchPanel, searchKeymap } from "@codemirror/search";
import { oneDarkHighlightStyle } from "@codemirror/theme-one-dark";
import { CodeXml, Copy, Eye, LoaderCircle, MessageSquarePlus, RefreshCw, Save, WrapText } from "lucide-react";
import { mediaType, type WorktreeRecord } from "@flow/shared";
import { inlineHtmlMedia, workspaceMedia, type MediaItem } from "./media";
import { ChatMedia } from "./ChatMedia";
import { PdfViewer } from "./MediaViewer";
import { copyText, flow, notice, overlayOpen, report, selected, show } from "./actions";
import { matchShortcut } from "./keybindings";
import { shortcutBlocked } from "./shortcuts";
import { useBuffers, useDesk } from "./desk";
import { type Tab } from "./tabs";
import { IconButton } from "./ui";
import Reply from "./Reply";
import { contextText } from "./review";
import { useColorScheme } from "./useAppearance";
import { activeEditors, recentEditors as recent, savingFiles as saves } from "./fileRename";
import { searchRequests } from "./searchSelection";
import { searchPosition, trackEdits, verifyLine } from "./searchPosition";
import { EditorFile, editorFile, readError, type DiskStatus } from "./editorFile";
import { diskReplacement, fileHistory, historyFields } from "./editorHistory";
import { ExternalFileChange } from "./ExternalFileChange";
import { keyboardHit, showKeyboardHit } from "./keyboardHit";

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
function replaceText(editor: EditorView, text: string, scroll = editor.scrollSnapshot()) {
  const { state } = editor;
  const previous = state.doc.toString();
  const changes = state.changes(diff(previous, text, { scanLimit: 500, timeout: 100 }).map(c => ({
    from: c.fromA, to: c.toA, insert: text.slice(c.fromB, c.toB),
  })));
  // A generated file can be rewritten as one large replacement. Positions
  // inside a deleted block have no surviving anchor, so retain line/column.
  const next = changes.apply(state.doc);
  const fallback = (pos: number) => {
    const before = state.doc.lineAt(pos);
    const after = next.line(Math.min(before.number, next.lines));
    return Math.min(after.to, after.from + (pos - before.from));
  };
  const deleted = (pos: number) => changes.mapPos(pos, 1, MapMode.TrackDel) === null;
  const top = scroll.value.range.head;
  // Map the snapshot's single anchor by the replacement prefix so its pixel
  // offset and horizontal scroll survive even when the whole block changed.
  const scrollChanges = deleted(top) ?
    state.changes({ from: 0, to: top, insert: next.slice(0, fallback(top)) }) : changes;
  const selection = EditorSelection.create(state.selection.ranges.map(range => {
    const mapped = range.map(changes, 1);
    if (!deleted(range.anchor) && !deleted(range.head)) return mapped;
    return EditorSelection.range(deleted(range.anchor) ? fallback(range.anchor) : mapped.anchor,
      deleted(range.head) ? fallback(range.head) : mapped.head);
  }), state.selection.mainIndex);
  editor.dispatch({ changes, selection, effects: scroll.map(scrollChanges) }, diskReplacement());
}
function isOpen(key: string) {
  const wt = key.slice(0, key.indexOf(":"));
  return useDesk.getState().layouts[wt]?.groups.some(g => g.tabs.some(t => wt + ":" + t.id === key));
}
useDesk.subscribe(() => {
  for (const key of recent.keys()) if (!isOpen(key)) recent.delete(key);
});

const Model3DViewer = lazy(() => import("./viewers/Model3DViewer"));
const TextureViewer = lazy(() => import("./viewers/TextureViewer"));
const HtmlVisualViewer = lazy(() => import("./viewers/HtmlVisualViewer"));

const TEXT_PREVIEW_MEDIA_RE = /\.(?:html?|svg|obj|gltf)$/i;
type TextPreviewKind = "markdown" | "html" | "svg" | "model3d";

function textPreviewKind(path: string): TextPreviewKind | undefined {
  if (/\.(?:md|markdown)$/i.test(path)) return "markdown";
  if (/\.html?$/i.test(path)) return "html";
  if (/\.svg$/i.test(path)) return "svg";
  if (/\.(?:obj|gltf)$/i.test(path)) return "model3d";
  return undefined;
}

const PREVIEW_LABELS: Record<TextPreviewKind, string> = {
  markdown: "预览 Markdown",
  html: "预览 HTML",
  svg: "预览 SVG",
  model3d: "预览 3D 模型",
};

function EditorViewerFallback({ label }: { label: string }) {
  return <div className="flow-viewer-status">
    <LoaderCircle size={18} className="animate-spin"/>
    <span>{label}</span>
  </div>;
}

function SvgEditorPreview({ svg, name }: { svg: string; name: string }) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
    const objectUrl = URL.createObjectURL(blob);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [svg]);
  return <div className="media-file editor-svg-preview">
    {url && <img src={url} alt={name} className="editor-svg-image"/>}
  </div>;
}

function DirectMediaView({ item }: { item: MediaItem }) {
  if (item.kind === "model3d") {
    return <Suspense fallback={<EditorViewerFallback label="正在初始化 3D 预览器…"/>}>
      <Model3DViewer item={item} mode="modal"/>
    </Suspense>;
  }
  if (item.kind === "texture") {
    return <Suspense fallback={<EditorViewerFallback label="正在初始化贴图预览器…"/>}>
      <TextureViewer item={item} mode="modal"/>
    </Suspense>;
  }
  if (item.kind === "pdf") {
    return <PdfViewer item={item} mode="modal"/>;
  }
  if (item.kind === "html") {
    return <Suspense fallback={<EditorViewerFallback label="正在加载 HTML 沙箱预览…"/>}>
      <HtmlVisualViewer item={item} mode="modal"/>
    </Suspense>;
  }
  return <ChatMedia item={item} defaultExpanded/>;
}

type EditorProps = {
  wt: WorktreeRecord; tab: Extract<Tab, { kind: "file" }>; focused: boolean;
};

export function Editor(props: EditorProps) {
  const { wt, tab } = props;
  const [revision, reload] = useState(0);
  const mime = mediaType(tab.path);
  // Text-based previewable formats (.html/.htm/.svg/.obj/.gltf) stay editable in TextEditor with a source/preview toggle.
  const textPreviewable = TEXT_PREVIEW_MEDIA_RE.test(tab.path);
  const item = mime && !textPreviewable && workspaceMedia(flow().serverUrl, wt.id, tab.path);
  if (!item) return <TextEditor {...props}/>;
  const fullPane = item.kind === "model3d" || item.kind === "texture" || item.kind === "pdf" || item.kind === "html";
  return <div className="editor-pane">
    <div className="editor-header">
      <span className="truncate">{tab.path}</span>
      <div className="spacer"/>
      <IconButton label="复制相对路径" onClick={() => copyText(tab.path)}><Copy/></IconButton>
      <IconButton label="重新加载文件" onClick={() => reload(i => i + 1)}><RefreshCw/></IconButton>
    </div>
    <div className="media-file" data-full={fullPane ? "true" : undefined}>
      <DirectMediaView key={item.src + ":" + revision} item={item}/>
    </div>
  </div>;
}

function TextEditor({ wt, tab, focused }: EditorProps) {
  const key = wt.id + ":" + tab.id;
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const session = useRef<EditorFile | null>(null);
  const [status, setStatus] = useState<DiskStatus>({});
  const dirty = useBuffers(s => !!s.files[key]);
  const wrap = useDesk(s => s.prefs.wrapLines);
  const scheme = useColorScheme();
  const font = useDesk(s => s.prefs.codeFontFamily);
  const size = useDesk(s => s.prefs.editorFont);
  const previewKind = textPreviewKind(tab.path);
  const [preview, setPreview] = useState(false);
  const [previewNonce, setPreviewNonce] = useState(0);
  const modelPreviewItem = useMemo(
    () => previewKind === "model3d" ? workspaceMedia(flow().serverUrl, wt.id, tab.path) : undefined,
    [previewKind, wt.id, tab.path],
  );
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
  const save = async () => {
    if (!session.current || saves.has(key)) return;
    const pending = session.current.run("save");
    saves.set(key, pending);
    try { await pending; } finally { saves.delete(key); }
  };
  // Capture the viewport before React detaches the scroll container on tab switches.
  useLayoutEffect(() => {
    let stale = false;
    const draft = () => useBuffers.getState().files[key];
    const target = { worktreeId: wt.id, path: tab.path };
    setError("");
    setLoaded(false);
    const read = async () => {
      // Tab switching destroys the view, but a pending save owns the draft
      // until its final version is known.
      await saves.get(key);
      try {
        const { file } = await flow().dispatchCommand({ type: "files.read", ...target });
        return { disk: editorFile(file), error: undefined };
      } catch (error) {
        return { disk: undefined, error: readError(error) };
      }
    };
    // A missing optional language bundle must not hide a readable document,
    // including unsaved edits restored from a different tab.
    Promise.all([read(), language(tab.path).catch(() => null)]).then(([{ disk, error }, syntax]) => {
      if (stale || !host.current) return;
      const doc = draft()?.text ?? disk?.text;
      if (doc === undefined) return setError(error!);
      if (syntax === null) notice("语法高亮不可用，已按纯文本打开 " + tab.path);
      const cached = recent.get(key);
      recent.delete(key);
      const extensions: Extension[] = [
          lineNumbers(), highlightActiveLine(), highlightActiveLineGutter(), fileHistory, keyboardHit,
          indentOnInput(), bracketMatching(), foldGutter(), syntax ?? [], theme, highlighting.of(highlights[scheme]),
          wrapping.of(useDesk.getState().prefs.wrapLines ? EditorView.lineWrapping : []),
          keymap.of([
            ...defaultKeymap, ...historyKeymap, ...searchKeymap.filter(binding => binding.run !== openSearchPanel), indentWithTab,
          ]),
          EditorView.updateListener.of(update => {
            if (update.docChanged && !update.transactions.some(t => t.annotation(Transaction.remote))) {
              const previous = useBuffers.getState().files[key];
              session.current?.edit(update.state.doc.toString());
              const next = useBuffers.getState().files[key];
              if (next) trackEdits(previous, next, update.changes);
            }
          }),
      ];
      const restoreHistory = cached?.state.doc === doc;
      const state = cached
        ? EditorState.fromJSON(cached.state, { extensions }, restoreHistory ? historyFields : undefined)
        : EditorState.create({ doc, extensions });
      const editor = new EditorView({ parent: host.current, state, scrollTo: cached?.scroll });
      if (cached && !restoreHistory) replaceText(editor, doc, cached.scroll);
      activeEditors.set(key, () => ({
        state: editor.state.toJSON(historyFields),
        scroll: editor.scrollSnapshot(),
      }));
      view.current = editor;
      session.current = new EditorFile({
        draft, setDraft: value => useBuffers.getState().setFile(key, value),
        publish: setStatus, replace: text => replaceText(editor, text), composing: () => editor.compositionStarted,
        check: async version => (await flow().dispatchCommand({ type: "files.check", ...target, version })).file,
        save: async file => {
          const result = await flow().dispatchCommand({ type: "files.save", worktreeId: wt.id, file });
          if (!stale) {
            setPreviewNonce(n => n + 1);
            notice("已保存 " + tab.path);
          }
          return result.file;
        },
      }, disk, error);
      setLoaded(true);
    }).catch(e => { if (!stale) setError(e.message); });
    return () => {
      stale = true;
      session.current?.close();
      session.current = null;
      const editor = view.current;
      const snapshot = activeEditors.get(key);
      activeEditors.delete(key);
      if (editor && snapshot && isOpen(key)) {
        recent.set(key, snapshot());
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
    // Resolving a conflict removes its focused button. Keep Ctrl+S available
    // without stealing focus from another pane or an open dialog.
    if (status.busy === false && focused && !preview && !tab.selection?.search && document.activeElement === document.body) {
      view.current?.focus();
    }
  }, [status.busy, focused, preview]);
  useEffect(() => {
    const check = () => {
      if (!document.hidden && !view.current?.compositionStarted) void session.current?.run("poll");
    };
    const timer = setInterval(check, 2000);
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, []);
  useEffect(() => {
    view.current?.dispatch({ effects: wrapping.reconfigure(wrap ? EditorView.lineWrapping : []) });
  }, [wrap]);
  useEffect(() => {
    const editor = view.current;
    if (!tab.line) return;
    const clear = () => useDesk.getState().update(wt.id, l => ({ ...l, groups: l.groups.map(group => ({
      ...group, tabs: group.tabs.map(t => t.kind === "file" && t.id === tab.id && t.selection === tab.selection
        ? { ...t, line: undefined, selection: undefined } : t),
    })) }));
    if (!loaded || !editor) {
      if (error && tab.selection?.search) {
        searchRequests.get(tab.selection)?.fail();
        clear();
      }
      return;
    }
    if (preview) { setPreview(false); return; }
    const apply = (anchor: number, head: number, keepFocus = false) => {
      const scroll = EditorView.scrollIntoView(anchor, { y: "center" });
      editor.dispatch({ selection: { anchor, head }, effects: keepFocus ? [scroll, showKeyboardHit.of(true)] : scroll });
      if (focused && !keepFocus) editor.focus();
    };
    if (tab.selection?.search) {
      const request = searchRequests.get(tab.selection);
      if (!focused || !request || request.signal.aborted) return clear();
      const pending = new AbortController();
      const signal = AbortSignal.any([pending.signal, request.signal]);
      const current = () => {
        const active = selected();
        return !signal.aborted && view.current === editor && active.wt?.id === wt.id &&
          active.tab?.kind === "file" && active.tab.selection === tab.selection;
      };
      const locate = async () => {
        // A tab (including a cached one) may predate the search or an external edit.
        const { file } = await flow().dispatchCommand({ type: "files.read", worktreeId: wt.id, path: tab.path }, signal);
        if (!current()) return;
        const doc = editor.state.doc;
        const position = searchPosition(request.match, file, doc, useBuffers.getState().files[key]);
        const valid = position && await verifyLine(request.fields, position, signal);
        if (!current()) return;
        if (!position || !valid || session.current?.version !== file.version || editor.state.doc !== doc) return request.fail();
        apply(position.anchor, position.head, request.keepFocus);
      };
      void locate().catch(() => { if (current()) request.fail(); })
        .finally(() => { if (!pending.signal.aborted) clear(); });
      return () => pending.abort();
    }
    const line = editor.state.doc.line(Math.max(1, Math.min(tab.line, editor.state.doc.lines)));
    const anchor = Math.min(line.to, line.from + Math.max(0, (tab.selection?.column ?? 1) - 1));
    const head = Math.min(line.to, anchor + Math.max(0, tab.selection?.length ?? 0));
    apply(anchor, head);
    clear();
  }, [tab.line, tab.selection, loaded, error, preview, focused]);
  useEffect(() => {
    const editor = view.current;
    if (!focused || !loaded || !editor) return;
    // Restored editor state may contain an unrelated selection. A search
    // only acquires focus after its specific interval has been verified.
    if (!preview && !overlayOpen() && !tab.selection?.search) editor.focus();
    const find = () => { setPreview(false); openSearchPanel(editor); };
    const handle = (event: KeyboardEvent) => {
      const target = event.target instanceof Element ? event.target : undefined;
      if (!target?.closest(".editor-pane") && !(preview && target === document.body)) return;
      const action = matchShortcut(event, "editor", useDesk.getState().prefs.shortcuts);
      if (!action || shortcutBlocked(event)) return;
      let run: (() => void) | undefined;
      if (action === "preview" && previewKind) run = () => setPreview(v => !v);
      if (action === "save") run = () => report(save());
      if (action === "replace") run = find;
      if (action === "wrap") run = toggleWrap;
      if (!preview && action === "copyContext") run = () => copyText(contextText(context()));
      if (!preview && action === "review") run = review;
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
  const refresh = () => {
    setPreviewNonce(n => n + 1);
    const current = session.current;
    if (!current) return setReload(i => i + 1);
    // The native confirmation dialog returns focus to its opener on close.
    if (!preview) view.current?.focus();
    if (!dirty) return void current.run("poll");
    show({
      type: "confirm", title: "重新加载文件？", message: "将放弃当前文件中未保存的更改。", accept: "重新加载",
      run: () => current.run("reload", status.conflict?.version),
    });
  };
  const fallbackModelPreview = Boolean(!loaded && error && previewKind === "model3d" && modelPreviewItem);
  const showingPreview = preview || fallbackModelPreview;
  const docText = loaded ? (view.current?.state.doc.toString() ?? "") : "";
  return <div className="editor-pane">
    <div className="editor-header">
      <span className="truncate">{tab.path}</span>
      <div className="spacer"/>
      {previewKind && !fallbackModelPreview && <IconButton label={preview ? "返回源码" : PREVIEW_LABELS[previewKind]} shortcut="preview"
        disabled={!loaded} aria-pressed={preview} onClick={() => setPreview(v => !v)}>{preview ? <CodeXml/> : <Eye/>}</IconButton>}
      {!showingPreview && <>
        <IconButton label="添加评审意见" shortcut="review" disabled={!loaded} onClick={review}><MessageSquarePlus/></IconButton>
        <IconButton label="自动换行" shortcut="wrap" aria-pressed={wrap} onClick={toggleWrap}><WrapText/></IconButton>
      </>}
      <IconButton label="复制相对路径" onClick={() => copyText(tab.path)}><Copy/></IconButton>
      <IconButton label="重新加载文件" disabled={status.busy} onClick={refresh}><RefreshCw/></IconButton>
      {!fallbackModelPreview && <IconButton label="保存文件" shortcut="save" disabled={!dirty || status.busy} onClick={() => report(save())}><Save/></IconButton>}
    </div>
    {error && !fallbackModelPreview && <div className="empty-note">{error}</div>}
    {loaded && session.current && <ExternalFileChange status={status} session={session.current}
      text={useBuffers.getState().files[key]?.text ?? ""} reload={refresh}/>}
    {showingPreview && previewKind === "markdown" && <article tabIndex={0} className="markdown-preview message-body">
      <Reply content={docText} wt={wt} path={tab.path}/>
    </article>}
    {showingPreview && previewKind === "html" && <div className="media-file" data-full="true">
      <Suspense fallback={<EditorViewerFallback label="正在加载 HTML 沙箱预览…"/>}>
        <HtmlVisualViewer item={inlineHtmlMedia(docText, tab.path)} mode="modal"/>
      </Suspense>
    </div>}
    {showingPreview && previewKind === "svg" && <SvgEditorPreview svg={docText} name={tab.path}/>}
    {showingPreview && previewKind === "model3d" && modelPreviewItem && <div className="media-file" data-full="true">
      <Suspense fallback={<EditorViewerFallback label="正在初始化 3D 预览器…"/>}>
        <Model3DViewer key={modelPreviewItem.src + ":" + previewNonce} item={modelPreviewItem} mode="modal"/>
      </Suspense>
    </div>}
    <div ref={host} className="editor-content" hidden={showingPreview}/>
  </div>;
}
