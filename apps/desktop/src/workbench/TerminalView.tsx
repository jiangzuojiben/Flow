import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { ArrowDown, ArrowUp, Columns2, History, Maximize2, Minimize2, Minus, PanelTop, RefreshCw, Search, SquareTerminal, X } from "lucide-react";
import { sendWsFrame, subscribePtyStream, useFlowStore } from "../store/useFlowStore";
import { closeTab, desk, dockFloating, fail, flow, notice, openFile, overlayOpen, report, show, split, toggleFloating } from "./actions";
import { openPreview } from "./BrowserTab";
import { matchShortcut } from "./keybindings";
import { inputMethodActive } from "./inputMethod";
import { shortcutBlocked } from "./shortcuts";
import { registerTerminalLinks } from "./terminalLinkProvider";
import { SurfaceSwitch } from "./SurfaceSwitch";
import { observeTerminalInput, replayTerminalHistory } from "./terminalHistory";
import { useBuffers, useDesk } from "./desk";
import { fontStack } from "./appearance";
import { terminalThemes } from "./terminalThemes";
import { useColorScheme } from "./useAppearance";
import { IconButton, ResizeHandle } from "./ui";
import { TerminalQuickCommands } from "./TerminalQuickCommands";

export function TerminalView({ id, sessionId, focused, floating }: {
  id?: string; sessionId?: string; focused: boolean; floating?: boolean;
}) {
  const host = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<(() => void) | null>(null);
  const search = useRef<SearchAddon | null>(null);
  const [find, setFind] = useState(false);
  const [attached, setAttached] = useState<string>();
  const [value, setValue] = useState("");
  const connected = useFlowStore(s => s.connected);
  const switching = useFlowStore(s => s.switchingSurface);
  const record = useFlowStore(s => s.snapshot.terminals.find(t => t.id === id));
  const root = useFlowStore(s => s.snapshot.worktrees.find(w => w.id === record?.worktreeId)?.path);
  const session = useFlowStore(s => s.snapshot.agentSessions.find(a => a.id === sessionId));
  const retained = useBuffers(s => !!sessionId && !!s.prompts[sessionId]);
  const fontSize = useDesk(s => s.prefs.terminalFont);
  const fontFamily = fontStack(useDesk(s => s.prefs.terminalFontFamily), true);
  const scheme = useColorScheme();
  const running = record?.status === "running";
  useEffect(() => {
    if (!id || !host.current || !connected || !record || !root) return;
    const terminal = new Terminal({
      fontFamily, fontSize, lineHeight: 1.25, minimumContrastRatio: 4.5,
      cursorBlink: true, scrollback: 10_000, theme: terminalThemes[scheme],
    });
    const fit = new FitAddon();
    const addon = new SearchAddon();
    terminal.loadAddon(fit);
    terminal.loadAddon(addon);
    termRef.current = terminal;
    search.current = addon;
    terminal.open(host.current);
    const { worktreeId, cwd } = record;
    let request = 0;
    const unregisterLinks = registerTerminalLinks(terminal, root, cwd, target => {
      const turn = ++request;
      const current = () => turn === request && flow().selectedWorktreeId === worktreeId &&
        document.activeElement === terminal.textarea;
      if (!current()) return;
      if (target.kind === "preview") {
        try { openPreview(worktreeId, target.url); } catch (error) { fail(error); }
        return;
      }
      // Check real paths and symlinks through the file service before creating
      // a tab. A slow read must not take focus back after a later click or unmount.
      void flow().dispatchCommand({ type: "files.read", worktreeId, path: target.path }).then(() => {
        if (current()) openFile(worktreeId, target.path, target.line,
          target.column === undefined ? undefined : { column: target.column, length: 0 });
      }, () => {
        if (current()) notice("无法打开文件，请确认它是当前工作区内可读取的文本文件。");
      });
    });
    terminal.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown") return true;
      const action = matchShortcut(event, "terminal", desk().prefs.shortcuts);
      if (!action || shortcutBlocked(event)) return true;
      if (action === "selectAll") {
        event.preventDefault();
        if (!event.repeat) terminal.selectAll();
        return false;
      }
      if (action === "copy" && terminal.hasSelection()) {
        event.preventDefault();
        if (!event.repeat) report(navigator.clipboard.writeText(terminal.getSelection()));
        return false;
      }
      if (action === "paste") {
        event.preventDefault();
        if (!event.repeat) navigator.clipboard.readText().then(text => terminal.paste(text)).catch(fail);
        return false;
      }
      return true;
    });
    const onData = observeTerminalInput(terminal,
      data => sendWsFrame({ kind: "pty.input", terminalId: id, data }),
      focused => sendWsFrame({ kind: "pty.focus", terminalId: id, focused }));
    let ready = false;
    const unsubscribe = subscribePtyStream(id, event => {
      if (event.type === "scrollback") {
        ready = true;
        setAttached(id);
        terminal.reset();
        replayTerminalHistory(terminal, event.data);
      } else if (event.type === "output" && ready) terminal.write(event.data);
      else if (event.type === "exit") setAttached(undefined);
    });
    const resize = () => {
      if (!host.current?.clientWidth) return;
      const { cols, rows } = terminal;
      fit.fit();
      if (ready && (cols !== terminal.cols || rows !== terminal.rows)) {
        sendWsFrame({ kind: "pty.resize", terminalId: id, cols: terminal.cols, rows: terminal.rows });
      }
    };
    fitRef.current = resize;
    const observer = new ResizeObserver(resize);
    observer.observe(host.current);
    const firstFrame = requestAnimationFrame(() => {
      resize();
      sendWsFrame({ kind: "pty.attach", terminalId: id, cols: terminal.cols, rows: terminal.rows });
      if (host.current?.closest(".focused") && !overlayOpen()) terminal.focus();
    });
    return () => {
      cancelAnimationFrame(firstFrame);
      observer.disconnect();
      unsubscribe();
      onData.dispose();
      setAttached(undefined);
      request++;
      unregisterLinks();
      search.current = null;
      fitRef.current = null;
      termRef.current = null;
      terminal.dispose();
    };
  }, [id, connected, record?.worktreeId, record?.cwd, root]);
  // Appearance changes must not reattach the PTY or reset the scrollback.
  useEffect(() => {
    if (termRef.current) termRef.current.options.theme = terminalThemes[scheme];
  }, [scheme]);
  useEffect(() => {
    const term = termRef.current;
    if (!term || (term.options.fontFamily === fontFamily && term.options.fontSize === fontSize)) return;
    // A resize normally keeps the bottom row fixed. Anchor the first visible
    // line through reflow only when the user is reading older output.
    const { viewportY, baseY, cursorY } = term.buffer.active;
    const first = viewportY < baseY ? term.registerMarker(viewportY - baseY - cursorY) : undefined;
    term.options.fontFamily = fontFamily;
    term.options.fontSize = fontSize;
    fitRef.current?.();
    if (first && !first.isDisposed) {
      term.scrollToLine(first.line);
      first.dispose();
    }
  }, [fontFamily, fontSize]);
  useEffect(() => {
    if (!focused) return;
    if (!overlayOpen()) termRef.current?.focus();
    const listener = () => setFind(true);
    const event = floating ? "flow:find-floating" : "flow:find";
    window.addEventListener(event, listener);
    return () => window.removeEventListener(event, listener);
  }, [focused, floating]);
  const closeFind = () => { setFind(false); termRef.current?.clearSelection(); termRef.current?.focus(); };
  return <div className="terminal-pane">
    <div className="pane-actions">
      {record?.launchWarning && <span className="terminal-launch-warning" role="status"
        title={record.launchWarning} aria-label={record.launchWarning}>未确认隔离</span>}
      {session && <>
        <button type="button" className="back-chat cli-history" aria-label="查看聊天记录"
          title="查看或同步本地聊天记录，保持当前终端运行"
          onClick={() => show({ type: "history", id: session.id, title: session.title })}>
          <History size={13}/><span>聊天记录</span>
          {retained && <small>有草稿</small>}
          {!!session.queue?.items.length && <small>{session.queue.items.length} 条待发</small>}
        </button>
        <SurfaceSwitch chat={session} wtId={session.worktreeId}/>
      </>}
      {id && !sessionId && !record?.linkedAgentSessionId && connected && running && attached === id &&
        <TerminalQuickCommands key={id} id={id} floating={!!floating} focus={() => termRef.current?.focus()}/>}
      <IconButton label="查找" shortcut="find" onClick={() => setFind(true)}><Search/></IconButton>
      {!floating && <IconButton label="向右拆分" onClick={() => split("right")}><Columns2/></IconButton>}
    </div>
    {find && <div className="inline-find">
      <input placeholder="查找终端输出" autoFocus value={value} onChange={e => {
        setValue(e.target.value); search.current?.findNext(e.target.value, { incremental: true });
      }} onKeyDown={e => {
        if (inputMethodActive(e.nativeEvent)) return;
        if (e.key === "Escape") closeFind();
        if (e.key === "Enter") e.shiftKey ? search.current?.findPrevious(value) : search.current?.findNext(value);
      }}/>
      <IconButton label="上一个" onClick={() => search.current?.findPrevious(value)}><ArrowUp/></IconButton>
      <IconButton label="下一个" onClick={() => search.current?.findNext(value)}><ArrowDown/></IconButton>
      <IconButton label="关闭查找" onClick={closeFind}><X/></IconButton>
    </div>}
    <div ref={host} className="terminal-body"/>
    {!connected || !running ? <div className="terminal-ended">
      {!connected ? "正在重新连接…" : "终端已退出" + (record?.exitCode !== undefined ? " · " + record.exitCode : "")}
      {sessionId && connected && <button className="secondary" disabled={switching} onClick={() => report(flow().switchSessionSurface(sessionId, "cli"))}>
        <RefreshCw size={14}/>重新连接 CLI
      </button>}
    </div> : null}
  </div>;
}

export function FloatingTerminal({ wtId, id, name }: { wtId: string; id: string; name: string }) {
  const height = useDesk(s => s.prefs.floatingHeight);
  const [large, setLarge] = useState(false);
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    const outside = (event: PointerEvent) => {
      const target = event.target as Element;
      if (target.closest(".floating-terminal, .floating-toggle, .popup, dialog, .settings-window, [data-open-settings]")) return;
      if (desk().layouts[wtId]?.floating?.visible) report(toggleFloating());
    };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [wtId]);
  return <aside ref={panel} className={"floating-terminal focused" + (large ? " maximized" : "")}
    aria-label="浮动终端" style={{ height: large ? undefined : height }}>
    {!large && <ResizeHandle axis="y" label="调整浮动终端高度" className="top-seam" reverse
      size={() => panel.current?.offsetHeight || height}
      onSize={size => desk().configure({ floatingHeight: Math.max(180, Math.min(innerHeight - 100, size)) })}
      reset={() => desk().configure({ floatingHeight: 350 })}/>}
    <header className="editor-header">
      <SquareTerminal size={14}/><strong>浮动终端</strong><span className="truncate">{name}</span><span className="spacer"/>
      <IconButton label="移入工作区标签" onClick={dockFloating}><PanelTop/></IconButton>
      <IconButton label={large ? "还原浮动终端" : "最大化浮动终端"} onClick={() => setLarge(v => !v)}>
        {large ? <Minimize2/> : <Maximize2/>}
      </IconButton>
      <IconButton label="隐藏浮动终端" onClick={() => report(toggleFloating())}><Minus/></IconButton>
      <IconButton label="关闭浮动终端" onClick={() => closeTab(wtId, { kind: "terminal", id })}><X/></IconButton>
    </header>
    <TerminalView id={id} focused floating/>
  </aside>;
}
