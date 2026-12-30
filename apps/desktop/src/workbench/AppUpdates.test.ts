// @vitest-environment happy-dom
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { AppUpdateState, FlowDesktopBridge } from "../types/desktop";
import { UpdateBadge } from "./AppUpdates";
import { SettingsPage } from "./settings/SettingsPage";

const initial: AppUpdateState = {
  status: "available", currentVersion: "0.1.1", availableVersion: "0.2.0", checkOnly: false,
  preferences: { autoCheck: true, channel: "stable", skippedVersion: null },
  releaseNotes: "## 功能改进\n- 支持**应用内更新**\n\n![外部图片](https://example.org/test.png)",
};
const original = window.flowDesktop;
afterEach(() => {
  cleanup();
  window.flowDesktop = original;
});

function mount(state = initial) {
  const listeners = new Set<(state: AppUpdateState) => void>();
  const bridge = {
    getHostname: async () => "本机",
    getUpdateState: async () => state,
    onUpdateState: (callback: (state: AppUpdateState) => void) => {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
    downloadUpdate: vi.fn(async () => state),
    cancelUpdateDownload: vi.fn(async () => state),
    checkForUpdates: vi.fn(async () => state),
    openUpdateRelease: vi.fn(async () => {}),
    setUpdatePreferences: vi.fn(async () => state),
  };
  window.flowDesktop = bridge as unknown as FlowDesktopBridge;
  render(createElement(UpdateBadge));
  return { bridge, emit: (patch: Partial<AppUpdateState>) => act(() => {
    for (const listener of listeners) listener({ ...state, ...patch });
  }) };
}

it("keeps the badge, Chinese Markdown dialog and general settings in sync", async () => {
  const { bridge, emit } = mount();
  render(createElement(SettingsPage, { initialPage: "general" }));
  fireEvent.click(await screen.findByRole("switch", { name: "启动后自动检查 Flow 更新" }));
  expect(bridge.setUpdatePreferences).toHaveBeenCalledWith({ autoCheck: false });
  fireEvent.change(screen.getByLabelText("更新通道"), { target: { value: "prerelease" } });
  expect(bridge.setUpdatePreferences).toHaveBeenCalledWith({ channel: "prerelease" });
  fireEvent.click(screen.getByText("新版本 v0.2.0"));
  const dialog = within(screen.getByRole("dialog", { name: "Flow 更新" }));
  expect(dialog.getByRole("heading", { name: "功能改进" })).toBeTruthy();
  expect(dialog.getByText("应用内更新").tagName).toBe("STRONG");
  expect(dialog.queryByRole("img")).toBeNull();
  expect(bridge.downloadUpdate).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByText("下载 v0.2.0"));
  expect(bridge.downloadUpdate).toHaveBeenCalledOnce();
  emit({ status: "downloading", progress: 61 });
  expect(screen.getByText("下载 61%")).toBeTruthy();
  expect(screen.getAllByLabelText("更新下载进度").map(node => node.getAttribute("value"))).toEqual(["61", "61"]);
  emit({ status: "downloaded", progress: 100 });
  expect(screen.getByText("重启更新")).toBeTruthy();
  expect(dialog.getByText("重启并安装")).toBeTruthy();
});

it("offers the portable release link and skip without an in-app download", async () => {
  const { bridge } = mount({ ...initial, checkOnly: true });
  fireEvent.click(await screen.findByText("新版本 v0.2.0"));
  fireEvent.click(screen.getByText("前往 GitHub 下载"));
  expect(bridge.openUpdateRelease).toHaveBeenCalledOnce();
  expect(bridge.downloadUpdate).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("跳过此版本"));
  expect(bridge.setUpdatePreferences).toHaveBeenCalledWith({ skippedVersion: "0.2.0" });
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("offers cancel while downloading and retry download on error", async () => {
  const { bridge, emit } = mount();
  render(createElement(SettingsPage, { initialPage: "general" }));
  await screen.findByText("下载 v0.2.0");
  emit({ status: "downloading", progress: 25, detail: "正在下载更新… 25% · 512 KB/s · 600 KB / 2.4 MB" });
  fireEvent.click(screen.getByText("取消下载"));
  expect(bridge.cancelUpdateDownload).toHaveBeenCalledOnce();

  emit({ status: "error", detail: "下载或校验更新失败", error: "fetch failed (ETIMEDOUT)" });
  fireEvent.click(screen.getByText("重试下载"));
  expect(bridge.downloadUpdate).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByText("检查更新"));
  expect(bridge.checkForUpdates).toHaveBeenCalledOnce();
});
