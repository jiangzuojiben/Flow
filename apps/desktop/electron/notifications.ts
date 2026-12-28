import { ipcMain, Notification, type BrowserWindow } from "electron";
import type { ConversationNotice } from "../src/types/desktop.js";

const validId = (value: unknown): value is string =>
  typeof value === "string" && /^[\w-]{1,128}$/.test(value);

function readTarget(value: unknown): ConversationNotice | undefined {
  if (!value || typeof value !== "object") return;
  const { kind, id, worktreeId, sessionId, failed } = value as Record<string, unknown>;
  if (!validId(id) || !validId(worktreeId)) return;
  if (kind === "gate") return { kind, id, worktreeId };
  if ((kind === "approval" || kind === "question") && validId(sessionId)) return { kind, id, worktreeId, sessionId };
  if ((kind === "session" || kind === "room" || kind === "dispatch") && typeof failed === "boolean")
    return { kind, id, worktreeId, failed };
}

function title(target: ConversationNotice) {
  switch (target.kind) {
    case "approval": return "智能体需要审批";
    case "question": return "智能体正在等待回答";
    case "gate": return "有事项需要你决定";
    case "room": return target.failed ? "群聊讨论中断" : "群聊讨论完成";
    case "dispatch": return target.failed ? "分派中有未完成的任务" : "分派任务全部完成";
    case "session": return target.failed ? "智能体任务失败" : "智能体任务完成";
  }
}

export function registerNotifications(win: BrowserWindow) {
  // Keep native handles alive for clicks, even on platforms that omit close events.
  const active = new Set<Notification>();
  win.once("closed", () => {
    ipcMain.removeHandler("flow:notify");
    const remaining = [...active];
    active.clear();
    for (const notification of remaining) notification.close();
  });
  ipcMain.handle("flow:notify", (event, value: unknown, muteFocused: unknown) => {
    if (win.isDestroyed() || event.sender !== win.webContents ||
        event.senderFrame !== win.webContents.mainFrame || typeof muteFocused !== "boolean") return false;
    const target = readTarget(value);
    if (!target) return false;
    if (muteFocused && !win.isMinimized() && win.isFocused()) return true;
    if (!Notification.isSupported()) return false;
    const notification = new Notification({
      title: "Flow · " + title(target),
      body: target.kind === "gate" ? "点击查看待决事项" :
        target.kind === "dispatch" ? "点击查看分派结果" : "点击返回原会话",
    });
    const release = () => active.delete(notification);
    notification.once("failed", () => {
      if (!release() || win.isDestroyed() || win.webContents.isDestroyed()) return;
      // Native diagnostics may contain private data. Signal failure only.
      win.webContents.send("flow:notification-failed");
    });
    notification.once("close", release);
    notification.once("click", () => {
      if (!release() || win.isDestroyed() || win.webContents.isDestroyed()) return;
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      win.webContents.send("flow:notification-click", target);
    });
    if (active.size >= 64) {
      const oldest = active.values().next().value!;
      active.delete(oldest);
      oldest.close();
    }
    active.add(notification);
    try {
      notification.show();
      return true;
    } catch {
      release();
      return false;
    }
  });
}
