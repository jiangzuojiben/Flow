import { afterAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { AgentSessionRecord } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { appendContext } from "./ChatTarget";
import { useBuffers, useDesk, type Attachment } from "./desk";
import { captureBounds, localPoint, selection } from "./screenshot";
import { emptyLayout, openTab, type DraftTab, type Tab } from "./tabs";

vi.hoisted(() => {
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
  vi.stubGlobal("window", { localStorage, addEventListener: () => {} });
  vi.stubGlobal("innerWidth", 1200);
});
afterAll(() => vi.unstubAllGlobals());

describe("webview screenshot coordinates", () => {
  const frame = { left: 80, top: 60, width: 400, height: 300 };
  test("clips a reversed drag to the view and rounds inward at host zoom, independently of display scale", () => {
    const start = localPoint({ clientX: 325, clientY: 409 }, frame);
    const end = localPoint({ clientX: 29, clientY: 75 }, frame);
    const box = selection(start, end);
    expect(box).toEqual({ left: 0, top: 15, width: 245, height: 285 });
    for (const scale of [1.25, 1.875, 2.5]) {
      expect(captureBounds(box, frame, 1.25, scale)).toEqual({ x: 0, y: 19, width: 306, height: 356 });
    }
  });
  test("maps displayed annotation locations back to native PNG pixels", () => {
    const png = { width: 1000, height: 750 };
    expect(localPoint({ clientX: 180, clientY: 210 }, frame, png)).toEqual({ x: 250, y: 375 });
    expect(localPoint({ clientX: 540, clientY: 10 }, frame, png)).toEqual({ x: 1000, y: 0 });
  });
  test("never passes an empty, unbounded or unreasonable capture rectangle to Electron", () => {
    const area = { left: 5, top: 5, width: 40, height: 50 };
    for (const invalid of [{ width: 0 }, { height: 1 }, { left: -1 }, { top: NaN }, { left: 370 }, { height: Infinity }]) {
      expect(() => captureBounds({ ...area, ...invalid }, frame, 1, 1)).toThrow();
    }
    expect(() => captureBounds(area, frame, 0, 1)).toThrow();
    expect(() => captureBounds(area, frame, 1, NaN)).toThrow();
    const large = { left: 0, top: 0, width: 3000, height: 1500 };
    expect(() => captureBounds(large, large, 1, 2)).toThrow(/选区过大/);
  });
});

describe("reviewed screenshots in chat drafts", () => {
  const draft: DraftTab = { id: "note", kind: "draft", providerId: "mock", policy: "worktree_write" };
  const picture = (name: string, base64 = "aW1hZ2U="): Attachment =>
    ({ name, text: "", image: { name, mime: "image/png", base64 } });
  const existing = {
    text: "  原有输入\n  保留空格\n",
    attachments: [{ name: "a", text: "first" }, picture("prior.png"), { name: "b", text: "last" }],
  };
  const context = { title: "网页截图", prompt: "", attachments: [picture("网页截图.png")] };
  const dispatchCommand = vi.fn();
  const layout = (tab: Tab) => openTab(openTab(emptyLayout(), tab), { kind: "browser", id: "page" });
  beforeEach(() => {
    useDesk.setState({ layouts: { work: layout(draft) } });
    useFlowStore.setState({ ...useFlowStore.getInitialState(), dispatchCommand, selectWorktree: vi.fn() });
    useBuffers.setState({ prompts: { note: existing } });
  });
  test("appends to the live draft without overwriting its agent, text or mixed attachments or sending", () => {
    expect(appendContext("work", context, { ...draft, providerId: "dsh" })).toBe(true);
    expect(useBuffers.getState().prompts.note).toEqual({
      text: existing.text, attachments: [...existing.attachments, ...context.attachments],
    });
    expect(useDesk.getState().layouts.work.groups[0].tabs[0]).toEqual(draft);
    expect(dispatchCommand).not.toHaveBeenCalled();
  });
  test("checks the current provider and image capability, including a provider change during preview", () => {
    useDesk.setState({ layouts: { work: layout({ ...draft, providerId: "dsh" }) } });
    expect(appendContext("work", context, draft)).toBe(false);
    expect(useBuffers.getState().prompts.note).toBe(existing);
    const snapshot = useFlowStore.getState().snapshot;
    useFlowStore.setState({ snapshot: { ...snapshot, installedAgents: [{
      providerId: "dsh", displayName: "DSH", installed: true, supportsStructuredChat: true,
      supportsInteractiveCli: false, supportsSessionResume: false, supportsImageInput: true,
    }] } });
    expect(appendContext("work", context, draft)).toBe(true);
  });
  test("rejects a closed or foreign target and a session that switched to CLI", () => {
    const session = { kind: "session", id: "note" } as const;
    useDesk.setState({ layouts: { work: layout(session) } });
    expect(appendContext("work", context, draft)).toBe(false);
    expect(appendContext("other", context, session)).toBe(false);
    for (const [worktreeId, surface] of [["other", "chat"], ["work", "cli"]]) {
      const record = { id: session.id, worktreeId, surface, providerId: "mock" } as AgentSessionRecord;
      useFlowStore.setState({ snapshot: { ...useFlowStore.getState().snapshot, agentSessions: [record] } });
      expect(appendContext("work", context, session)).toBe(false);
    }
    expect(useBuffers.getState().prompts.note).toBe(existing);
    expect(useDesk.getState().layouts.work.groups[0].active).toBe("page");
  });
  test("does not queue a follow-up when appending to a running chat, and respects updated image support", () => {
    const session = { kind: "session", id: "note" } as const;
    useDesk.setState({ layouts: { work: layout(session) } });
    const record = {
      id: session.id, worktreeId: "work", surface: "chat", providerId: "mock", status: "running",
    } as AgentSessionRecord;
    const snapshot = { ...useFlowStore.getState().snapshot, agentSessions: [record] };
    useFlowStore.setState({ snapshot: { ...snapshot, installedAgents: [{
      providerId: "mock", displayName: "Mock", installed: true, supportsStructuredChat: true,
      supportsInteractiveCli: true, supportsSessionResume: true, supportsImageInput: false,
    }] } });
    expect(appendContext("work", context, session)).toBe(false);
    expect(useBuffers.getState().prompts.note).toBe(existing);
    useFlowStore.setState({ snapshot });
    expect(appendContext("work", context, session)).toBe(true);
    expect(useBuffers.getState().prompts.note.attachments).toEqual([...existing.attachments, ...context.attachments]);
    expect(dispatchCommand).not.toHaveBeenCalled();
  });
  test("checks aggregate image count, byte and attachment limits before touching the old draft", () => {
    for (const attachments of [
      Array.from({ length: 4 }, () => picture("image.png")),
      [picture("large.png", "a".repeat(8 * 1024 * 1024))],
      Array.from({ length: 20 }, () => ({ name: "file", text: "" })),
    ]) {
      const prior = { ...existing, attachments };
      useBuffers.setState({ prompts: { note: prior } });
      expect(appendContext("work", context, draft)).toBe(false);
      expect(useBuffers.getState().prompts.note).toBe(prior);
      expect(useDesk.getState().layouts.work.groups[0].active).toBe("page");
    }
  });
});
