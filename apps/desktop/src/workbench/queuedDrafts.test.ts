import { afterEach, expect, test, vi } from "vitest";

const key = "flow.prompt-text.v1";

function profile() {
  const values = new Map<string, string>();
  const storage = {
    getItem: (id: string) => values.get(id) ?? null,
    setItem: (id: string, value: string) => { values.set(id, value); },
    removeItem: (id: string) => { values.delete(id); },
  };
  vi.stubGlobal("window", { localStorage: storage, addEventListener: vi.fn() });
  vi.stubGlobal("localStorage", storage);
  vi.useFakeTimers();
  return storage;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

test("keeps a pending queue receipt with legacy draft text, without copying files or reusing it for edits", async () => {
  const storage = profile();
  storage.setItem(key, JSON.stringify({ chat: "旧草稿" }));
  const desk = await import("./desk");
  desk.useDesk.getState().open("work", { kind: "session", id: "chat" });
  const old = desk.useBuffers.getState().prompts.chat;
  expect(old).toEqual({ text: "旧草稿", attachments: [] });
  const draft = { ...old, attachments: [{ name: "文件.txt", text: "附件内容" }] };
  desk.useBuffers.getState().setPrompt("chat", draft);
  const receipt = desk.reserveQueueRequest(draft);
  expect(desk.reserveQueueRequest(draft)).toBe(receipt);
  expect(storage.getItem(key)).not.toMatch(/文件.txt|附件内容/);
  vi.resetModules();
  const restored = await import("./desk");
  const retry = restored.useBuffers.getState().prompts.chat;
  expect(retry).toEqual(old);
  expect(restored.queueRequest(retry)).toBe(receipt);
  const edited = { ...retry, text: "改了主意" };
  restored.useBuffers.getState().setPrompt("chat", edited);
  vi.advanceTimersByTime(300);
  expect(JSON.parse(storage.getItem(key)!)).toEqual({ chat: "改了主意" });
  expect(restored.reserveQueueRequest(edited)).not.toBe(receipt);
});

test("keeps retries in memory only when saving drafts is disabled", async () => {
  const storage = profile();
  const desk = await import("./desk");
  desk.useDesk.getState().open("work", { kind: "session", id: "chat" });
  const draft = { text: "不保存", attachments: [] };
  desk.useBuffers.getState().setPrompt("chat", draft);
  desk.useDesk.getState().configure({ rememberDrafts: false });
  const receipt = desk.reserveQueueRequest(draft);
  vi.advanceTimersByTime(300);
  expect(desk.queueRequest(draft)).toBe(receipt);
  expect(storage.getItem(key)).toBeNull();
});
