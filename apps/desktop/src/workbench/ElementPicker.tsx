import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { Copy, MousePointer2, X } from "lucide-react";
import type { WebviewTag } from "electron";
import type { PreviewElement } from "../types/desktop";
import type { Tab } from "./tabs";
import { copyText, notice } from "./actions";
import { ChatTarget, appendContext } from "./ChatTarget";
import { IconButton } from "./ui";
import { useNoticeEditor } from "./notifications";

export function ElementPicker({ wtId, guest, close }: {
  wtId: string; guest: () => WebviewTag | undefined; close: () => void;
}) {
  const [hit, setHit] = useState<PreviewElement | null>();
  const [comment, setComment] = useState("");
  useNoticeEditor(comment ? "元素修改说明" : undefined, false, close);
  const cover = useRef<HTMLDivElement>(null);
  const request = useRef(0);
  const pending = useRef(false);
  const frame = useRef(0);
  const detail = hit?.detail;
  useLayoutEffect(() => {
    cover.current?.focus({ preventScroll: true });
    return () => { cancelAnimationFrame(frame.current); request.current++; };
  }, []);
  useEffect(() => {
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing || document.querySelector(".popup, dialog[open]")) return;
      e.preventDefault();
      e.stopPropagation();
      close();
    };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [close]);
  const pick = (e: MouseEvent, commit: boolean) => {
    if (detail || pending.current) return;
    pending.current = commit;
    const rect = cover.current!.getBoundingClientRect();
    const x = (e.clientX - rect.left) / rect.width;
    const y = (e.clientY - rect.top) / rect.height;
    const token = ++request.current;
    const read = async () => {
      try {
        const id = guest()?.getWebContentsId();
        if (!id) return;
        const next = await window.flowDesktop!.pickPreviewElement(id, x, y, commit);
        if (request.current === token) setHit(next);
      } catch {
        if (request.current === token && commit) notice("无法查看此元素，请重新选择。");
      } finally {
        if (commit) pending.current = false;
      }
    };
    cancelAnimationFrame(frame.current);
    if (commit) void read();
    else frame.current = requestAnimationFrame(() => void read());
  };
  const data = detail && hit ? [
    detail.origin + " · " + hit.size + " px", detail.selector, detail.html, detail.styles,
  ].join("\n\n") : "";
  const attach = (tab?: Tab) => {
    if (!detail || !hit) return;
    if (appendContext(wtId, {
      title: "页面元素", prompt: comment.trim(), attachments: [{ name: "页面元素 · " + hit.tag, text: data }],
    }, tab)) close();
  };
  return <div className="element-picker" tabIndex={-1} ref={cover}
    onMouseMove={e => pick(e, false)} onClick={e => pick(e, true)}
    onMouseLeave={() => { if (!detail && !pending.current) { request.current++; cancelAnimationFrame(frame.current); setHit(null); } }}>
    {hit && <div className="element-box" style={{
      left: hit.left * 100 + "%", top: hit.top * 100 + "%", width: hit.width * 100 + "%", height: hit.height * 100 + "%",
    }}>
      <span style={hit.top * (cover.current?.clientHeight ?? 0) < 26 ? { top: 0 } : { bottom: "100%" }}>{hit.tag} · {hit.size}</span>
    </div>}
    {!detail && <div className="picker-hint"><MousePointer2 size={13}/>点击元素查看样式，按 Esc 退出</div>}
    {detail && <aside className="element-card" onClick={e => e.stopPropagation()}>
      <header><strong>页面元素</strong><div className="spacer"/>
        <IconButton label="重新选择元素" onClick={() => { setHit(null); cover.current?.focus(); }}><MousePointer2/></IconButton>
        <IconButton label="关闭元素检查" onClick={close}><X/></IconButton>
      </header>
      <div className="element-info">
        <small>选择器</small><code>{detail.selector}</code>
        <small>HTML 片段</small><code>{detail.html}</code>
        <small>计算样式 · {hit.size} px</small><pre>{detail.styles}</pre>
      </div>
      <textarea rows={2} aria-label="元素修改说明" placeholder="想如何修改这个元素？" maxLength={4000}
        value={comment} onChange={e => setComment(e.target.value)}/>
      <footer>
        <button className="secondary" onClick={() => copyText(data)}><Copy size={12}/>复制</button>
        <div className="spacer"/>
        <ChatTarget wtId={wtId} choose={attach}/>
        <button className="primary" onClick={() => attach()}>带入新聊天</button>
      </footer>
    </aside>}
  </div>;
}
