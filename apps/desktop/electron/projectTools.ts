import { type BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from "electron";
import type { EditorId, EditorTarget, ProjectSetup } from "../src/types/desktop.js";
import { createLocalProject, planProject } from "./localProject.js";
import { editorCommand, launchEditor } from "./externalEditor.js";

export function registerProjectTools(owner: () => BrowserWindow | null, serverUrl: () => string) {
  const requireMain = (event: IpcMainInvokeEvent) => {
    const win = owner();
    if (!win || win.isDestroyed() || win.webContents !== event.sender || !event.senderFrame ||
        event.senderFrame !== win.webContents.mainFrame) throw new Error("请从 Flow 主窗口操作。");
    const url = new URL(serverUrl());
    if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || url.protocol !== "http:") {
      throw new Error("仅连接本地运行时时可用。");
    }
    return win;
  };
  let current: { id: string; controller: AbortController } | undefined;
  ipcMain.handle("flow:cancel-setup", (event, id: string) => {
    requireMain(event);
    if (current && current.id === id) current.controller.abort();
  });
  ipcMain.handle("flow:setup-project", async (event, request: ProjectSetup) => {
    const win = requireMain(event);
    if (current || typeof request?.id !== "string" || !request.id) throw new Error("请先完成当前操作。");
    const controller = new AbortController();
    const abort = () => controller.abort();
    current = { id: request.id, controller };
    win.webContents.once("destroyed", abort);
    win.webContents.once("render-process-gone", abort);
    try {
      const plan = await planProject(request);
      if (controller.signal.aborted) return null;
      const action = { folder: "创建空目录", git: "初始化 Git 项目", clone: "克隆仓库" }[plan.kind];
      const result = await dialog.showMessageBox(win, {
        type: "question", buttons: ["取消", action], defaultId: 0, cancelId: 0,
        message: action + "并添加到 Flow？",
        detail: (plan.source ? "仅克隆可信来源 · " + plan.source + "\n" : "") + "新目录 · " + plan.target,
      });
      if (result.response !== 1 || controller.signal.aborted) return null;
      requireMain(event);
      return await createLocalProject(plan, controller.signal, status => {
        if (!controller.signal.aborted && !win.isDestroyed() && !event.sender.isDestroyed()) {
          event.sender.send("flow:setup-progress", request.id, status);
        }
      });
    } catch (error) {
      if (controller.signal.aborted) return null;
      throw error;
    } finally {
      current = undefined;
      event.sender.off("destroyed", abort);
      event.sender.off("render-process-gone", abort);
    }
  });
  ipcMain.handle("flow:open-editor", async (event, target: EditorTarget, editor: EditorId) => {
    requireMain(event);
    const response = await fetch(new URL("/api/state", serverUrl()), { redirect: "error", signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error("无法核对本地项目。");
    const snapshot = await response.json() as Parameters<typeof editorCommand>[2];
    requireMain(event);
    await launchEditor(editorCommand(editor, target, snapshot));
  });
}
