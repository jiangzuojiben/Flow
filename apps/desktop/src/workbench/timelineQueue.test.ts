// @vitest-environment happy-dom
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { createFlowServer } from "../../../server/src/server";
import { MockAgentAdapter } from "../../../server/src/adapters/cliAdapters";
import { useFlowStore } from "../store/useFlowStore";
import { Chat } from "./Chat";
import { useBuffers } from "./desk";

it("keeps a long Markdown hit while two queued turns drain and follows the pane's next direct send", async () => {
  const root = mkdtempSync(join(tmpdir(), "flow-timeline-queue-"));
  const server = await createFlowServer({ port: 0, dataDir: join(root, "data") });
  const pending: (() => void)[] = [];
  vi.spyOn(MockAgentAdapter.prototype, "runTurn").mockImplementation((_request, _send, signal) =>
    new Promise(resolve => {
      const finish = () => resolve({ outputText: "已完成", exitCode: 0, durationMs: 10 });
      pending.push(finish);
      signal.addEventListener("abort", finish, { once: true });
    }));
  try {
    const repoPath = join(root, "repo");
    mkdirSync(repoPath);
    const { mainWorktree: wt } = await server.executeCommand({ type: "project.import", repoPath });
    const { session } = await server.executeCommand({
      type: "session.create", worktreeId: wt.id, surface: "chat", providerId: "mock",
    });
    const sessionId = session.id;
    server.store.insertSessionMessage({
      id: "long", sessionId, role: "assistant", source: "chat", status: "completed", createdAt: new Date(0).toISOString(),
      content: "段落\n\n".repeat(45) + "Q17 空**队列**\n\n" + "段落\n\n".repeat(45), toolEvents: [],
    });
    await server.executeCommand({ type: "session.send", sessionId, prompt: "等待" });
    const sync = () => useFlowStore.setState({
      snapshot: server.store.getSnapshot(), messagesBySession: { [sessionId]: server.sessions.listMessages(sessionId) },
    });
    useFlowStore.setState({ connected: true, dispatchCommand: server.executeCommand, fetchSessionMessages: async () => {} });
    sync();
    function Fixture() {
      const chat = useFlowStore(state => state.snapshot.agentSessions.find(s => s.id === sessionId)!);
      return createElement(Chat, { chat, wt, focused: true });
    }
    render(createElement(Fixture));
    const log = screen.getByRole("log");
    await waitFor(() => expect(log.querySelector("strong")?.textContent).toBe("队列"));
    const composer = screen.getByRole("textbox", { name: "聊天输入框" }) as HTMLTextAreaElement;
    const submit = async (text: string, name: string) => {
      fireEvent.change(composer, { target: { value: text } });
      fireEvent.click(screen.getByRole("button", { name }));
      await waitFor(() => expect(composer.value).toBe(""));
      act(sync);
    };
    // happy-dom has no layout engine. Model a shrinking queue below the
    // viewport. The Electron check measures the actual DOM in pixels.
    let top = 0;
    Object.defineProperties(log, {
      clientHeight: { get: () => 700 - document.querySelectorAll(".queued-row").length * 40 },
      scrollHeight: { value: 4500 },
      scrollTop: { get: () => top, set: (y: number) => { top = Math.max(0, Math.min(y, 4500 - log.clientHeight)); } },
    });
    const row = log.querySelector<HTMLElement>('[data-message="long"]')!;
    vi.spyOn(row, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, -top, 640, 4000));
    vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 2000 - top, 60, 20));
    act(sync);
    expect(top).toBe(3800);
    log.scrollTop = 1410;
    fireEvent.scroll(log);
    await submit("排队一", "加入待发队列");
    await submit("排队二", "加入待发队列");
    expect(document.querySelectorAll(".queued-row")).toHaveLength(2);
    expect(top).toBe(1410);

    act(() => { window.dispatchEvent(new Event("flow:find")); });
    const input = screen.getByPlaceholderText("在聊天中查找") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Q17" } });
    expect(top).toBe(1700);
    const complete = async () => {
      await waitFor(() => expect(pending).toHaveLength(1), { timeout: 5000 });
      const settled = server.sessions.waitForTurnIdle(sessionId);
      pending.shift()!();
      await settled;
      act(sync);
    };
    for (const remaining of [1, 0]) {
      await complete();
      expect(document.querySelectorAll(".queued-row")).toHaveLength(remaining);
      expect(document.activeElement).toBe(input);
      expect(input.value).toBe("Q17");
      expect(screen.getByText("1/1")).toBeTruthy();
      expect(screen.getByText(/条新消息 · 回到最新/)).toBeTruthy();
      expect(top).toBe(1700);
    }
    fireEvent.click(screen.getByRole("button", { name: "回到底部" }));
    expect(top).toBe(3800);
    expect(document.activeElement).toBe(input);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(top).toBe(1660);
    composer.focus();
    act(() => { window.dispatchEvent(new Event("flow:find")); });
    expect(document.activeElement).toBe(input);
    expect(input.selectionEnd! - input.selectionStart!).toBe(3);
    fireEvent.keyDown(input, { key: "Escape" });
    expect(document.activeElement).toBe(composer);
    await complete();
    expect(top).toBe(1660);
    act(() => useFlowStore.setState({ dispatchCommand: async () => { throw new Error("发送失败"); } }));
    fireEvent.change(composer, { target: { value: "保留草稿" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(useFlowStore.getState().lastError).toBe("发送失败"));
    expect(composer.value).toBe("保留草稿");
    expect(top).toBe(1660);
    act(() => useFlowStore.setState({ dispatchCommand: server.executeCommand }));
    await submit("本窗格发送", "发送");
    expect(top).toBe(3800);
    expect(screen.queryByText(/条新消息 · 回到最新/)).toBeNull();
    expect(server.sessions.listMessages(sessionId).filter(m => m.role === "user").map(m => m.content))
      .toEqual(["等待", "排队一", "排队二", "本窗格发送"]);

    // Sending a specific paused item is a local action, unlike auto-drain.
    await submit("手动送达", "加入待发队列");
    fireEvent.click(screen.getByRole("button", { name: "暂停队列" }));
    const current = () => server.store.getSnapshot().agentSessions.find(s => s.id === sessionId)!;
    await waitFor(() => expect(current().queue?.paused).toBe(true));
    await complete();
    log.scrollTop = 1234;
    fireEvent.scroll(log);
    fireEvent.click(screen.getByRole("button", { name: "立即发送" }));
    await waitFor(() => expect(current().queue?.items.length ?? 0).toBe(0));
    act(sync);
    await waitFor(() => expect(top).toBe(3800));
    expect(server.sessions.listMessages(sessionId).findLast(m => m.role === "user")?.content).toBe("手动送达");
  } finally {
    cleanup();
    useFlowStore.setState(useFlowStore.getInitialState(), true);
    useBuffers.setState(useBuffers.getInitialState(), true);
    await server.close();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  }
});
