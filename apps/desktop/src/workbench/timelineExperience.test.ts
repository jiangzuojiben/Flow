// @vitest-environment happy-dom
import { createElement, useState } from "react";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { SessionMessageRecord, SessionToolEvent } from "@flow/shared";
import { Timeline, useChatTimeline } from "./Chat";
import { useMessageTarget } from "./actions";
import { useDesk } from "./desk";
import { emptyLayout } from "./tabs";
import { type TimelineMemory, useTimelineWindow } from "./useTimelineWindow";

const message = (id: string, content: string, sessionId = "chat"): SessionMessageRecord => ({
  id, sessionId, content, role: "user", status: "completed", source: "chat", createdAt: "", toolEvents: [],
});
const field = () => screen.getByPlaceholderText("在聊天中查找") as HTMLInputElement;
const find = (value: string) => fireEvent.change(field(), { target: { value } });
const open = () => act(() => { window.dispatchEvent(new Event("flow:find")); });
const key = (key: string, options = {}) => fireEvent.keyDown(field(), { key, ...options });

function ChatView({ messages, focused = true }: { messages: SessionMessageRecord[]; focused?: boolean }) {
  const [find, setFind] = useState(false);
  return createElement(Timeline, { messages, find, setFind, focused });
}

function shortViewport(log: HTMLElement) {
  Object.defineProperties(log, {
    clientHeight: { value: 500 }, scrollHeight: { value: 500 },
    scrollTop: { get: () => 0, set: () => {} },
  });
}

function captureHighlights() {
  const highlights = new Map<string, Set<Range>>();
  vi.stubGlobal("Highlight", Set);
  vi.stubGlobal("CSS", Object.assign(Object.create(CSS), { highlights }));
  return () => [...highlights.get("chat-hit")!];
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.getSelection()?.removeAllRanges();
  useMessageTarget.setState({ target: undefined });
  useDesk.setState(useDesk.getInitialState(), true);
});

it("keeps the active occurrence, input and focus through queued deliveries, prepends and stream deltas", () => {
  const messages = [message("q", "空队列 空队列 空队列")];
  const tree = () => createElement(ChatView, { messages: [...messages] });
  const view = render(tree());
  shortViewport(screen.getByRole("log"));
  open();
  find("空队列");
  const input = field();
  expect(screen.getByText("1/3")).toBeTruthy();
  key("Enter", { isComposing: true });
  expect(screen.getByText("1/3")).toBeTruthy();
  key("Enter", { shiftKey: true });
  expect(screen.getByText("3/3")).toBeTruthy();
  key("Enter");
  key("Enter");
  expect(screen.getByText("2/3")).toBeTruthy();
  for (const id of ["queued1", "queued2"]) {
    messages.push(message(id, "排队 " + id));
    view.rerender(tree());
    expect(document.activeElement).toBe(input);
    expect(field().value).toBe("空队列");
    expect(screen.getByText("2/3")).toBeTruthy();
  }
  messages.unshift({ ...message("sync", "空队列"), source: "cli_imported" });
  messages.push({ ...message("live", "空队列"), status: "streaming" });
  view.rerender(tree());
  expect(screen.getByText("3/5")).toBeTruthy();
  expect(view.container.querySelector<HTMLElement>(".found")?.dataset.message).toBe("q");
  expect(document.activeElement).toBe(input);
  key("Escape");
  expect(screen.queryByRole("search")).toBeNull();
});

it("moves a single highlight through real Markdown after the lazy renderer replaces the fallback", async () => {
  const ranges = captureHighlights();
  const content = "一 **空队列**\n\n二 空**队列**\n\n三 `空队列`";
  render(createElement(ChatView, { messages: [{ ...message("markdown", content), role: "assistant" }] }));
  const log = screen.getByRole("log");
  shortViewport(log);
  open();
  find("空队列");
  // Keep the search active during the fallback. Synchronize with the real
  // lazy import before checking React's commit, even on a cold worker.
  await act(async () => { await import("./Reply"); });
  await waitFor(() => expect(log.querySelector("code")).toBeTruthy());
  for (const i of [1, 2, 3, 1]) {
    expect(screen.getByText(i + "/3")).toBeTruthy();
    const [mark] = ranges();
    expect(ranges()).toHaveLength(1);
    expect(mark.toString()).toBe("空队列");
    expect(mark.startContainer.parentElement?.closest("p")).toBe(log.querySelectorAll("p")[i - 1]);
    key("Enter");
  }
});

it("updates same-height streamed ranges and removes only the closing pane's highlight", async () => {
  const ranges = captureHighlights();
  const marks = () => ranges().map(mark => [mark.toString(), mark.startOffset]);
  const leftMessages = [message("left", "定位 定位")];
  const left = render(createElement(ChatView, { messages: leftMessages }));
  shortViewport(screen.getByRole("log"));
  open();
  find("定位");
  key("Enter");
  expect(marks()).toEqual([["定位", 3]]);
  left.rerender(createElement(ChatView, { messages: leftMessages, focused: false }));

  const live = (text: string) => createElement(ChatView, { messages: [
    { ...message("right", text, "second"), status: "streaming" as const },
  ] });
  const right = render(live("XQ17"));
  shortViewport(within(right.container).getByRole("log"));
  open();
  const input = within(right.container).getByPlaceholderText("在聊天中查找");
  fireEvent.change(input, { target: { value: "Q17" } });
  expect(marks()).toEqual([["定位", 3], ["Q17", 1]]);
  right.rerender(live("Q17X"));
  await waitFor(() => expect(marks()).toEqual([["定位", 3], ["Q17", 0]]));
  fireEvent.keyDown(input, { key: "Escape" });
  expect(marks()).toEqual([["定位", 3]]);
  left.unmount();
  expect(marks()).toEqual([]);
});

it("keeps a clamped last hit stable and only remounts an offscreen hit on navigation", () => {
  const messages = Array.from({ length: 1000 }, (_, i) => message(String(i), i % 500 === 499 ? "Q17" : "段落"));
  const tree = () => createElement(ChatView, { messages: [...messages] });
  const view = render(tree());
  const log = screen.getByRole("log");
  let top = 0;
  Object.defineProperties(log, {
    clientHeight: { value: 500 }, scrollHeight: { get: () => messages.length * 92 },
    scrollTop: { get: () => top, set: (y: number) => { top = Math.max(0, Math.min(y, log.scrollHeight - 500)); } },
  });
  vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(function(this: Range) {
    const id = this.startContainer.parentElement!.closest<HTMLElement>("[data-message]")!.dataset.message;
    return new DOMRect(0, Number(id) * 92 + 24 - top, 60, 20);
  });
  const hit = () => log.querySelector<HTMLElement>(".found")?.dataset.message;
  open();
  find("Q17");
  expect(hit()).toBe("499");
  expect(top).toBe(499 * 92 + 24 - 240);
  key("Enter");
  expect(hit()).toBe("999");
  expect(top).toBe(1000 * 92 - 500);
  messages.push(...Array.from({ length: 5 }, (_, i) => message(String(1000 + i), "待发")));
  view.rerender(tree());
  expect(top).toBe(1000 * 92 - 500);
  expect(screen.getByText("5 条新消息 · 回到最新")).toBeTruthy();
  log.scrollTop = 100;
  fireEvent.scroll(log);
  expect(hit()).toBeUndefined();
  messages.push(message("1005", "Q17"));
  view.rerender(tree());
  expect(screen.getByText("2/3")).toBeTruthy();
  expect(top).toBe(100);
  key("Enter", { shiftKey: true });
  expect(hit()).toBe("499");
  expect(log.querySelectorAll("[data-message]").length).toBeLessThan(32);
  const reading = top;
  messages[499] = message("499", "同步后已替换");
  view.rerender(tree());
  expect(top).toBe(reading);
  expect(screen.getByText("0/2")).toBeTruthy();
  key("Enter");
  expect(hit()).toBe("999");
});

it("temporarily opens a nested preview, retains previously open details and jumps to the first failure", async () => {
  const ranges = captureHighlights();
  const tools: SessionToolEvent[] = Array.from({ length: 6 }, (_, i) => ({
    id: "t" + i, name: "shell", summary: "run-step-" + i, status: i === 1 || i === 3 ? "error" : "done",
    outputPreview: i === 1 ? "QFAIL-709 QFAIL-709" : "saved " + i,
  }));
  const tree = () => createElement(ChatView, { messages: [{ ...message("m", ""), toolEvents: [...tools] }] });
  const view = render(tree());
  shortViewport(screen.getByRole("log"));
  const details = (selector: string) => view.container.querySelector<HTMLDetailsElement>(selector)!;
  const earlier = () => details(".earlier-tools");
  const tool = (i: number) => details('[data-tool-id="t' + i + '"]');
  tool(5).open = true;
  fireEvent(tool(5), new Event("toggle"));
  open();
  find("qfail-709");
  expect(screen.getByText("1/2")).toBeTruthy();
  expect(earlier().open && tool(1).open).toBe(true);
  expect(tool(1).dataset.toolHit).toBe("output");
  expect(ranges()[0].startContainer.parentElement).toBe(tool(1).querySelector("pre"));
  expect(ranges()[0].startOffset).toBe(0);
  key("Enter");
  expect(screen.getByText("2/2")).toBeTruthy();
  expect(ranges()[0].startOffset).toBe(10);
  tools[1] = { ...tools[1], status: "running" };
  view.rerender(tree());
  expect(earlier().open).toBe(false);
  expect(tool(1).open).toBe(true);
  expect(screen.getByText("2/2")).toBeTruthy();
  await waitFor(() => expect(ranges()[0].startContainer.parentElement).toBe(tool(1).querySelector("pre")));
  tools[1] = { ...tools[1], status: "error", outputPreview: "新输出 QFAIL-709" };
  view.rerender(tree());
  expect(screen.getByText("1/1")).toBeTruthy();
  find("run-step-2");
  expect(tool(2).dataset.toolHit).toBe("summary");
  expect(ranges()[0].toString()).toBe("run-step-2");
  expect(ranges()[0].startContainer.parentElement?.closest("summary")).toBe(tool(2).querySelector("summary"));
  expect(tool(1).open).toBe(false);
  expect(earlier().open).toBe(true);
  key("Escape");
  expect(earlier().open).toBe(false);
  expect(tool(5).open).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: /2 个失败/ }));
  expect(earlier().open && tool(1).open).toBe(true);
  expect(tool(3).open).toBe(false);
  await waitFor(() => expect(document.activeElement).toBe(tool(1).querySelector("summary")));
  fireEvent(earlier(), new Event("toggle"));
  fireEvent(tool(1), new Event("toggle"));
  open();
  find("QFAIL-709");
  key("Escape");
  expect(earlier().open && tool(1).open && tool(5).open).toBe(true);
});

it("keeps selected text nodes mounted when sync prepends more than a full window", () => {
  const rows = Array.from({ length: 100 }, (_, i) => message(String(i), "段落 " + i));
  const tree = () => createElement(ChatView, { messages: [...rows] });
  const view = render(tree());
  const log = screen.getByRole("log");
  let top = 0;
  Object.defineProperties(log, {
    clientHeight: { value: 500 }, scrollHeight: { get: () => rows.length * 92 },
    scrollTop: { get: () => top, set: (value: number) => { top = Math.min(value, log.scrollHeight - 500); } },
  });
  view.rerender(tree());
  log.scrollTop = 80 * 92;
  fireEvent.scroll(log);
  const selected = screen.getByText("段落 82");
  window.getSelection()!.selectAllChildren(selected);
  act(() => { document.dispatchEvent(new Event("selectionchange")); });
  rows.unshift(...Array.from({ length: 50 }, (_, i) => message("older" + i, "更早 " + i)));
  view.rerender(tree());
  expect(top).toBe(130 * 92);
  expect(screen.getByText("段落 82") === selected).toBe(true);
  expect(window.getSelection()?.toString()).toBe("段落 82");
  expect(screen.queryByText("有新消息")).toBeNull();
});

it("claims a global message target only in the focused pane, preferring its body over tools", () => {
  const messages = [message("earlier", "正文 正文"), { ...message("match", "正文"), toolEvents: [
    { id: "a", name: "shell", summary: "正文", status: "done" as const },
  ] }];
  const other = render(createElement(ChatView, { messages, focused: false }));
  const active = render(createElement("div", { className: "chat" },
    createElement(ChatView, { messages }),
    createElement("div", { className: "composer" }, createElement("textarea"))));
  active.container.querySelector("textarea")!.focus();
  act(() => useMessageTarget.setState({ target: { conversationId: "chat", messageId: "match", query: "正文" } }));
  expect(within(other.container).queryByRole("search")).toBeNull();
  expect(within(active.container).getByText("4/4")).toBeTruthy();
  expect(active.container.querySelector<HTMLElement>(".found")?.dataset.findPart).toBe("body");
  expect(useMessageTarget.getState().target).toBeUndefined();
  key("Escape");
  expect(document.activeElement).toBe(within(active.container).getByRole("log"));
});

it("restores the tab's search without sharing it with another pane or conversation", () => {
  function Tab({ id }: { id: string }) {
    const state = useChatTimeline("tree", id);
    return createElement(Timeline, { ...state, focused: true, messages: [message("m", "词 词", id)] });
  }
  const show = (pane: string, id: string) => {
    useDesk.setState({ layouts: { tree: { ...emptyLayout(),
      groups: [{ paneId: pane, active: id, tabs: [{ kind: "session", id }] }] } } });
    return render(createElement(Tab, { id }));
  };
  const left = show("left", "first");
  open();
  find("词");
  key("Enter");
  left.unmount();
  const right = show("right", "first");
  expect(screen.queryByRole("search")).toBeNull();
  right.unmount();
  const second = show("left", "second");
  expect(screen.queryByRole("search")).toBeNull();
  second.unmount();
  show("left", "first");
  expect(field().value).toBe("词");
  expect(screen.getByText("2/2")).toBeTruthy();
});

it("preserves the offset into a tall reply while tools above it resize and history grows", () => {
  const view = document.createElement("div");
  const list = view.appendChild(document.createElement("div"));
  list.className = "conversation";
  const row = list.appendChild(document.createElement("article"));
  row.dataset.message = "long";
  const body = row.appendChild(document.createElement("div"));
  body.className = "message-body";
  let top = 0, tools = 200;
  const rows = [{ id: "long" }];
  Object.defineProperties(view, {
    clientHeight: { value: 500 }, scrollHeight: { get: () => 4000 + tools + (rows.length - 1) * 92 },
    scrollTop: { get: () => top, set: (value: number) => { top = Math.min(value, view.scrollHeight - 500); } },
  });
  row.getBoundingClientRect = () => new DOMRect(0, -top, 600, 4000 + tools);
  body.getBoundingClientRect = () => new DOMRect(0, tools - top, 600, 4000);
  const memory: TimelineMemory = { expanded: new Set(), imageHeights: new Map() };
  const { result, rerender } = renderHook(() => useTimelineWindow({ current: view }, [...rows], memory, false, undefined));
  act(() => { view.scrollTop = 1400; result.current.onScroll(); });
  const before = body.getBoundingClientRect().top;
  for (tools of [124, 358]) {
    rows.push({ id: "delivered" + tools });
    rerender();
    expect(body.getBoundingClientRect().top).toBe(before);
    expect(result.current.unread).toBe(true);
  }
});

it("keeps scroll and selection intent separate from a successful send in this pane", () => {
  const view = document.createElement("div");
  const list = view.appendChild(document.createElement("div"));
  list.textContent = "选中的段落";
  document.body.append(view);
  let top = 0;
  const rows = Array.from({ length: 1000 }, (_, i) => ({ id: String(i) }));
  Object.defineProperties(view, {
    clientHeight: { value: 460 }, scrollHeight: { get: () => rows.length * 92 },
    scrollTop: { get: () => top, set: (value: number) => { top = Math.min(value, view.scrollHeight - 460); } },
  });
  const memory: TimelineMemory = { expanded: new Set(), imageHeights: new Map() };
  const { result, rerender } = renderHook(() => useTimelineWindow({ current: view }, [...rows], memory, false, undefined));
  expect(top).toBe(995 * 92);
  const delivered = result.current.beginSend();
  act(() => { view.scrollTop = 1720; result.current.onScroll(); });
  rows.push({ id: "queued" });
  rerender();
  act(delivered);
  expect(top).toBe(1720);
  expect(result.current.unread).toBe(true);
  expect(result.current.end - result.current.first).toBeLessThan(32);
  act(result.current.scrollToEnd);
  // The delivery can reach the store before its command promise resolves.
  const confirm = result.current.beginSend();
  rows.push({ id: "sent" });
  rerender();
  act(confirm);
  expect(top).toBe(997 * 92);
  expect(result.current.jump).toBe(false);
  const late = result.current.beginSend();
  view.scrollTop = 1830;
  act(late); // receipt beats the browser's delayed scroll event
  expect(top).toBe(1830);
  expect(result.current.jump).toBe(true);
  expect(result.current.unread).toBe(false);
  act(result.current.scrollToEnd);
  window.getSelection()!.selectAllChildren(list);
  act(() => { document.dispatchEvent(new Event("selectionchange")); });
  rows.push({ id: "another" });
  rerender();
  expect(top).toBe(997 * 92);
  expect(window.getSelection()?.toString()).toBe("选中的段落");
  expect(result.current.unread).toBe(true);
  view.remove();
});
