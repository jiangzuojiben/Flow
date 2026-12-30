// @vitest-environment happy-dom
import { createElement, useRef } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppStateSnapshot, SessionMessageRecord } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { useOverlay } from "./actions";
import { useBuffers, useDesk } from "./desk";
import { messageOrigin } from "./messageOrigin";
import { SelectionReply } from "./SelectionReply";
import { useShortcuts } from "./shortcuts";
import * as side from "./sideQuestion";
import { emptyLayout, openTab } from "./tabs";

const session = { id: "source", worktreeId: "work", projectId: "project", surface: "chat", providerId: "mock" };
const anchor: SessionMessageRecord = {
  sessionId: session.id, id: "one", source: "chat", role: "assistant", createdAt: "2026-12-01", status: "completed",
  content: "回答 **样本17** 还有样本18", toolEvents: [],
};
const fresh = (): side.SideThread => ({
  server: useFlowStore.getState().serverUrl, scope: "excerpt", turns: [], draft: "第一问", choice: { providerId: "mock" },
  quote: { text: "样本17", author: "Flow Mock", messageId: anchor.id, origin: messageOrigin(session, "session", anchor, "样本17") },
});
const dispatch = vi.fn();
const button = (name: string) => screen.getByRole("button", { name });
const field = () => screen.getByRole("textbox", { name: "只读追问" }) as HTMLTextAreaElement;
const change = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } });
const send = () => fireEvent.keyDown(field(), { key: "Enter" });

function Host({ id = session.id }: { id?: string }) {
  useShortcuts();
  const timeline = useRef<HTMLDivElement>(null);
  const messages = useFlowStore(s => s.messagesBySession[id]);
  return createElement("div", { className: "chat" },
    createElement("div", { ref: timeline, className: "timeline" },
      createElement("article", { "data-message": anchor.id }, createElement("div", { className: "message-body" },
        "回答 ", createElement("strong", null, "样本17"), " 还有", createElement("em", null, "样本18")))),
    createElement(SelectionReply, { key: id, timeline, messages }),
    createElement("div", { className: "composer" }, createElement("textarea", { "aria-label": "主输入" })));
}

beforeEach(() => {
  const snapshot = {
    ...useFlowStore.getInitialState().snapshot,
    worktrees: [{ id: "work", projectId: "project" }],
    agentSessions: [session, { ...session, id: "other" }],
    installedAgents: ["mock", "codex"].map(providerId => ({ providerId, displayName: providerId, installed: true, supportsStructuredChat: true })),
  } as AppStateSnapshot;
  dispatch.mockReset();
  useFlowStore.setState({ snapshot, socketSnapshot: snapshot, selectedWorktreeId: "work", connected: true, dispatchCommand: dispatch,
    messagesBySession: { source: [anchor], other: [{ ...anchor, sessionId: "other" }] } });
  useDesk.setState({ layouts: { work: openTab(emptyLayout(), { kind: "session", id: session.id }) } });
  useBuffers.getState().setPrompt(session.id, { text: "主草稿绝不外发", attachments: [{ name: "private", text: "附件正文" }] });
});
afterEach(() => {
  cleanup();
  window.getSelection()?.removeAllRanges();
  window.dispatchEvent(new Event("pagehide"));
  vi.useRealTimers();
  vi.restoreAllMocks();
  useFlowStore.setState(useFlowStore.getInitialState(), true);
  useBuffers.setState(useBuffers.getInitialState(), true);
  useDesk.setState(useDesk.getInitialState(), true);
  useOverlay.setState({ overlay: null });
});

it("never retries with implicit history if the running service predates explicit scopes", async () => {
  const fetch = vi.fn(async (_url: string, _options: RequestInit) => new Response(null, { status: 404 }));
  vi.stubGlobal("fetch", fetch);
  try {
    const scope = side.sideContext(fresh());
    const { dispatchCommand } = useFlowStore.getInitialState();
    const { serverUrl } = useFlowStore.getState();
    await expect(side.askSideQuestion(serverUrl, { type: "session.sideQuestion", ...scope, question: "请核对" },
      new AbortController().signal, vi.fn())).rejects.toThrow("无法确认发送范围");
    await expect(dispatchCommand({ type: "session.promoteSideQuestion", ...scope })).rejects.toThrow("无法确认发送范围");
    await expect(dispatchCommand({ type: "ticket.split.propose", worktreeId: "work", projectId: "project", sessionId: "source",
      context: { scope: "none", text: "" }, prompt: "仅补充说明" })).rejects.toThrow("无法确认发送范围");
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(Array(3).fill(serverUrl + "/api/command/scoped"));
    expect(JSON.stringify(fetch.mock.calls)).not.toMatch(/样本18|主草稿|附件正文/);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("opens the Chinese selection menu, keeps both shortcuts and restores only an identical selection", () => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, 450));
  vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(22, 80, 90, 20));
  const ask = vi.spyOn(side, "askSideQuestion");
  render(createElement(Host));
  const select = (text: string) => act(() => {
    const selection = window.getSelection()!;
    const range = document.createRange();
    range.selectNodeContents(screen.getByText(text, { selector: ".message-body > *" }));
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  });
  select("样本17");
  expect(button("引用").dataset.action).toBe("quote");
  expect(button("只读追问").dataset.action).toBe("sideQuestion");
  expect(button("交接选段")).toBeTruthy();
  fireEvent.keyDown(document.body, { key: "l", code: "KeyL", ctrlKey: true });
  expect(useBuffers.getState().prompts.source).toMatchObject({ text: "主草稿绝不外发",
    attachments: [{ name: "private" }], quotes: [{ text: "样本17", origin: fresh().quote.origin }] });
  expect(document.activeElement).toBe(screen.getByLabelText("主输入"));
  select("样本17");
  fireEvent.keyDown(document.body, { key: "e", code: "KeyE", ctrlKey: true });
  expect(document.activeElement).toBe(field());
  expect((screen.getByLabelText("追问范围") as HTMLSelectElement).value).toBe("excerpt");
  change("只读追问", "仅问第一处");
  fireEvent.click(button("收起追问"));
  select("样本18");
  fireEvent.click(button("只读追问"));
  expect(field().value).toBe("");
  change("只读追问", "仅问第二处");
  fireEvent.click(button("收起追问"));
  expect(screen.getByLabelText("其他暂存追问")).toBeTruthy();
  select("样本17");
  fireEvent.click(button("只读追问"));
  expect(field().value).toBe("仅问第一处");
  fireEvent.click(button("丢弃追问"));
  expect(side.useSideQuestions.getState().saved.map(s => s.thread.draft)).toEqual(["仅问第二处"]);
  select("样本17");
  fireEvent.click(button("交接选段"));
  expect(useOverlay.getState().overlay).toMatchObject({ type: "handoff", source: { selection: "样本17", origin: fresh().quote.origin } });
  expect(ask).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
});

it("restores the completed answer, recipient and exact unsent second question only in its source tab", async () => {
  const ask = vi.spyOn(side, "askSideQuestion").mockResolvedValueOnce("仅选段的回答").mockResolvedValueOnce("第二答");
  side.parkSideQuestion(fresh());
  const host = render(createElement(Host));
  fireEvent.click(button("恢复只读追问"));
  send();
  await screen.findByText("仅选段的回答");
  change("只读追问模型", "temporary-model");
  change("只读追问", "  第二问\n还有一行 ");
  host.rerender(createElement(Host, { id: "other" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByLabelText("恢复只读追问")).toBeNull();
  host.rerender(createElement(Host));
  fireEvent.click(button("恢复只读追问"));
  expect(screen.getByText("仅选段的回答")).toBeTruthy();
  expect(field().value).toBe("  第二问\n还有一行 ");
  expect((screen.getByLabelText("只读追问模型") as HTMLInputElement).value).toBe("temporary-model");
  expect(ask).toHaveBeenCalledOnce();
  expect(JSON.stringify([localStorage, sessionStorage, useBuffers.getState().prompts])).not.toMatch(/第二问|仅选段的回答/);
  send();
  await screen.findByText("第二答");
  expect(ask.mock.calls[1][1]).toMatchObject({ scope: "excerpt", excerpt: "样本17", question: "第二问\n还有一行",
    history: [{ question: "第一问", answer: "仅选段的回答", scope: "excerpt" }] });
  expect(JSON.stringify(ask.mock.calls)).not.toMatch(/样本18|主草稿|附件正文/);
  fireEvent.keyDown(field(), { key: "Escape" });
  expect(document.activeElement).toBe(screen.getByLabelText("主输入"));
  fireEvent.click(button("恢复只读追问"));
  fireEvent.click(button("丢弃追问"));
  expect(screen.queryByLabelText("恢复只读追问")).toBeNull();
  expect(side.useSideQuestions.getState().saved).toEqual([]);
  expect(dispatch).not.toHaveBeenCalled();
});

it("keeps wider answers out of a narrower scope, a different provider and the promotion command", async () => {
  const ask = vi.spyOn(side, "askSideQuestion").mockResolvedValueOnce("历史里有样本18").mockResolvedValueOnce("独立回答");
  side.parkSideQuestion(fresh());
  render(createElement(Host));
  fireEvent.click(button("恢复只读追问"));
  change("追问范围", "history");
  send();
  await screen.findByText("历史里有样本18");
  expect(ask.mock.calls[0][1].scope).toBe("history");
  change("追问范围", "excerpt");
  expect(screen.queryByText("历史里有样本18")).toBeNull();
  expect((button("升级为新聊天") as HTMLButtonElement).disabled).toBe(true);
  change("追问范围", "history");
  change("只读追问模型", "another-model");
  expect((screen.getByLabelText("追问范围") as HTMLSelectElement).value).toBe("excerpt");
  expect(screen.queryByText("历史里有样本18")).toBeNull();
  expect(ask).toHaveBeenCalledOnce();
  change("追问范围", "history");
  change("只读追问智能体", "codex");
  expect((screen.getByLabelText("追问范围") as HTMLSelectElement).value).toBe("excerpt");
  expect(screen.queryByText("历史里有样本18")).toBeNull();
  change("只读追问", "换个角度");
  send();
  await screen.findByText("独立回答");
  expect(ask.mock.calls[1][1]).toMatchObject({ providerId: "codex", scope: "excerpt", history: [] });
  change("只读追问", "暂不发送");
  dispatch.mockResolvedValue({ session: { ...session, id: "child" } });
  fireEvent.click(button("升级为新聊天"));
  await waitFor(() => expect(useBuffers.getState().prompts.child?.text).toBe("暂不发送"));
  expect(dispatch).toHaveBeenCalledOnce();
  expect(dispatch.mock.calls[0][0]).toMatchObject({ type: "session.promoteSideQuestion", scope: "excerpt", providerId: "codex",
    history: [{ question: "换个角度", answer: "独立回答" }] });
  expect(JSON.stringify(dispatch.mock.calls)).not.toMatch(/样本18|主草稿|附件正文|暂不发送/);
  expect(useBuffers.getState().prompts.source.text).toBe("主草稿绝不外发");
  expect(side.useSideQuestions.getState().saved[0].thread.turns.map(t => t.answer)).toEqual(["历史里有样本18"]);
});

it("cancels an in-flight request when leaving, ignores late text and never silently resubmits", async () => {
  let finish!: (answer: string) => void;
  const ask = vi.spyOn(side, "askSideQuestion").mockImplementationOnce(async () => new Promise(resolve => { finish = resolve; }))
    .mockRejectedValueOnce(new Error("读取失败"));
  side.parkSideQuestion(fresh());
  const host = render(createElement(Host));
  fireEvent.click(button("恢复只读追问"));
  fireEvent.keyDown(field(), { key: "Enter", isComposing: true });
  expect(ask).not.toHaveBeenCalled();
  send();
  host.rerender(createElement(Host, { id: "other" }));
  expect(ask.mock.calls[0][2].aborted).toBe(true);
  await act(async () => finish("迟到的回答"));
  host.rerender(createElement(Host));
  fireEvent.click(button("恢复只读追问"));
  expect(field().value).toBe("第一问");
  expect(screen.queryByText("迟到的回答")).toBeNull();
  expect(ask).toHaveBeenCalledOnce();
  send();
  await screen.findByText("读取失败");
  expect(field().value).toBe("第一问");
  act(() => useFlowStore.setState({ messagesBySession: { source: [{ ...anchor, content: "样本17 已被修改" }] } }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(side.useSideQuestions.getState().saved).toEqual([]);
});

it("keys by runtime, project, workspace, session, message and excerpt, and expires parked questions", () => {
  vi.useFakeTimers();
  const thread = fresh();
  const { quote } = thread;
  for (const key of ["projectId", "worktreeId", "conversationId", "messageId", "revision"]) {
    expect(side.sameSelection(thread, { ...thread, quote: { ...quote, origin: { ...quote.origin, [key]: "other" } } })).toBe(false);
  }
  expect(side.sameSelection(thread, { ...thread, server: "other" })).toBe(false);
  expect(side.sameSelection(thread, { ...thread, quote: { ...quote, text: "另一段" } })).toBe(false);
  for (let i = 0; i < 20; i++) side.parkSideQuestion({ ...thread, quote: { ...quote, text: String(i) } });
  expect(side.useSideQuestions.getState().saved).toHaveLength(12);
  vi.advanceTimersByTime(30 * 60_000);
  expect(side.useSideQuestions.getState().saved).toEqual([]);
});

it("drops parked content after a background rewind, even if an identical row later reappears", () => {
  side.parkSideQuestion(fresh());
  useFlowStore.setState({ messagesBySession: { source: [] } });
  useFlowStore.setState({ messagesBySession: { source: [anchor] } });
  expect(side.useSideQuestions.getState().saved).toEqual([]);
  side.parkSideQuestion(fresh());
  useFlowStore.setState({ serverUrl: "other" });
  expect(side.useSideQuestions.getState().saved).toEqual([]);
});
