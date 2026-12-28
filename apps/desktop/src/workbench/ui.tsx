import {
  useEffect, useLayoutEffect, useRef, useState,
  type ButtonHTMLAttributes, type ReactNode, type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";
import { Bot, Check, X } from "lucide-react";
import type { AgentProviderId, RoleBotRecord } from "@flow/shared";
import { OpenAIIcon, ClaudeIcon } from "../assets/providerIcons";
import { PiIcon, OmpIcon, GrokIcon, OpenCodeIcon, AiderIcon, KiloIcon, CopilotIcon, DroidIcon } from "../assets/agentGlyphs";
import gemini from "../assets/gemini.png";
import { useDesk } from "./desk";
import { shortcutLabel, shortcutTitle, type ShortcutId } from "./keybindings";
import { inputMethodActive } from "./inputMethod";

const agentImages = import.meta.glob<string>("../assets/agents/*.png", {
  eager: true, import: "default", query: "?url&no-inline",
});

const glyphs: Partial<Record<AgentProviderId, React.ComponentType<{ size: number }>>> = {
  codex: OpenAIIcon, claude: ClaudeIcon, pi: PiIcon, omp: OmpIcon, grok: GrokIcon, aider: AiderIcon,
  opencode: OpenCodeIcon, opencode2: OpenCodeIcon, kilo: KiloIcon, copilot: CopilotIcon, droid: DroidIcon,
};

export function AgentIcon({ id, size = 14 }: { id: AgentProviderId; size?: number }) {
  const Glyph = glyphs[id];
  if (Glyph) return <Glyph size={size}/>;
  if (id === "gemini") return <img width={size} height={size} alt="" src={gemini}/>;
  const logo = agentImages[`../assets/agents/${id}.png`];
  if (logo) return <img style={{ flex: "none", objectFit: "contain", height: size }} width={size} alt="" src={logo}/>;
  return <Bot size={size}/>;
}

const mascots = Object.values(import.meta.glob<string>("../assets/bots/*.webp", {
  eager: true, import: "default", query: "?url",
}));
export const mascotCount = mascots.length;
const colors = ["#acdbf4", "#b1def4", "#a8d8f3", "#efbdca", "#c1e1c4", "#ecd2ad", "#d5c6ee"];
const roles = { coordinator: 2, architect: 16, implementer: 9, reviewer: 7, qa: 11, custom: 5 };

export function Avatar({ bot, index, size = 32 }: { bot?: RoleBotRecord; index?: number; size?: number }) {
  const pref = useDesk(s => bot ? s.prefs.avatars[bot.id] : undefined);
  const n = index ?? pref ?? (bot && bot.isBuiltin ? roles[bot.role] :
    [...(bot?.id ?? "")].reduce((sum, char) => sum + char.charCodeAt(0), 0) % mascots.length);
  return <span className="avatar" style={{ width: size, height: size, background: n === 7 ? colors[3] : colors[n % colors.length] }}>
    <img src={mascots[n % mascots.length]} alt="" draggable={false}/>
  </span>;
}

export function relativeTime(iso?: string) {
  if (!iso) return "";
  const minutes = Math.floor((Date.now() - Date.parse(iso)) / 60_000);
  if (minutes < 1) return "现在";
  if (minutes < 60) return minutes + "分钟";
  if (minutes < 1440) return Math.floor(minutes / 60) + "小时";
  if (minutes < 1440 * 30) return Math.floor(minutes / 1440) + "天";
  return new Date(iso).toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
}

type IconProps = ButtonHTMLAttributes<HTMLButtonElement> & { label: string; shortcut?: ShortcutId };
export function IconButton({ label, shortcut, className = "", ...props }: IconProps) {
  const title = useDesk(s => shortcut ? shortcutTitle(label, shortcut, s.prefs.shortcuts) : label);
  return <button type="button" className={"icon-btn " + className} title={title} aria-label={title} {...props}/>;
}

type PopupProps = {
  label: string;
  trigger: ReactNode;
  context?: { x: number; y: number; target: HTMLElement; close: () => void };
  className?: string;
  align?: "start" | "end";
  above?: boolean;
  width?: number;
  disabled?: boolean;
  restoreFocus?: boolean;
  children: ReactNode | ((close: () => void) => ReactNode);
};

export function Popup({ label, trigger, context, className = "icon-btn", align = "start", above, width = 220, disabled, restoreFocus, children }: PopupProps) {
  const [expanded, setOpen] = useState(false);
  const open = !!context || expanded;
  const anchor = useRef<HTMLButtonElement>(null);
  const box = useRef<HTMLDivElement>(null);
  // Remember the original control during capture, before activating a different pane can move focus.
  const previous = useRef<(() => void) | null>(null);
  const rememberFocus = () => {
    if (!restoreFocus) return;
    const target = document.activeElement;
    previous.current = null;
    if (!(target instanceof HTMLElement) || target === document.body) return;
    const field = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement ? target : null;
    const start = field?.selectionStart, end = field?.selectionEnd, direction = field?.selectionDirection;
    previous.current = () => {
      target.focus({ preventScroll: true });
      if (field && start != null && end != null) field.setSelectionRange(start, end, direction ?? undefined);
    };
  };
  const close = context?.close ?? (() => setOpen(false));
  useLayoutEffect(() => {
    const panel = box.current;
    const button = context?.target ?? anchor.current;
    if (!open || !panel || !button) return;
    const position = () => {
      const b = context ? new DOMRect(context.x, context.y) : button.getBoundingClientRect();
      const left = align === "start" ? b.left : b.right - panel.offsetWidth;
      const top = above || (b.bottom + panel.offsetHeight + 6 > innerHeight && b.top > innerHeight / 2)
        ? b.top - panel.offsetHeight - 5 : b.bottom + 5;
      panel.style.left = Math.max(6, Math.min(innerWidth - panel.offsetWidth - 6, left)) + "px";
      panel.style.top = Math.max(6, Math.min(innerHeight - panel.offsetHeight - 6, top)) + "px";
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(panel);
    // A modal above the popup owns its focus and Escape. Leave any editor
    // in this popup mounted while the user decides whether to navigate.
    const inOtherDialog = (e: Event) => e.target instanceof Element &&
      e.target.closest("dialog[open]")?.contains(panel) === false;
    const trigger = button.matches("[aria-haspopup=menu]") ? button : null;
    const outside = (e: Event) => {
      if (inOtherDialog(e)) return;
      if (!panel.contains(e.target as Node) && !trigger?.contains(e.target as Node)) close();
    };
    const keys = (e: KeyboardEvent) => {
      if (inOtherDialog(e) || inputMethodActive(e) || e.target instanceof HTMLInputElement && e.target.dataset.composing) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        const restore = previous.current;
        close();
        restore?.();
        if (!restore || panel.contains(document.activeElement) || document.activeElement === document.body) button.focus();
      }
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key) || e.target instanceof HTMLInputElement) return;
      const nodes = [...panel.querySelectorAll<HTMLElement>("[data-menu-input], button:not(:disabled)")];
      if (!nodes.length) return;
      e.preventDefault();
      e.stopPropagation();
      const active = nodes.indexOf(document.activeElement as HTMLElement);
      const next = e.key === "Home" ? 0 : e.key === "End" ? nodes.length - 1 :
        (active + nodes.length + (e.key === "ArrowDown" ? 1 : -1)) % nodes.length;
      nodes[next].focus();
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    document.addEventListener("keydown", keys, true);
    window.addEventListener("resize", position);
    (panel.querySelector<HTMLElement>("[data-focus]") ?? panel).focus({ preventScroll: true });
    return () => {
      previous.current = null;
      observer.disconnect();
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
      document.removeEventListener("keydown", keys, true);
      window.removeEventListener("resize", position);
    };
  }, [open, align, above, context]);
  return <>
    {!context && <button type="button" ref={anchor} title={label} aria-label={label} className={className}
      aria-haspopup="menu" aria-expanded={open} disabled={disabled}
      onPointerDownCapture={e => { if (!open && e.button === 0) rememberFocus(); }}
      onClick={e => { if (!open && !e.detail) rememberFocus(); setOpen(v => !v); }}>{trigger}</button>}
    {open && createPortal(
      <div className="popup" role="menu" tabIndex={-1} aria-label={label} ref={box}
        style={{ width }} onClick={e => {
          e.stopPropagation();
          if ((e.target as Element).closest("[data-close]")) close();
        }}>
        {typeof children === "function" ? children(close) : children}
      </div>, anchor.current?.closest("dialog") ?? document.body)}
  </>;
}

export function Action({ icon, children, hint, shortcut, checked, danger, disabled, keepOpen, onClick, title }: {
  icon?: ReactNode; children: ReactNode; hint?: string; shortcut?: ShortcutId; checked?: boolean;
  danger?: boolean; disabled?: boolean; keepOpen?: boolean; onClick: () => unknown; title?: string;
}) {
  const keys = useDesk(s => shortcut ? shortcutLabel(shortcut, s.prefs.shortcuts, true) : hint);
  return <button type="button" role="menuitem" data-close={keepOpen ? undefined : true} className={"menu-row" + (danger ? " danger" : "")}
    disabled={disabled} title={title} onClick={() => void onClick()}>
    {icon}<span className="truncate">{children}</span>
    {keys && <kbd>{keys}</kbd>}{checked && <Check size={14}/>}
  </button>;
}

function isBackdrop(e: React.MouseEvent<HTMLDialogElement>) {
  if (e.target !== e.currentTarget) return false;
  const b = e.currentTarget.getBoundingClientRect();
  return e.clientX < b.left || e.clientX > b.right || e.clientY < b.top || e.clientY > b.bottom;
}

export function Modal({ title, children, close, width = 440, search = false, backdropClose = "pointerdown" }: {
  title: string; children: ReactNode; close: () => void; width?: number; search?: boolean;
  backdropClose?: "pointerdown" | "click";
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const pressedOutside = useRef(false);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    dialog.querySelector<HTMLElement>("[data-autofocus]")?.focus();
    return () => dialog.close();
  }, []);
  return createPortal(<dialog ref={ref} aria-label={title}
    className={"modal" + (search ? " palette" : "")} style={{ width }}
    onCancel={e => { e.preventDefault(); close(); }}
    onPointerDown={e => {
      pressedOutside.current = isBackdrop(e);
      if (backdropClose === "pointerdown" && pressedOutside.current) close();
    }}
    onMouseDown={e => {
      // Keep the overlay above the editor through mouseup. Otherwise the
      // mouse press blurs the field that dialog.close() just restored.
      if (backdropClose === "click" && pressedOutside.current) e.preventDefault();
    }}
    onClick={e => {
      if (backdropClose === "click" && pressedOutside.current && isBackdrop(e)) {
        e.stopPropagation();
        close();
      }
    }}>
    {!search && <div className="modal-title"><h2>{title}</h2><IconButton label="关闭" onClick={close}><X/></IconButton></div>}
    {children}
  </dialog>, document.body);
}

export function ResizeHandle({ label, axis = "x", size, onSize, reset, reverse = false, className = "" }: {
  label: string; axis?: "x" | "y"; size: number | (() => number); onSize: (size: number) => void;
  reset: () => void; reverse?: boolean; className?: string;
}) {
  const start = useRef<{ pos: number; size: number } | null>(null);
  const point = (e: ReactPointerEvent) => axis === "x" ? e.clientX : e.clientY;
  const current = () => typeof size === "function" ? size() : size;
  const change = (delta: number) => delta * (reverse ? -1 : 1);
  useEffect(() => () => { if (start.current) delete document.body.dataset.resizing; }, []);
  return <div role="separator" tabIndex={0} aria-label={label} title={label + " · 双击重置"}
    aria-orientation={axis === "x" ? "vertical" : "horizontal"}
    className={`resize resize-${axis} ${className}`} onDoubleClick={reset}
    onPointerDown={e => {
      if (e.button !== 0) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      start.current = { pos: point(e), size: current() };
      document.body.dataset.resizing = axis;
    }} onLostPointerCapture={() => { start.current = null; delete document.body.dataset.resizing; }}
    onPointerMove={e => { if (start.current) onSize(start.current.size + change(point(e) - start.current.pos)); }}
    onKeyDown={e => {
      if (e.key === "Home" || e.key === "Enter") reset();
      const keys = axis === "x" ? ["ArrowLeft", "ArrowRight"] : ["ArrowUp", "ArrowDown"];
      if (keys.includes(e.key)) {
        e.preventDefault();
        onSize(current() + change(e.key === keys[0] ? -12 : 12));
      }
    }}/>;
}
