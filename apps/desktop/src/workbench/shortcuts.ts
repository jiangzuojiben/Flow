import { useEffect } from "react";
import { closeTab, createWorktree, desk, flow, newBrowser, newFile, newTerminal, removeWorktree, reopen, report, selected, show, split, switchSurface, toggleExpanded, toggleFloating, useOverlay } from "./actions";
import { newAgent } from "./actions";
import { revealWorktree, scrollToWorktree, toggleProjects } from "./Sidebar";
import { useActivity } from "./activity";
import { workspaceShortcuts } from "./tabs";

export const shortcutList = [
  ["新建智能体", "Ctrl Shift U"], ["设置", "Ctrl ,"],
  ["搜索所有内容", "Ctrl K"], ["按名称打开文件", "Ctrl P"], ["新建工作区", "Ctrl N"],
  ["切换工作区", "Ctrl 1–9"], ["上一个 / 下一个工作区", "Ctrl Shift ↑ / ↓"],
  ["聚焦项目列表", "Ctrl Shift 0"], ["在列表中切换、打开或编辑", "↑ ↓ / Enter / F2"],
  ["移除独立工作区（需确认）", "Ctrl Shift Backspace"],
  ["工作区返回 / 前进", "Ctrl Alt ← / →"], ["切换侧边栏", "Ctrl B"], ["切换右侧边栏", "Ctrl L"],
  ["资源管理器", "Ctrl Shift E"], ["搜索文件内容", "Ctrl Shift F"], ["源代码管理", "Ctrl Shift G"],
  ["折叠或展开所有项目", "Ctrl Shift H"], ["新建终端", "Ctrl T"], ["聊天与 CLI 互换", "Ctrl Shift J"],
  ["新建浏览器标签", "Ctrl Shift B"], ["浏览器地址栏 / 刷新", "Ctrl L / R"],
  ["显示或隐藏浮动终端", "Ctrl Alt A"], ["终端全选", "Ctrl Shift A"],
  ["向右 / 向下拆分", "Ctrl Shift D / Alt Shift D"], ["按序切换标签", "Alt 1–9"],
  ["切换窗格", "Ctrl [ / ]"], ["展开或还原窗格", "Ctrl Shift Enter"],
  ["上一个 / 下一个标签", "Ctrl Shift [ / ]"], ["最近标签", "Ctrl Tab"],
  ["关闭标签", "Ctrl W"], ["恢复已关闭标签", "Ctrl Shift T"],
  ["新建 / 打开 Markdown", "Ctrl Shift M / O"], ["预览 Markdown", "Ctrl Shift V"],
  ["自动换行", "Alt Z"], ["复制代码上下文", "Ctrl Alt C"], ["添加评审意见", "Ctrl Shift A"],
  ["查找", "Ctrl F"], ["保存文件", "Ctrl S"], ["缩放", "Ctrl + / − / 0"], ["快捷键", "Ctrl /"],
];

export function useShortcuts() {
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || useOverlay.getState().overlay ||
        document.querySelector(".popup, dialog[open]")) return;
      const mod = e.metaKey || e.ctrlKey;
      const shift = e.shiftKey;
      const code = e.code;
      const alt = e.altKey;
      if (!mod && !alt) return;
      const { wt, group, tab, layout } = selected();
      const { prefs } = desk();
      const workspace = flow().activeNav === "workspace";
      const terminal = (e.target as Element)?.closest?.(".xterm");
      const claim = (run: () => void) => { e.preventDefault(); e.stopPropagation(); if (!e.repeat) run(); };
      if (mod && shift && !alt && code === "KeyU") return claim(() => newAgent());
      if (mod && !shift && !alt && code === "Comma") return claim(() => show({ type: "settings" }));
      if (mod && alt && code === "KeyA") return claim(() => report(toggleFloating()));
      if (wt && layout?.floating?.visible && (e.target as Element)?.closest?.(".floating-terminal")) {
        const id = layout.floating.id;
        if (mod && code === "KeyW") return claim(() => closeTab(wt.id, { kind: "terminal", id }));
        if (mod && !shift && code === "KeyF") return claim(() => window.dispatchEvent(new Event("flow:find-floating")));
        if (mod && code === "KeyK") return claim(() => show({ type: "search" }));
        if (mod && code === "KeyT") return claim(() => report(newTerminal()));
        return;
      }
      const target = e.target instanceof HTMLElement ? e.target : undefined;
      if (workspace && tab?.kind === "browser" && !target?.closest(".inspector-host, .left") &&
        ((mod && !shift && !alt && ["KeyL", "KeyR", "KeyF"].includes(code)) ||
        !mod && alt && ["ArrowLeft", "ArrowRight"].includes(code))) {
        return claim(() => window.dispatchEvent(new CustomEvent("flow:browser", { detail: { id: tab.id, code, shift } })));
      }
      const togglePanel = (panel?: "files" | "search" | "diff") => {
        flow().setActiveNav("workspace");
        desk().showPanel(panel);
      };
      if (alt && mod) {
        if (code === "ArrowLeft" || code === "Minus") claim(() => flow().navigate("back"));
        if (code === "ArrowRight" || code === "Equal") claim(() => flow().navigate("forward"));
        return;
      }
      if (alt) {
        if (shift && code === "KeyD" && workspace) claim(() => split("down"));
        if (workspace && wt && group && /^Digit[1-9]$/.test(code)) {
          const target = group.tabs[Number(code.slice(-1)) - 1];
          if (target) claim(() => desk().open(wt.id, target));
        }
        return;
      }
      if (workspace && wt && layout?.groups.length === 2) {
        if (shift && code === "Enter") return claim(toggleExpanded);
        if (!shift && (code === "BracketLeft" || code === "BracketRight")) {
          return claim(() => desk().update(wt.id, l => ({ ...l, focused: 1 - l.focused })));
        }
      }
      if (shift) {
        switch (code) {
          case "Digit0": if (wt) return claim(() => revealWorktree(wt, true)); return;
          case "Backspace": {
            if (terminal || target?.closest("textarea, input, [contenteditable=true]")) return;
            const id = target?.closest<HTMLElement>(".wt-top")?.dataset.worktree;
            const row = id ? flow().snapshot.worktrees.find(w => w.id === id) : wt;
            if (row && !row.isMainCheckout) claim(() => removeWorktree(row));
            return;
          }
          case "KeyB": return claim(() => newBrowser());
          case "KeyM": return claim(() => newFile(true));
          case "KeyO": return claim(() => show({ type: "search", scope: "markdown" }));
          case "KeyN": return claim(() => createWorktree());
          case "KeyE": return claim(() => togglePanel("files"));
          case "KeyG": return claim(() => togglePanel("diff"));
          case "KeyF": return claim(() => togglePanel("search"));
          case "KeyH": return claim(toggleProjects);
          case "KeyD": if (workspace) return claim(() => split("right")); break;
          case "KeyT": if (workspace) return claim(reopen); break;
          case "KeyJ": case "F11":
            if (workspace && wt && tab) return claim(() => report(switchSurface(wt.id, tab)));
            break;
          case "ArrowUp": case "ArrowDown": {
            if (target?.closest("input, textarea, [contenteditable=true]") && !target.closest(".composer, .xterm")) return;
            const wts = workspaceShortcuts(flow().snapshot, prefs, useActivity.getState().unread);
            if (wt && wts.length) claim(() => {
              const at = wts.findIndex(w => w.id === wt.id);
              const up = code === "ArrowUp";
              const next = wts[at < 0 ? (up ? wts.length - 1 : 0) : (at + (up ? -1 : 1) + wts.length) % wts.length];
              flow().selectWorktree(next.id);
              if (prefs.leftOpen) scrollToWorktree(next, !!target?.closest(".wt-top"));
            });
            return;
          }
        }
      }
      if (workspace && wt && group && tab && (
        code === "Tab" || code === "PageUp" || code === "PageDown" || shift && ["BracketLeft", "BracketRight"].includes(code)
      )) return claim(() => {
        const tabs = group.tabs;
        const offset = code === "PageUp" || code === "BracketLeft" || (code === "Tab" && shift) ? -1 : 1;
        const recent = code === "Tab" && !shift && tabs.find(t => t.id === group.previous);
        desk().open(wt.id, recent || tabs[(tabs.indexOf(tab) + offset + tabs.length) % tabs.length]);
      });
      if (code === "Equal" || code === "Minus" || code === "Digit0" || code === "NumpadAdd" || code === "NumpadSubtract") {
        return claim(() => {
          const next = prefs.zoom + (code === "Minus" || code === "NumpadSubtract" ? -0.1 : 0.1);
          desk().configure({ zoom: code === "Digit0" ? 1 : Math.max(0.8, Math.min(1.5, Math.round(next * 10) / 10)) });
        });
      }
      if (shift) return;
      if (/^Digit[1-9]$/.test(code)) {
        const row = workspaceShortcuts(flow().snapshot, prefs, useActivity.getState().unread)[Number(code.slice(-1)) - 1];
        if (row) claim(() => {
          flow().selectWorktree(row.id);
          if (prefs.leftOpen) scrollToWorktree(row);
        });
      }
      switch (code) {
        case "KeyB": return claim(() => desk().configure({ leftOpen: !prefs.leftOpen }));
        case "KeyL": return claim(() => togglePanel());
        case "KeyK": return claim(() => show({ type: "search" }));
        case "KeyP": return claim(() => show({ type: "search", scope: "files" }));
        case "KeyN": return claim(() => createWorktree());
        case "KeyT": return claim(() => report(newTerminal()));
        case "KeyW": return claim(() => {
          if (!workspace) flow().setActiveNav("workspace");
          else if (wt && tab) closeTab(wt.id, tab);
        });
        case "KeyF": if (workspace) return claim(() => window.dispatchEvent(new Event("flow:find"))); break;
        case "Slash": if (!terminal && tab?.kind !== "file") return claim(() => show({ type: "shortcuts" })); break;
      }
    };
    const mouse = (e: MouseEvent) => {
      if (e.button === 3 || e.button === 4) {
        e.preventDefault();
        flow().navigate(e.button === 3 ? "back" : "forward");
      }
    };
    window.addEventListener("keydown", key, true);
    window.addEventListener("mouseup", mouse);
    return () => {
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("mouseup", mouse);
    };
  }, []);
}
