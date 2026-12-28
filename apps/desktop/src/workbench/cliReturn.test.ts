import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionRecord, FlowCommandResultMap } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { fail, show, switchSurface, useOverlay } from "./actions";
import { markReading, markSending, useBuffers, useDesk } from "./desk";
import { assignQueueRequest } from "./pastedText";
import { emptyLayout, openTab, type DraftTab } from "./tabs";

const session = {
  id: "conversation", worktreeId: "work", providerId: "mock", surface: "cli",
  policy: "worktree_write", activeTerminalId: "terminal", providerSessionId: "native",
} as AgentSessionRecord;
const tab = { kind: "session", id: session.id } as const;
const back = () => switchSurface(session.worktreeId, tab);
type Result = FlowCommandResultMap["session.switchSurface"];
const dispatch = vi.fn<() => Promise<Result>>();
const messages = vi.fn(async () => {});
const original = useFlowStore.getState();
const originalDesk = useDesk.getState();
const originalBuffers = useBuffers.getState();

describe("return to chat from the terminal", () => {
  beforeEach(() => {
    dispatch.mockReset();
    messages.mockClear();
    useFlowStore.setState({
      snapshot: {
        ...original.snapshot, agentSessions: [session], installedAgents: [{
          providerId: "mock", displayName: "Flow Mock", installed: true,
          supportsStructuredChat: true, supportsInteractiveCli: true, supportsSessionResume: true,
        }],
      },
      dispatchCommand: dispatch as unknown as typeof original.dispatchCommand,
      fetchSessionMessages: messages,
    });
  });
  afterEach(() => {
    show(null);
    vi.restoreAllMocks();
    useFlowStore.setState(original, true);
    useDesk.setState(originalDesk, true);
    useBuffers.setState(originalBuffers, true);
    markSending(session.id, false);
  });

  it.each(["other", "unknown"] as const)("keeps the terminal when dismissing %s and allows a retry", async reason => {
    const open = vi.spyOn(useDesk.getState(), "open").mockImplementation(() => {});
    const terminalWarning: Result["terminalWarning"] = reason === "other" ? { reason, token: "once" } : { reason };
    dispatch.mockResolvedValue({ session, importedCount: 0, terminalWarning });
    const pending = back();
    await back();
    const overlay = useOverlay.getState().overlay;
    if (overlay?.type !== "confirm") throw new Error("Missing terminal confirmation");
    expect(overlay.title).toContain(reason === "other" ? "其他任务" : "无法确认");
    expect(overlay.message).toMatch(/子进程.*取消.*保留终端/);
    expect(useFlowStore.getState().switchingSurface).toBe(true);
    await back();
    expect(dispatch).toHaveBeenCalledTimes(1);
    show(null);
    await pending;
    if (reason === "other") {
      expect(dispatch).toHaveBeenCalledTimes(2);
      expect(dispatch).toHaveBeenLastCalledWith({
        type: "session.cancelTerminalClose", sessionId: session.id, terminalId: "terminal", token: "once",
      });
    }
    expect(messages).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(useFlowStore.getState().switchingSurface).toBe(false);

    const retry = back();
    await Promise.resolve();
    const next = useOverlay.getState().overlay;
    if (next?.type !== "confirm") throw new Error("Cannot retry");
    expect(next.accept).toBe(reason === "other" ? "关闭终端并返回聊天" : "重新检查并返回");
    if (reason === "unknown") expect(next.alternate?.label).toBe("保留终端并新建聊天");
    dispatch.mockResolvedValueOnce({ session: { ...session, surface: "chat" }, importedCount: 1 });
    const accept = reason === "other" ? next.run : next.alternate!.run;
    accept();
    accept();
    show(null);
    await retry;
    expect(useFlowStore.getState().switchingSurface).toBe(false);
    if (reason === "unknown") {
      expect(dispatch).toHaveBeenCalledTimes(2);
      expect(messages).not.toHaveBeenCalled();
      expect(open).toHaveBeenCalledTimes(1);
      expect(open).toHaveBeenCalledWith(session.worktreeId, expect.objectContaining({
        kind: "draft", id: expect.not.stringMatching(/^conversation$/), providerId: session.providerId, policy: session.policy,
      }));
      expect(open.mock.calls[0][1]).not.toHaveProperty("providerSessionId");
      expect(useFlowStore.getState().snapshot.agentSessions).toEqual([session]);
      return;
    }
    expect(open).not.toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalledTimes(4);
    expect(dispatch).toHaveBeenLastCalledWith({
      type: "session.switchSurface", sessionId: session.id, targetSurface: "chat", sourceTerminalId: "terminal",
      confirmTerminalClose: "once",
    });
    expect(messages).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("rechecks only the original terminal and asks separately about other tasks (%s)", async other => {
    const open = vi.spyOn(useDesk.getState(), "open").mockImplementation(() => {});
    dispatch.mockResolvedValueOnce({ session, importedCount: 0, terminalWarning: { reason: "unknown" } })
      .mockResolvedValueOnce(other ? { session, importedCount: 0, terminalWarning: { reason: "other", token: "separate" } }
        : { session: { ...session, surface: "chat" }, importedCount: 1 });
    const pending = back();
    await Promise.resolve();
    const first = useOverlay.getState().overlay;
    if (first?.type !== "confirm") throw new Error("Missing retry");
    first.run();
    show(null);
    await Promise.resolve();
    await Promise.resolve();
    expect(dispatch).toHaveBeenNthCalledWith(2, {
      type: "session.switchSurface", targetSurface: "chat", sessionId: session.id, sourceTerminalId: "terminal",
    });
    if (other) {
      const second = useOverlay.getState().overlay;
      if (second?.type !== "confirm") throw new Error("Missing separate authorization");
      expect(second.accept).toBe("关闭终端并返回聊天");
      expect(second.alternate).toBeUndefined();
      show(null);
    }
    await pending;
    if (other) expect(dispatch).toHaveBeenLastCalledWith({
      type: "session.cancelTerminalClose", sessionId: session.id, terminalId: "terminal", token: "separate",
    });
    expect(messages).toHaveBeenCalledTimes(other ? 0 : 1);
    expect(open).not.toHaveBeenCalled();
    expect(useFlowStore.getState().switchingSurface).toBe(false);
  });

  it("still opens one independent draft without prompting when there is no conversation to resume", async () => {
    const open = vi.spyOn(useDesk.getState(), "open").mockImplementation(() => {});
    dispatch.mockResolvedValue({ session: { ...session, providerSessionId: undefined }, importedCount: 0, preservedTerminal: true });
    await Promise.all([back(), back()]);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0][1]).toMatchObject({ kind: "draft", policy: session.policy });
    expect(useFlowStore.getState().sessionNotice).toContain("无法确认可续接的记录，已保留终端并打开新聊天");
    expect(messages).not.toHaveBeenCalled();
    expect(useOverlay.getState().overlay).toBeNull();
  });

  it("releases the switch lock on errors without starting a second request", async () => {
    dispatch.mockRejectedValueOnce(new Error("offline"));
    const pending = back();
    await back();
    await expect(pending).rejects.toThrow("offline");
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(useFlowStore.getState().switchingSurface).toBe(false);
  });

  it("moves an unsent draft intact when the CLI has no usable transcript, without sending or duplicating it", async () => {
    const draft = { text: "private", attachments: [{ name: "local", text: "keep" }] };
    useBuffers.getState().setPrompt(session.id, draft);
    dispatch.mockResolvedValue({ session, importedCount: 0, preservedTerminal: true });
    await back();
    const id = useDesk.getState().layouts.work.groups[0].active;
    expect(id).not.toBe(session.id);
    expect(useBuffers.getState().prompts[id]).toBe(draft);
    expect(useBuffers.getState().prompts[session.id]).toBeUndefined();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(useFlowStore.getState().sessionNotice).toContain("未发送的草稿已移到新聊天");
  });

  it.each(["warn", "preserve"] as const)("does not take focus when a delayed %s response arrives on another tab", async kind => {
    useFlowStore.setState({ selectedWorktreeId: "work" });
    useDesk.setState({ layouts: { work: openTab(emptyLayout(), tab) } });
    const draft = { text: "local", attachments: [] };
    useBuffers.getState().setPrompt(session.id, draft);
    dispatch.mockResolvedValue(kind === "warn" ? { session, importedCount: 0, terminalWarning: { reason: "other", token: "cancel" } } :
      { session, importedCount: 0, preservedTerminal: true });
    const pending = back();
    useDesk.getState().open("work", { kind: "session", id: "other" });
    await pending;
    expect(useDesk.getState().layouts.work.groups[0].active).toBe("other");
    expect(useBuffers.getState().prompts[session.id]).toBe(draft);
    expect(useOverlay.getState().overlay).toBeNull();
    expect(useFlowStore.getState().sessionNotice).toBeNull();
    if (kind === "warn") expect(dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ type: "session.cancelTerminalClose" }));
  });

  it("guards shortcuts while writing, reading attachments or waiting for a decision", async () => {
    const snapshot = useFlowStore.getState().snapshot;
    const chat = { ...session, surface: "chat" as const };
    useFlowStore.setState({ snapshot: { ...snapshot, agentSessions: [chat] } });
    markSending(session.id, true);
    await back();
    expect(useFlowStore.getState().sessionNotice).toMatch(/正在发送/);
    markSending(session.id, false);
    markReading(session.id, true);
    try {
      await back();
      expect(useFlowStore.getState().sessionNotice).toMatch(/附件/);
    } finally { markReading(session.id, false); }
    useFlowStore.setState({ snapshot: { ...snapshot, agentSessions: [{ ...chat, status: "running" }] } });
    await back();
    expect(useFlowStore.getState().sessionNotice).toMatch(/本轮/);
    useFlowStore.setState({ snapshot: { ...snapshot, agentSessions: [chat], agentApprovals: [{
      id: "a", title: "question", options: [], sessionId: session.id,
    }] } });
    await back();
    expect(useFlowStore.getState().sessionNotice).toMatch(/审批/);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("never silently restarts a chat with history but no native session ID", async () => {
    const snapshot = useFlowStore.getState().snapshot;
    useFlowStore.setState({ snapshot: { ...snapshot, agentSessions: [{
      ...session, surface: "chat", providerSessionId: undefined, lastMessage: "hello",
    }] } });
    await back();
    expect(useOverlay.getState().overlay).toMatchObject({
      type: "confirm", accept: "新建 CLI 标签页", message: expect.stringMatching(/原生会话 ID.*独立会话/),
    });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("does not expose the unsent first line as a CLI title when auto-titles are enabled", async () => {
    const draft: DraftTab = { kind: "draft", id: "draft:1", providerId: "mock", policy: "worktree_write" };
    useDesk.getState().configure({ agentTitles: true });
    useDesk.getState().open("work", draft);
    const prompt = { text: "未发送的首行\n第二行", attachments: [] };
    useBuffers.getState().setPrompt(draft.id, prompt);
    dispatch.mockResolvedValue({ session, importedCount: 0 });
    await switchSurface("work", draft);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "session.create", surface: "cli", title: "Flow Mock CLI" }));
    expect(JSON.stringify(dispatch.mock.calls)).not.toContain("未发送");
    expect(useBuffers.getState().prompts[session.id]).toBe(prompt);
    expect(useBuffers.getState().prompts[draft.id]).toBeUndefined();
  });

  it("keeps a pending retry in its chat until the receipt has been reconciled", async () => {
    const snapshot = useFlowStore.getState().snapshot;
    const chat = { ...session, surface: "chat" as const };
    useFlowStore.setState({ snapshot: { ...snapshot, agentSessions: [chat] } });
    const prompt = { text: "再检查", attachments: [] };
    assignQueueRequest(prompt);
    useBuffers.getState().setPrompt(chat.id, prompt);
    await back();
    expect(dispatch).not.toHaveBeenCalled();
    expect(useFlowStore.getState().sessionNotice).toContain("未确认");
    expect(useBuffers.getState().prompts[chat.id]).toBe(prompt);
  });

  it("keeps a handoff failure on cancellation and replaces it with the successful retry notice", async () => {
    vi.spyOn(useDesk.getState(), "open").mockImplementation(() => {});
    dispatch.mockRejectedValueOnce(new Error("任务已变更，已保留终端。"))
      .mockResolvedValue({ session, importedCount: 0, terminalWarning: { reason: "unknown" } });
    await back().catch(fail);
    const store = useFlowStore.getState;
    expect(store().lastError).toContain("任务已变更");
    await store().switchSessionSurface(session.id, "chat", async () => false);
    expect(store().lastError).toContain("任务已变更");
    await store().switchSessionSurface(session.id, "chat", async () => true);
    expect(store().lastError).toBeNull();
    expect(store().sessionNotice).toContain("已保留终端并打开新聊天");
  });

  it("does not dismiss errors for other sessions, or errors that arrive during a retry", async () => {
    const store = useFlowStore.getState;
    dispatch.mockRejectedValueOnce(new Error("连接失败")).mockResolvedValue({ session, importedCount: 0 });
    await store().switchSessionSurface(session.id, "cli").catch(fail);
    await store().switchSessionSurface("another", "cli");
    expect(store().lastError).toBe("连接失败");
    const retry = store().switchSessionSurface(session.id, "cli");
    fail(new Error("其他操作失败"));
    await retry;
    expect(store().lastError).toBe("其他操作失败");
    expect(store().sessionNotice).toBe("已切换至 CLI");
  });
});
