import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionRecord, FlowCommandResultMap } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { fail, show, switchSurface, useOverlay } from "./actions";
import { useDesk } from "./desk";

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
    expect(next.accept).toBe(reason === "other" ? "关闭终端并返回聊天" : "保留终端并新建聊天");
    dispatch.mockResolvedValueOnce({ session: { ...session, surface: "chat" }, importedCount: 1 });
    next.run();
    next.run();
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
