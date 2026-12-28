import { useEffect } from "react";
import { closeTab, createWorktree, desk, flow, newAgent, newBrowser, newFile, newTerminal, overlayOpen, removeWorktree, reopen, report, selected, show, split, switchPane, switchSurface, toggleExpanded, toggleFloating } from "./actions";
import { useActivity } from "./activity";
import { useDesk } from "./desk";
import { matchShortcut, shortcutCandidate, shortcuts, type ShortcutScope } from "./keybindings";
import { inputMethodActive, trackInputMethod } from "./inputMethod";
import { revealWorktree, scrollToWorktree, toggleProjects } from "./Sidebar";
import { workspaceShortcuts } from "./tabs";

export function shortcutBlocked(e: KeyboardEvent) {
  return e.defaultPrevented || inputMethodActive(e) || overlayOpen();
}

export function useShortcuts() {
  const overrides = useDesk(s => s.prefs.shortcuts);
  useEffect(trackInputMethod, []);
  useEffect(() => {
    window.flowDesktop?.setPreviewShortcuts?.(overrides);
  }, [overrides]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (!shortcutCandidate(e) || shortcutBlocked(e)) return;
      const { wt, group, tab, layout } = selected();
      const { prefs } = desk();
      const workspace = flow().activeNav === "workspace";
      const target = e.target instanceof Element ? e.target : undefined;
      const floating = layout?.floating?.visible && target?.closest(".floating-terminal") ? layout.floating : undefined;
      const inPane = workspace && !target?.closest(".inspector-host, .left, .status-bar");
      const toolbar = inPane && !window.getSelection()?.isCollapsed &&
        document.querySelector<HTMLElement>(".selection-reply");
      const scope: ShortcutScope = toolbar ? "selection" : floating || target?.closest(".terminal-pane") ? "terminal" :
        inPane && tab?.kind === "browser" ? "browser" :
        (inPane && tab?.kind === "file" || flow().activeNav === "workflows") ? "editor" : "global";
      const action = matchShortcut(e, scope, prefs.shortcuts);
      // Leave local actions to xterm and the editor that owns the selection.
      if (!action || shortcuts[action].scope === "terminal" || shortcuts[action].scope === "editor") return;
      const claim = (run: () => void) => { e.preventDefault(); e.stopPropagation(); if (!e.repeat) run(); };
      if (toolbar && (action === "quote" || action === "sideQuestion"))
        return claim(() => toolbar.querySelector<HTMLButtonElement>(`[data-action="${action}"]`)?.click());
      if (action === "newAgent") return claim(() => newAgent());
      if (action === "settings") return claim(() => show({ type: "settings" }));
      if (action === "floating") return claim(() => report(toggleFloating()));
      if (action === "search") return claim(() => show({ type: "search" }));
      if (action === "workspaceBoard") return claim(() => show({ type: "workspaceBoard" }));
      if (action === "sessionCenter") return claim(() => show({ type: "sessionCenter" }));
      if (action === "newTerminal") return claim(() => report(newTerminal()));
      if (wt && floating) {
        if (action === "closeTab") return claim(() => closeTab(wt.id, { kind: "terminal", id: floating.id }));
        if (action === "find") return claim(() => window.dispatchEvent(new Event("flow:find-floating")));
        return;
      }
      if (scope === "browser" && tab && (shortcuts[action].scope === "browser" || action === "find")) {
        return claim(() => window.dispatchEvent(new CustomEvent("flow:browser", { detail: { id: tab.id, action } })));
      }
      const togglePanel = (panel?: "files" | "search" | "diff") => {
        flow().setActiveNav("workspace");
        desk().showPanel(panel);
      };
      switch (action) {
        case "back": return claim(() => flow().navigate("back"));
        case "forward": return claim(() => flow().navigate("forward"));
        case "focusProjects": if (wt) claim(() => revealWorktree(wt, true)); return;
        case "removeWorkspace": {
          if (scope === "terminal" || target?.closest("textarea, input, [contenteditable=true]")) return;
          const id = target?.closest<HTMLElement>(".wt-top")?.dataset.worktree;
          const row = id ? flow().snapshot.worktrees.find(w => w.id === id) : wt;
          if (row && !row.isMainCheckout) claim(() => removeWorktree(row));
          return;
        }
        case "newBrowser": return claim(() => newBrowser());
        case "newMarkdown": return claim(() => newFile(true));
        case "openMarkdown": return claim(() => show({ type: "search", scope: "markdown" }));
        case "newWorkspace": return claim(() => createWorktree());
        case "files": return claim(() => togglePanel("files"));
        case "sourceControl": return claim(() => togglePanel("diff"));
        case "searchFiles": return claim(() => togglePanel("search"));
        case "toggleProjects": return claim(toggleProjects);
        case "previousWorkspace": case "nextWorkspace": {
          if (target?.closest("input, textarea, [contenteditable=true]") && !target.closest(".composer, .xterm")) return;
          const wts = workspaceShortcuts(flow().snapshot, prefs, useActivity.getState().unread);
          if (wt && wts.length) claim(() => {
            const at = wts.findIndex(w => w.id === wt.id);
            const up = action === "previousWorkspace";
            const next = wts[at < 0 ? (up ? wts.length - 1 : 0) : (at + (up ? -1 : 1) + wts.length) % wts.length];
            flow().selectWorktree(next.id);
            if (prefs.leftOpen) scrollToWorktree(next, !!target?.closest(".wt-top"));
          });
          return;
        }
        case "workspaceByIndex": {
          const row = workspaceShortcuts(flow().snapshot, prefs, useActivity.getState().unread)[Number(e.code.slice(-1)) - 1];
          if (row) claim(() => {
            flow().selectWorktree(row.id);
            if (prefs.leftOpen) scrollToWorktree(row);
          });
          return;
        }
        case "zoomIn": case "zoomOut": case "zoomReset": return claim(() => {
          const next = prefs.zoom + (action === "zoomOut" ? -0.1 : 0.1);
          desk().configure({ zoom: action === "zoomReset" ? 1 : Math.max(0.8, Math.min(1.5, Math.round(next * 10) / 10)) });
        });
        case "toggleLeft": return claim(() => desk().configure({ leftOpen: !prefs.leftOpen }));
        case "toggleRight": return claim(() => togglePanel());
        case "openFile": return claim(() => show({ type: "search", scope: "files" }));
        case "closeTab": return claim(() => {
          if (!workspace) flow().setActiveNav("workspace");
          else if (wt && tab) closeTab(wt.id, tab);
        });
        case "help": return claim(() => show({ type: "shortcuts" }));
      }
      if (!workspace || !wt || !group || !tab) return;
      switch (action) {
        case "find": return claim(() => window.dispatchEvent(new Event("flow:find")));
        case "splitRight": return claim(() => split("right"));
        case "splitDown": return claim(() => split("down"));
        case "reopen": return claim(reopen);
        case "switchSurface": return claim(() => report(switchSurface(wt.id, tab)));
        case "expandPane": if (layout && layout.groups.length > 1) claim(toggleExpanded); return;
        case "switchPane":
          if (layout && layout.groups.length > 1) claim(() => switchPane(e.code === "BracketLeft" ? -1 : 1));
          return;
        case "tabByIndex": {
          const next = group.tabs[Number(e.code.slice(-1)) - 1];
          if (next) claim(() => desk().open(wt.id, next));
          return;
        }
        case "previousTab": case "nextTab": return claim(() => {
          const tabs = group.tabs;
          const offset = action === "previousTab" ? -1 : 1;
          desk().open(wt.id, tabs[(tabs.indexOf(tab) + offset + tabs.length) % tabs.length]);
        });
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
