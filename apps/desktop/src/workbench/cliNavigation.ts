import type { DesktopNavigation, DesktopResult } from "@flow/shared";
import { closeTab, desk, flow, openChat, selected } from "./actions";
import { previewAddress } from "./browserPreview";
import { previewGuests, usePreviews } from "./previews";
import { openTab, splitTab, type Tab } from "./tabs";

function terminalTab(wtId: string, id: string): Tab {
  const terminal = flow().snapshot.terminals.find(t => t.worktreeId === wtId && t.id === id);
  if (!terminal) throw new Error("找不到该终端。");
  return terminal.linkedAgentSessionId ? { kind: "session", id: terminal.linkedAgentSessionId } : { kind: "terminal", id };
}

// A background open must not overwrite the selected tab, pane MRU or floating
// terminal visibility. Use the regular tab logic for pinning and deduplication.
function openFiles(worktreeId: string, tabs: Tab[], focus: boolean) {
  if (!tabs.length) return;
  desk().update(worktreeId, current => {
    const updated = tabs.reduce((layout, tab) => openTab(layout, tab), current);
    if (!current.groups.length) return updated;
    const groups = updated.groups.map((group, i) => ({ ...current.groups[i], tabs: group.tabs }));
    return { ...current, groups, closed: updated.closed };
  });
  if (focus) {
    flow().selectWorktree(worktreeId);
    desk().open(worktreeId, tabs[0]);
  }
}

export async function navigate(worktreeId: string, request: DesktopNavigation): Promise<DesktopResult> {
  if (!flow().snapshot.worktrees.some(w => w.id === worktreeId)) throw new Error("未找到目标工作区。");
  const activate = () => flow().selectWorktree(worktreeId);
  const result = (tabId?: string) => ({
    worktreeId, navigated: selected().wt?.id === worktreeId && (!tabId || selected().tab?.id === tabId), tabId,
  });
  switch (request.action) {
    case "activate": activate(); return result();
    case "file": {
      const id = "file:" + request.path;
      openFiles(worktreeId, [{ kind: "file", path: request.path, id, line: request.line,
        selection: request.column ? { column: request.column, length: 0 } : undefined }], !!request.focus);
      return { ...result(id), opened: [id] };
    }
    case "files.changed": {
      const tabs: Tab[] = [];
      for (const { path, deleted } of request.files) {
        if (request.mode !== "diff" && !deleted) tabs.push({ kind: "file", id: "file:" + path, path });
        if (request.mode !== "edit") tabs.push({ kind: "diff", id: "diff:" + path, path });
      }
      openFiles(worktreeId, tabs, !!request.focus);
      return { ...result(tabs[0]?.id), opened: tabs.map(t => t.id), total: request.total };
    }
    case "session":
      if (!flow().snapshot.agentSessions.some(s => s.id === request.sessionId && s.worktreeId === worktreeId))
        throw new Error("会话不属于目标工作区。");
      openChat(worktreeId, request.sessionId);
      return result(request.sessionId);
    case "terminal": {
      const tab = terminalTab(worktreeId, request.terminalId);
      const source = request.beside && terminalTab(worktreeId, request.beside);
      activate();
      if (source) {
        desk().open(worktreeId, source);
        desk().update(worktreeId, l => splitTab(l, tab, request.direction === "horizontal" ? "down" : "right"));
      } else desk().open(worktreeId, tab);
      return result(tab.id);
    }
    case "browser.open": {
      const url = previewAddress(request.url, flow().serverUrl, location.href);
      activate();
      const id = "browser:" + crypto.randomUUID();
      usePreviews.setState({ [id]: { url, title: new URL(url).host } });
      desk().open(worktreeId, { kind: "browser", id });
      return result(id);
    }
  }
  const groups = desk().layouts[worktreeId]?.groups ?? [];
  const tabs = groups.flatMap(group => group.tabs.filter(tab => tab.kind === "browser"));
  if (request.action === "browser.list") return {
    worktreeId, tabs: tabs.map(({ id }) => {
      const preview = usePreviews.getState()[id];
      const guest = previewGuests.get(id);
      const ready = !!guest?.isConnected && !guest.isLoading() && !!guest.getURL() && guest.getURL() !== "about:blank";
      return { id, active: selected().wt?.id === worktreeId && selected().tab?.id === id, title: preview?.title, url: preview?.url, ready };
    }),
  };
  const tab = tabs.find(t => t.id === request.tabId);
  if (!tab) throw new Error("找不到此浏览器标签。");
  if (request.action === "browser.switch") {
    activate();
    desk().open(worktreeId, tab);
    return result(tab.id);
  }
  if (request.action === "browser.close") {
    closeTab(worktreeId, tab, { skipConfirm: true });
    return { worktreeId, tabId: tab.id };
  }
  const guest = previewGuests.get(tab.id);
  if (!guest || guest.closest(".browser-pane[hidden]")) throw new Error("请先在桌面端打开该标签页并等待加载完成。");
  switch (request.action) {
    case "browser.reload": guest.reload(); break;
    case "browser.back":
      if (!guest.canGoBack()) throw new Error("没有上一页。");
      guest.goBack(); break;
    case "browser.forward":
      if (!guest.canGoForward()) throw new Error("没有下一页。");
      guest.goForward(); break;
    case "browser.screenshot": {
      const url = guest.getURL();
      const image = await guest.capturePage();
      if (image.isEmpty() || guest !== previewGuests.get(tab.id) || guest.getURL() !== url)
        throw new Error("未能截取稳定的网页画面。");
      const png = image.toDataURL().split(",")[1];
      if (!png || png.length > 16 * 1024 * 1024) throw new Error("截图为空或大于 12 MB。");
      return { worktreeId, tabId: tab.id, png };
    }
    default: throw new Error("未知桌面操作。");
  }
  return { worktreeId, tabId: tab.id };
}
