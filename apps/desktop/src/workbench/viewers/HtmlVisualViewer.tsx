import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Check, Code2, Copy, Eye, Globe, LoaderCircle, Maximize2, RefreshCw } from "lucide-react";
import type { ColorScheme } from "../appearance";
import type { MediaItem } from "../media";
import { useColorScheme } from "../useAppearance";
import { buildSandboxedHtmlDoc, htmlVisualThemeVars } from "./htmlDoc";
import "./viewers.css";

export { buildSandboxedHtmlDoc };

export default function HtmlVisualViewer({ item, mode = "inline", onExpand }: {
  item: MediaItem;
  mode?: "inline" | "modal";
  onExpand?: () => void;
}) {
  const frameId = useId();
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const scheme = useColorScheme();
  const initialSchemeRef = useRef<ColorScheme>(scheme);
  const [view, setView] = useState<"preview" | "source">("preview");
  const [reloadNonce, setReloadNonce] = useState(0);
  const [html, setHtml] = useState<string | undefined>(item.inlineHtml);
  const [loading, setLoading] = useState(!item.inlineHtml);
  const [error, setError] = useState<string>();
  const [height, setHeight] = useState(340);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (item.inlineHtml !== undefined) {
      setHtml(item.inlineHtml);
      setLoading(false);
      setError(undefined);
      return;
    }
    let cancelled = false;
    const abort = new AbortController();
    setLoading(true);
    setError(undefined);

    fetch(item.src, { mode: "cors", signal: abort.signal })
      .then(async res => {
        if (!res.ok) throw new Error(`HTML 加载失败 (HTTP ${res.status})`);
        return res.text();
      })
      .then(text => {
        if (cancelled) return;
        setHtml(text);
        setLoading(false);
      })
      .catch(err => {
        if (cancelled || abort.signal.aborted) return;
        setLoading(false);
        setError(err instanceof Error ? err.message : "HTML 读取失败");
      });

    return () => {
      cancelled = true;
      abort.abort();
    };
  }, [item.inlineHtml, item.src, reloadNonce]);

  const srcDoc = useMemo(() => {
    if (html === undefined) return "";
    initialSchemeRef.current = scheme;
    return buildSandboxedHtmlDoc(html, initialSchemeRef.current, frameId);
  }, [html, frameId, reloadNonce]);

  // Push live theme updates into the sandboxed iframe without full reload.
  useEffect(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    win.postMessage({
      type: "flow-visual-theme",
      id: frameId,
      theme: scheme,
      vars: htmlVisualThemeVars(scheme),
    }, "*");
  }, [scheme, frameId]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow) return;
      const data = event.data as { type?: string; id?: string; height?: number } | null;
      if (data?.type === "flow-visual-resize" && data.id === frameId && typeof data.height === "number" && Number.isFinite(data.height)) {
        setHeight(Math.max(140, Math.min(1200, Math.ceil(data.height) + 4)));
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [frameId]);

  const handleCopy = async () => {
    if (!html) return;
    try {
      await navigator.clipboard.writeText(html);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch { /* ignore clipboard errors in restricted environments */ }
  };

  return (
    <div className="flow-viewer flow-html-visual" data-mode={mode}>
      <div className="flow-viewer-toolbar">
        <span className="flow-viewer-badge">HTML</span>
        <span className="flow-html-title truncate" title={item.workspacePath || item.name}>{item.name}</span>
        <span className="flow-viewer-spacer"/>
        <div className="flow-viewer-group" role="group" aria-label="视图切换">
          <button
            type="button"
            className="flow-viewer-btn"
            data-active={view === "preview"}
            onClick={() => setView("preview")}
          >
            <Eye size={13}/><span>预览</span>
          </button>
          <button
            type="button"
            className="flow-viewer-btn"
            data-active={view === "source"}
            onClick={() => setView("source")}
          >
            <Code2 size={13}/><span>源码</span>
          </button>
        </div>
        {view === "source" && html && (
          <button
            type="button"
            className="flow-viewer-btn"
            title="复制 HTML 源码"
            onClick={() => void handleCopy()}
          >
            {copied ? <Check size={13}/> : <Copy size={13}/>}
          </button>
        )}
        <button
          type="button"
          className="flow-viewer-btn"
          title="刷新预览"
          onClick={() => setReloadNonce(n => n + 1)}
        >
          <RefreshCw size={13}/>
        </button>
        {onExpand && (
          <button
            type="button"
            className="flow-viewer-btn"
            title="全屏查看"
            onClick={onExpand}
          >
            <Maximize2 size={13}/>
          </button>
        )}
      </div>

      <div className="flow-html-body">
        {loading ? (
          <div className="flow-viewer-status">
            <LoaderCircle size={18} className="animate-spin"/>
            <span>正在加载 HTML 预览…</span>
          </div>
        ) : error ? (
          <div className="flow-viewer-status is-error" role="alert">
            <Globe size={18}/>
            <span>{error}</span>
          </div>
        ) : view === "source" ? (
          <pre className="flow-html-source"><code>{html ?? ""}</code></pre>
        ) : (
          <iframe
            key={reloadNonce}
            ref={iframeRef}
            className="flow-html-iframe"
            title={item.name}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
            srcDoc={srcDoc}
            style={mode === "inline" ? { height } : undefined}
            onLoad={() => {
              iframeRef.current?.contentWindow?.postMessage({
                type: "flow-visual-theme",
                id: frameId,
                theme: scheme,
                vars: htmlVisualThemeVars(scheme),
              }, "*");
            }}
          />
        )}
      </div>
    </div>
  );
}
