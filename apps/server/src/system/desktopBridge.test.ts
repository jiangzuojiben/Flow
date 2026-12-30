import { afterEach, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import type { WsServerMessage } from "@flow/shared";
import { DesktopBridge } from "./desktopBridge.js";

const request = { pluginId: "meshy", name: "Meshy 3D", risk: "credits" as const, tool: "text_to_3d_preview", detail: "{}" };
const desktop = {} as WebSocket, other = {} as WebSocket;
const send = vi.fn<(_: WebSocket, msg: WsServerMessage) => void>();
const signal = new AbortController().signal;

afterEach(() => { vi.useRealTimers(); send.mockClear(); });

it("accepts a single plugin decision only from the chosen desktop", async () => {
  const bridge = new DesktopBridge(send);
  expect(() => bridge.confirmPlugin(request, signal)).toThrow(/桌面端/);
  bridge.connect(desktop);
  bridge.connect(other);
  const result = bridge.confirmPlugin(request, signal);
  const [client, message] = send.mock.calls[0];
  expect(client).toBe(desktop);
  if (message.kind !== "plugin.confirm") throw new Error("No confirmation");
  const id = message.request.id;
  bridge.answerPlugin(other, id, false);
  bridge.answerPlugin(desktop, "old-action", false);
  expect(send).toHaveBeenCalledTimes(1);
  bridge.answerPlugin(desktop, id, true);
  bridge.answerPlugin(desktop, id, false);
  await expect(result).resolves.toBe(true);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenLastCalledWith(desktop, { kind: "plugin.dismiss", id });
});

it("denies stale, cancelled, malformed and disconnected plugin confirmations", async () => {
  vi.useFakeTimers();
  const bridge = new DesktopBridge(send);
  bridge.connect(desktop);
  const timeout = bridge.confirmPlugin(request, signal);
  vi.advanceTimersByTime(120000);
  await expect(timeout).resolves.toBe(false);
  const controller = new AbortController();
  const pending = bridge.confirmPlugin(request, controller.signal);
  controller.abort();
  await expect(pending).resolves.toBe(false);
  const malformed = bridge.confirmPlugin(request, signal);
  const frame = send.mock.calls.at(-1)![1];
  if (frame.kind !== "plugin.confirm") throw new Error("No confirmation");
  bridge.answerPlugin(desktop, frame.request.id, "true" as unknown as boolean);
  await expect(malformed).resolves.toBe(false);
  const final = bridge.confirmPlugin(request, signal);
  bridge.disconnect(desktop);
  await expect(final).resolves.toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});
