import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, ArrowUp, ArrowDown, ExternalLink, Globe, RotateCw, Scan, Search, SquareDashedMousePointer, X } from "lucide-react";
import type { WebviewTag } from "electron";
import type { LocalService } from "@flow/shared";
import { IconButton } from "./ui";
import { desk, flow, overlayOpen } from "./actions";
import { shortcutTitle, type ShortcutId } from "./keybindings";
import { inputMethodActive } from "./inputMethod";
import { useDesk } from "./desk";
import { ElementPicker } from "./ElementPicker";
import { localRuntime, webPort } from "../previewAddress";
import { usePreviews, verifiedAddress, type Preview } from "./previews";
import { LocalServices } from "./LocalServices";
import { ScreenshotPicker } from "./ScreenshotPicker";
import { useNoticeEditor } from "./notifications";

export { usePreviews } from "./previews";
function remember(id: string, partial: Preview) {
  usePreviews.setState(current => ({ [id]: { ...current[id], ...partial } }));
}

function address(value: string) {
  const typed = value.trim();
  const local = /^(localhost|127(?:\.\d+){3}|\[::1\]|0\.0\.0\.0)(?=[:/]|$)/i.test(typed);
  const prefixed = /^https?:\/\//i.test(typed);
  if (!prefixed && /^[a-z][\w+.-]*:(?!\d)/i.test(typed)) throw new Error("请输入 HTTP 或 HTTPS 地址");
  const url = new URL(prefixed ? typed : (local ? "http://" : "https://") + typed);
  if (url.username || url.password || !/^https?:$/.test(url.protocol)) throw new Error("不支持此地址");
  if (webPort(url) === webPort(new URL(flow().serverUrl)) || webPort(url) === webPort(new URL(location.href))) {
    throw new Error("不能在预览标签中打开 Flow 自身的服务。");
  }
  return url.href;
}

export function openPreview(wtId: string, value: string) {
  const url = address(value);
  const id = "browser:" + crypto.randomUUID();
  remember(id, { url });
  flow().setActiveNav("workspace");
  desk().open(wtId, { kind: "browser", id });
}

export function BrowserTab({ wtId, id, active, focused }: {
  wtId: string; id: string; active: boolean; focused: boolean;
}) {
  const current = usePreviews(s => s[id]);
  const overrides = useDesk(s => s.prefs.shortcuts);
  const [restoring, setRestoring] = useState(() => current?.service);
  const [initial, setInitial] = useState(() => restoring ? "" : current?.url ?? "");
  const [committed, setCommitted] = useState(initial);
  // Keep unsubmitted input local, even if the page updates its title or URL
  // while a notification confirmation has focus.
  const [draft, setDraft] = useState<string>();
  const value = draft ?? committed;
  useNoticeEditor(draft !== undefined ? "浏览器地址" : undefined, false, () => setDraft(undefined), wtId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [canBack, setBack] = useState(false);
  const [canForward, setForward] = useState(false);
  const [find, setFind] = useState(false);
  const [picking, setPicking] = useState<"element" | "screenshot" | false>(false);
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState("");
  const element = useRef<HTMLWebViewElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const findField = useRef<HTMLInputElement>(null);
  const ready = useRef(false);
  const supported = Boolean(window.flowDesktop?.onPreviewShortcut);
  const guest = () => ready.current ? element.current as unknown as WebviewTag : undefined;
  const go = (target = value, service?: LocalService) => {
    try {
      const url = address(target);
      if (service || current?.service) remember(id, { url, service });
      setCommitted(url);
      setDraft(undefined);
      setError("");
      if (!initial) setInitial(url);
      else if (guest()) {
        void guest()!.loadURL(url).catch(e => {
          if (!String(e).includes("ERR_ABORTED")) setError("无法加载网页，请检查网址或本地服务。");
        });
      } else setInitial(url);
    } catch (e) { setError(e instanceof TypeError ? "请输入正确的网址" : String((e as Error).message)); }
  };
  const reload = () => {
    setPicking(false);
    setError("");
    if (!guest()) { go(); return; }
    guest()?.reload();
  };
  const stopFind = () => {
    setFind(false);
    setMatches("");
    guest()?.stopFindInPage("clearSelection");
    guest()?.focus();
  };
  const togglePicker = (mode: "element" | "screenshot") => {
    if (find) stopFind();
    setPicking(picking === mode ? false : mode);
  };
  const search = (text: string, next = false, forward = true) => {
    if (!text) {
      setMatches("");
      guest()?.stopFindInPage("clearSelection");
    } else guest()?.findInPage(text, { forward, findNext: !next });
  };

  // Switching workspaces remounts all their browser tabs, including hidden
  // ones. Only restore a service page when selected and still owned.
  useEffect(() => {
    if (!restoring || !active || !supported) return;
    let stale = false;
    const resume = async () => {
      if (restoring.worktreeId !== wtId || !localRuntime(flow().serverUrl)) return;
      const scan = await flow().dispatchCommand({ type: "services.list", fresh: true });
      return verifiedAddress(restoring, scan, flow(), location.href, current?.url);
    };
    void resume().catch(() => undefined).then(url => {
      if (stale) return;
      if (url) {
        setInitial(url);
        setCommitted(url);
      } else {
        usePreviews.setState({ [id]: {} });
        setError("无法确认原服务仍属于此工作区，请重新选择本地服务。");
      }
      setRestoring(undefined);
    });
    return () => { stale = true; };
  }, [restoring, active, supported, wtId, id]);

  useEffect(() => { if (!active || !focused) setPicking(false); }, [active, focused]);
  useEffect(() => {
    // A guest can send its first key before the split pane's focus update renders.
    // Listen in each visible pane and route only to the tab named by the dispatcher.
    if (!active) return;
    if (focused && !initial && !overlayOpen()) field.current?.focus();
    const onShortcut = (event: Event) => {
      const { id: target, action } = (event as CustomEvent<{ id: string; action: ShortcutId }>).detail;
      if (id !== target) return;
      setPicking(false);
      if (action === "address") { field.current?.focus(); field.current?.select(); }
      if (action === "find") { setFind(true); findField.current?.select(); }
      if (action === "reload") reload();
      if (action === "browserBack" && guest()?.canGoBack()) guest()?.goBack();
      if (action === "browserForward" && guest()?.canGoForward()) guest()?.goForward();
    };
    window.addEventListener("flow:browser", onShortcut);
    return () => window.removeEventListener("flow:browser", onShortcut);
  }, [active, focused, id, initial, value]);

  useEffect(() => {
    if (!initial || !supported || !element.current) return;
    const view = element.current as unknown as WebviewTag;
    const sync = () => {
      if (!ready.current) return;
      const url = view.getURL();
      if (!/^https?:\/\//i.test(url)) return;
      if (document.activeElement !== field.current) setCommitted(url);
      setBack(view.canGoBack());
      setForward(view.canGoForward());
      remember(id, { url, title: view.getTitle() || new URL(url).host });
    };
    const cleanups: (() => void)[] = [];
    const on = (type: string, listener: EventListener) => {
      element.current!.addEventListener(type, listener);
      cleanups.push(() => view.removeEventListener(type, listener));
    };
    on("dom-ready", () => { ready.current = true; sync(); });
    on("did-start-navigation", e => { if ((e as unknown as Electron.DidStartNavigationEvent).isMainFrame) setPicking(false); });
    on("render-process-gone", () => { setPicking(false); setBusy(false); setError("网页进程已退出，请重新加载网页。"); });
    on("did-start-loading", () => { setBusy(true); setError(""); setPicking(false); });
    on("did-stop-loading", () => { setBusy(false); sync(); });
    on("did-navigate-in-page", () => { setPicking(false); sync(); });
    on("page-title-updated", sync);
    on("did-fail-load", event => {
      const e = event as unknown as Electron.DidFailLoadEvent;
      if (e.isMainFrame && e.errorCode !== -3) {
        setBusy(false);
        setError("无法加载网页 · " + e.errorDescription);
      }
    });
    on("found-in-page", event => {
      const { result } = event as unknown as Electron.FoundInPageEvent;
      setMatches(`${Math.max(0, result.activeMatchOrdinal)}/${Math.max(0, result.matches)}`);
    });
    const unsubscribe = window.flowDesktop!.onPreviewShortcut(key => {
      if (!ready.current || view.getWebContentsId() !== key.id || !view.closest(".browser-pane:not([hidden])")) return;
      if (key.type !== "keyup" && overlayOpen()) return;
      if (key.type !== "keyup" && key.code !== "Escape" && !view.closest(".pane.focused")) {
        desk().open(wtId, { kind: "browser", id });
      }
      window.dispatchEvent(new KeyboardEvent(key.type ?? "keydown", { ...key, cancelable: true }));
    });
    return () => {
      ready.current = false;
      cleanups.forEach(dispose => dispose());
      unsubscribe();
    };
  }, [initial, id, wtId, supported]);

  return <div className="browser-pane" hidden={!active}>
    <form className="browser-toolbar" onSubmit={e => { e.preventDefault(); setPicking(false); go(); field.current?.blur(); }}>
      <IconButton label="网页后退" title={shortcutTitle("网页后退", "browserBack", overrides)} disabled={!canBack} onClick={() => guest()?.goBack()}><ArrowLeft/></IconButton>
      <IconButton label="网页前进" title={shortcutTitle("网页前进", "browserForward", overrides)} disabled={!canForward} onClick={() => guest()?.goForward()}><ArrowRight/></IconButton>
      <IconButton label={busy ? "停止加载" : "重新加载网页"} title={busy ? "停止加载" : shortcutTitle("重新加载网页", "reload", overrides)}
        disabled={!initial} onClick={() => busy ? guest()?.stop() : reload()}>
        {busy ? <X/> : <RotateCw/>}
      </IconButton>
      <input ref={field} placeholder="输入网址或 localhost 地址" aria-label="网址" title={shortcutTitle("网址", "address", overrides)} value={value} spellCheck={false}
        disabled={!supported || !!restoring} onFocus={e => e.currentTarget.select()}
        onChange={e => setDraft(e.target.value === committed ? undefined : e.target.value)}
        onKeyDown={e => {
          if (e.key === "Escape" && !inputMethodActive(e.nativeEvent)) {
            setDraft(undefined);
            setCommitted(current?.url || "");
            e.currentTarget.blur();
          }
        }}/>
      {window.flowDesktop?.pickPreviewElement && <IconButton label="选择页面元素" disabled={busy || !!error || !!restoring || !current?.url}
        aria-pressed={picking === "element"} onClick={() => togglePicker("element")}>
        <SquareDashedMousePointer/>
      </IconButton>}
      {window.flowDesktop?.getWindowZoom && <IconButton label="网页截图标注" disabled={busy || !!error || !!restoring || !initial || !current?.url}
        aria-pressed={picking === "screenshot"} onClick={() => togglePicker("screenshot")}><Scan/></IconButton>}
      <IconButton label="查找网页内容" title={shortcutTitle("查找网页内容", "find", overrides)} disabled={!initial} onClick={() => {
        setPicking(false);
        if (find) stopFind(); else setFind(true);
      }}><Search/></IconButton>
      {!restoring && current?.url && <a className="icon-btn" title="在默认浏览器中打开" href={current.url} rel="noreferrer" target="_blank"><ExternalLink/></a>}
    </form>
    {find && <div className="inline-find browser-find">
      <input ref={findField} autoFocus aria-label="网页内查找" placeholder="查找" value={query}
        onChange={e => { setQuery(e.target.value); search(e.target.value); }}
        onKeyDown={e => {
          if (inputMethodActive(e.nativeEvent)) return;
          if (e.key === "Enter") search(query, true, !e.shiftKey);
          if (e.key === "Escape") stopFind();
        }}/>
      <small>{matches}</small>
      <IconButton label="上一个" onClick={() => search(query, true, false)}><ArrowUp/></IconButton>
      <IconButton label="下一个" onClick={() => search(query, true)}><ArrowDown/></IconButton>
      <IconButton label="关闭查找" onClick={stopFind}><X/></IconButton>
    </div>}
    {error && <div className="page-error" role="alert">{error}</div>}
    {restoring && supported ? <div className="chat-empty"><p>正在核对服务归属…</p></div> :
      initial && supported ? <div className="browser-frame">
      <webview ref={element} src={initial} partition={"flow-preview-" + wtId}/>
      {picking === "element" && <ElementPicker wtId={wtId} guest={guest} close={() => setPicking(false)}/>}
      {picking === "screenshot" && active && focused && !busy && !error && current?.url &&
        <ScreenshotPicker wtId={wtId} id={id} url={current.url} guest={guest} close={() => setPicking(false)}/>}
    </div> :
      <div className="chat-empty">
        <div className="empty-icon"><Globe/></div>
        <h2>浏览器</h2>
        <p>{supported ? "在地址栏输入网址，预览项目或查看文档" : "请使用新版 Flow 桌面窗口打开浏览器"}</p>
        {supported && active && focused && <LocalServices wtId={wtId} openHere={go}/>}
      </div>}
  </div>;
}
