// @vitest-environment happy-dom
import { createElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { type AgentCliHealth, type AgentSessionRecord, type FlowCommand, type SessionMessageRecord } from "@flow/shared";
import { useFlowStore, type FlowUiState } from "../store/useFlowStore";
import { useBuffers } from "./desk";
import { RewindDialog } from "./Chat";
import { ChatForks, ForkAction, ForkOrigin } from "./ChatFork";

const message: SessionMessageRecord = {
  id: "question", role: "user", sessionId: "chat", source: "chat", status: "completed",
  content: "原问题", toolEvents: [], createdAt: new Date().toISOString(),
};
const session: AgentSessionRecord = {
  id: "chat", worktreeId: "worktree", projectId: "proj", providerId: "gemini", status: "idle", title: "原聊天",
  createdAt: message.createdAt, updatedAt: message.createdAt, surface: "chat", policy: "ask",
};

afterEach(() => {
  cleanup();
  useFlowStore.setState(useFlowStore.getInitialState(), true);
  useBuffers.setState(useBuffers.getInitialState(), true);
});

function dialog(conflict?: string, fail = false) {
  const close = vi.fn();
  const image = { mime: "image/png", name: "test.png", base64: "AAAA" };
  const dispatch = vi.fn(async (cmd: FlowCommand) => {
    if (cmd.type === "session.rewind.preview") return { revision: "v", context: "history", files: ["a.txt"], conflict };
    if (cmd.type === "session.images") return { images: [image] };
    if (fail) throw new Error("文件存在冲突");
    return { session, restoredFiles: 1 };
  });
  useFlowStore.setState({ dispatchCommand: dispatch as FlowUiState["dispatchCommand"], fetchSessionMessages: vi.fn() });
  render(createElement(RewindDialog, { message: { ...message, imageCount: 1 }, worktreeId: "worktree", close }));
  return { close, dispatch, image };
}

it("defaults to chat only, previews affected paths, and restores the original text and images after success", async () => {
  useBuffers.getState().setPrompt("chat", { text: "已有草稿", attachments: [] });
  const { close, dispatch, image } = dialog();
  await screen.findByText("a.txt");
  expect((screen.getByLabelText("仅回退对话") as HTMLInputElement).checked).toBe(true);
  fireEvent.click(screen.getByLabelText("回退对话并还原文件变更"));
  fireEvent.click(screen.getByRole("button", { name: "确认回退" }));
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(dispatch.mock.calls.map(([c]) => c.type)).toEqual(["session.rewind.preview", "session.images", "session.rewind"]);
  expect(dispatch).toHaveBeenLastCalledWith({ type: "session.rewind", sessionId: "chat", messageId: message.id,
    revision: "v", requestId: expect.any(String), restoreFiles: true });
  expect(useBuffers.getState().prompts.chat).toMatchObject({ text: "已有草稿\n原问题", attachments: [{ image }] });
});

it("shows conflict details, disables disk restore and permits a chat-only rewind", async () => {
  const { close, dispatch } = dialog("文件存在冲突：a.txt");
  expect((await screen.findByRole("alert")).textContent).toContain("a.txt");
  expect((screen.getByLabelText("回退对话并还原文件变更") as HTMLInputElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "确认回退" }));
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ restoreFiles: false }));
});

it("guards unsaved editor changes and never overwrites the draft after a rejected rewind", async () => {
  useBuffers.getState().setFile("worktree:tab", { path: "a.txt", text: "edit", version: "v" });
  const { close } = dialog(undefined, true);
  await screen.findByText(/未保存的编辑/);
  fireEvent.click(screen.getByRole("button", { name: "确认回退" }));
  await screen.findByText("文件存在冲突");
  expect(close).not.toHaveBeenCalled();
  expect(useBuffers.getState().prompts.chat).toBeUndefined();
  expect(useBuffers.getState().files["worktree:tab"].text).toBe("edit");
});

it("requires consent before falling back to a text fork and labels the source jump", async () => {
  const agent: AgentCliHealth = { providerId: "gemini", displayName: "Gemini", installed: true,
    supportsStructuredChat: true, supportsInteractiveCli: true, supportsSessionResume: true };
  const dispatch = vi.fn(async () => ({ session }));
  useFlowStore.setState({ connected: true, dispatchCommand: dispatch as FlowUiState["dispatchCommand"],
    snapshot: { ...useFlowStore.getState().snapshot, installedAgents: [agent], agentSessions: [session] } });
  const reply = { ...message, sessionId: "child", role: "assistant" as const };
  const child = { ...session, id: "child", forkedFrom: {
    sessionId: session.id, inheritedMessageId: message.id, messageId: "old", historyOnly: true,
  } };
  render(createElement(ChatForks, { session: child, children: [
    createElement(ForkAction, { message: reply, key: "fork" }), createElement(ForkOrigin, { message: reply, key: "origin" }),
  ] }));
  expect(screen.getByTitle("打开原会话 · 原聊天")).toBeTruthy();
  expect(screen.getByText(/降级分叉 · 文本上下文/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "从此回答分叉" }));
  expect(dispatch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  expect(dispatch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "从此回答分叉" }));
  fireEvent.click(screen.getByRole("button", { name: "降级分叉" }));
  await waitFor(() => expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "session.fork", historyOnly: true })));
});
