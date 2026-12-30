/// <reference lib="dom.asynciterable" />
// @vitest-environment happy-dom
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { SessionMessageRecord } from "@flow/shared";
import { createFlowServer, type FlowServerHandle } from "../../../../server/src/server";
import * as health from "../../../../server/src/adapters/cliHealth";
import { MockAgentAdapter } from "../../../../server/src/adapters/cliAdapters";
import { exampleProposal } from "../../../../server/src/tickets/ticketData";
import { useFlowStore } from "../../store/useFlowStore";
import { show, splitFromChat, useOverlay } from "../../workbench/actions";
import { useBuffers, useDesk } from "../../workbench/desk";
import { Composer } from "../../workbench/Composer";
import { useDispatchDesk } from "./dispatchDesk";
import { TicketSplitDialog } from "./TicketSplitDialog";

let root: string;
let server: FlowServerHandle;
afterEach(async () => {
  cleanup();
  show(null);
  useFlowStore.setState(useFlowStore.getInitialState(), true);
  useDesk.setState(useDesk.getInitialState(), true);
  useBuffers.setState(useBuffers.getInitialState(), true);
  useDispatchDesk.setState(useDispatchDesk.getInitialState(), true);
  await server?.close();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

function SplitHost() {
  const overlay = useOverlay(s => s.overlay);
  return overlay?.type === "ticketSplit" ? createElement(TicketSplitDialog, overlay) : null;
}

async function setup() {
  root = mkdtempSync(join(tmpdir(), "flow-split-preview-"));
  const repoPath = join(root, "project");
  mkdirSync(repoPath);
  vi.spyOn(health, "detectInstalledAgentClis").mockResolvedValue([{
    providerId: "mock", displayName: "Mock", installed: true, supportsStructuredChat: true,
    supportsInteractiveCli: true, supportsSessionResume: true,
  }]);
  server = await createFlowServer({ dataDir: join(root, "runtime"), port: 0 });
  const { mainWorktree: wt } = await server.executeCommand({ type: "project.import", repoPath });
  const { session } = await server.executeCommand({ type: "session.create", providerId: "mock", worktreeId: wt.id });
  const turn = vi.spyOn(MockAgentAdapter.prototype, "runTurn").mockResolvedValue({
    outputText: JSON.stringify(exampleProposal("离线草稿")), exitCode: 0, durationMs: 1,
  });
  const dispatch = vi.fn(server.executeCommand);
  const fetchSessionMessages = vi.fn(async () => {
    useFlowStore.setState({ messagesBySession: { [session.id]: server.sessions.listMessages(session.id) } });
  });
  useFlowStore.setState({ connected: true, snapshot: server.store.getSnapshot(), selectedWorktreeId: wt.id,
    dispatchCommand: dispatch, fetchSessionMessages, refreshDiff: vi.fn(async () => {}) });
  const insert = (role: SessionMessageRecord["role"], content: string) => server.store.insertSessionMessage({
    id: randomUUID(), role, content, sessionId: session.id, createdAt: new Date().toISOString(),
    source: "chat", status: "completed", toolEvents: [],
  });
  const draft = { text: "DRAFT-831", attachments: [{ name: "不发送.txt", text: "ATTACHMENT-831" }] };
  useBuffers.getState().setPrompt(session.id, draft);
  render(createElement(SplitHost));
  return { wt, session, insert, draft, turn, dispatch, fetchSessionMessages, open: () => act(() => splitFromChat(wt, session)) };
}

const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const optIn = () => screen.getByLabelText("带入未发送文字") as HTMLInputElement;
const range = (value: string) => fireEvent.change(screen.getByLabelText("已发上下文"), { target: { value } });
const supplement = () => screen.getByLabelText("需求说明") as HTMLTextAreaElement;

it("opens silently, previews and sends just the confirmed range once, and keeps chat and dispatch drafts separate", async () => {
  const { insert, session, open, draft, turn, dispatch, fetchSessionMessages } = await setup();
  for (let i = 0; i < 2; i++) {
    open();
    expect(button("生成草稿").disabled).toBe(true);
    fireEvent.click(button("关闭"));
  }
  insert("system", "SYSTEM-831");
  insert("user", "第一轮需求");
  insert("assistant", "第一轮回答");
  insert("user", "第二轮需求");
  insert("assistant", "第二轮回答");
  open();
  await act(fetchSessionMessages);
  expect(screen.getByText(/4 \/ 4 条 · 未截断/)).toBeTruthy();
  fireEvent.click(button("关闭"));
  open();
  expect(dispatch).not.toHaveBeenCalled();
  expect(turn).not.toHaveBeenCalled();
  expect(optIn().checked).toBe(false);
  expect(supplement().value).toBe("");
  range("lastTurn");
  expect(screen.getByLabelText("将发送的对话正文").textContent).toBe("user: 第二轮需求\nassistant: 第二轮回答");
  const generate = button("生成草稿");
  fireEvent.click(generate);
  fireEvent.click(generate);
  await screen.findByDisplayValue("离线草稿");
  expect(turn).toHaveBeenCalledOnce();
  expect(dispatch).toHaveBeenCalledOnce();
  expect(JSON.stringify([dispatch.mock.calls, turn.mock.calls])).not.toMatch(/DRAFT-831|ATTACHMENT-831|SYSTEM-831|第一轮/);
  expect(turn.mock.calls[0][0]).toMatchObject({ providerId: "mock", policy: "plan_readonly" });
  expect(turn.mock.calls[0][0].prompt).toContain("第二轮回答");
  expect(server.store.getSnapshot().teamTickets).toHaveLength(0);
  range("requests");
  fireEvent.click(optIn());
  fireEvent.click(button("重新拆单"));
  await screen.findByRole("button", { name: "重新拆单" });
  expect(turn).toHaveBeenCalledTimes(2);
  const second = turn.mock.calls[1][0].prompt;
  expect(second).toContain("第一轮需求");
  expect(second).toContain("第二轮需求");
  expect(second).toContain("DRAFT-831");
  expect(second).not.toMatch(/回答|ATTACHMENT-831/);
  fireEvent.click(button("转为分派草稿"));
  const source = useDispatchDesk.getState().drafts[0].splitSource!;
  expect(JSON.stringify(source)).not.toContain("DRAFT-831");
  act(() => show(source));
  expect(optIn().checked).toBe(false);
  expect(screen.getByDisplayValue("离线草稿")).toBeTruthy();
  expect(useBuffers.getState().prompts[session.id]).toBe(draft);
  expect(dispatch).toHaveBeenCalledTimes(2);
});

it("rejects a stale preview before calling the adapter and never restores truncated text via the topic", async () => {
  const { insert, open, turn, fetchSessionMessages } = await setup();
  insert("user", "OMITTED-" + "长".repeat(25_000));
  await fetchSessionMessages();
  open();
  expect(screen.getByText(/已截断/)).toBeTruthy();
  expect(screen.getByLabelText("将发送的对话正文").textContent).toHaveLength(24_000);
  insert("assistant", "晚到的回答");
  fireEvent.click(button("生成草稿"));
  expect((await screen.findByRole("alert")).textContent).toContain("对话内容已变化");
  expect(turn).not.toHaveBeenCalled();
  fireEvent.click(button("生成草稿"));
  await screen.findByDisplayValue("离线草稿");
  expect(turn.mock.calls[0][0].prompt).toContain("晚到的回答");
  expect(turn.mock.calls[0][0].prompt).not.toContain("OMITTED");
  range("none");
  fireEvent.change(supplement(), { target: { value: "独立需求" } });
  turn.mockRejectedValueOnce(new Error("离线错误"));
  fireEvent.click(button("重新拆单"));
  expect((await screen.findByRole("alert")).textContent).toContain("离线错误");
  expect(screen.getByDisplayValue("离线草稿")).toBeTruthy();
  expect(turn.mock.calls[1][0].prompt).toContain("独立需求");
  expect(turn.mock.calls[1][0].prompt).not.toMatch(/长|回答|DRAFT-831/);
});

it("requires opt-in for a new chat and keeps the explicit brief from other entry points", async () => {
  const { wt, draft, turn, dispatch } = await setup();
  const tab = { ...useDesk.getState().createDraft(useFlowStore.getState().snapshot), providerId: "mock" as const };
  useBuffers.getState().setPrompt(tab.id, draft);
  act(() => splitFromChat(wt, tab));
  expect(button("生成草稿").disabled).toBe(true);
  fireEvent.click(optIn());
  expect(button("生成草稿").disabled).toBe(false);
  fireEvent.click(button("关闭"));
  act(() => show({ type: "ticketSplit", wt, initialPrompt: "分派目标", providerId: "mock" }));
  expect(screen.queryByLabelText("带入未发送文字")).toBeNull();
  expect(supplement().value).toBe("分派目标");
  expect(dispatch).not.toHaveBeenCalled();
  fireEvent.click(button("生成草稿"));
  await screen.findByDisplayValue("离线草稿");
  expect(turn.mock.calls[0][0].prompt).toContain("分派目标");
  expect(JSON.stringify(turn.mock.calls)).not.toContain("DRAFT-831");
  expect(useBuffers.getState().prompts[tab.id]).toBe(draft);
});

it("opens /split as a preview without submitting or rewriting the chat buffer", async () => {
  const { wt, session, dispatch, turn } = await setup();
  const original = { text: "/split  DRAFT-831  ", attachments: [] };
  useBuffers.getState().setPrompt(session.id, original);
  render(createElement(Composer, { wt, chat: session, focused: true }));
  fireEvent.keyDown(screen.getByLabelText("聊天输入框"), { key: "Enter", ctrlKey: true });
  expect(optIn().checked).toBe(false);
  expect(supplement().value).toBe("");
  expect(button("生成草稿").disabled).toBe(true);
  expect(dispatch).not.toHaveBeenCalled();
  fireEvent.click(optIn());
  fireEvent.click(button("生成草稿"));
  await screen.findByDisplayValue("离线草稿");
  expect(turn.mock.calls[0][0].prompt).toContain("DRAFT-831");
  expect(turn.mock.calls[0][0].prompt).not.toContain("/split");
  expect(useBuffers.getState().prompts[session.id]).toBe(original);
});
