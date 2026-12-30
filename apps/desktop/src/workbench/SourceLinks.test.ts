// @vitest-environment happy-dom
import { createElement, useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { formatReply, type AgentSessionRecord, type AppStateSnapshot, type SessionMessageRecord, type TeamRoomMessageRecord } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { selected, useMessageTarget, useOverlay } from "./actions";
import { Timeline } from "./Chat";
import { updatePrompt, useBuffers, useDesk } from "./desk";
import HandoffDialog from "./HandoffDialog";
import { messageOrigin } from "./messageOrigin";
import { QuotePreview } from "./SelectionReply";
import { parkSideQuestion, useSideQuestions } from "./sideQuestion";
import { emptyLayout, openTab, splitTab, type DraftTab } from "./tabs";

const session: AgentSessionRecord = {
  id: "original-id", providerId: "mock", projectId: "project", worktreeId: "work-id", surface: "chat", status: "idle",
  title: "原会话", policy: "plan_readonly", createdAt: "2026-12-01", updatedAt: "2026-12-02",
};
const original = { id: session.id, kind: "session" } as const;
const review: DraftTab = { id: "draft:review", title: "复核", kind: "draft", providerId: "mock", policy: "plan_readonly" };
const anchor: SessionMessageRecord = {
  sessionId: session.id, id: "answer-id", source: "chat", role: "user", createdAt: "2026-12-01", status: "completed",
  content: "样本17 还有样本18", toolEvents: [],
};
const messages = [
  { ...anchor, id: "previous", content: "此前证据\n\n附件 memo.txt\n私密附件" },
  { ...anchor, id: "duplicate" }, anchor, { ...anchor, id: "later", content: "后文" },
];
const origin = messageOrigin(session, "session", anchor, "样本17");
const quote = { messageId: anchor.id, author: "我", text: "样本17", origin };
const source = { id: session.id, messageId: anchor.id, selection: quote.text, origin };
const layout = splitTab(openTab(emptyLayout(), original), review, "right");
const button = (name: string) => screen.getByRole("button", { name });
const prompts = () => useBuffers.getState().prompts;
const fetcher = vi.fn();
const dispatch = vi.fn();
const response = (rows: unknown[]) => ({ ok: true, json: async () => ({ ok: true, messages: rows }) });

function Source() {
  const [find, setFind] = useState(false);
  const rows = useFlowStore(s => s.messagesBySession[session.id]);
  const wt = useFlowStore(s => s.snapshot.worktrees[0]);
  return createElement(Timeline, { messages: rows, wt, find, setFind });
}
function Links({ id }: { id: string }) {
  const quotes = useBuffers(s => s.prompts[id]?.quotes);
  return createElement(QuotePreview, { id, quotes, input: { current: null } });
}

beforeEach(() => {
  const snapshot = {
    ...useFlowStore.getInitialState().snapshot,
    worktrees: [{ id: session.worktreeId, name: "工作区", projectId: session.projectId }],
    agentSessions: [session],
    installedAgents: [{ providerId: "mock", displayName: "Flow Mock", installed: true, supportsStructuredChat: true }],
  } as AppStateSnapshot;
  vi.stubGlobal("fetch", fetcher.mockReset().mockResolvedValue(response(messages)));
  useFlowStore.setState({ snapshot, socketSnapshot: snapshot, connected: true, selectedWorktreeId: session.worktreeId,
    dispatchCommand: dispatch.mockReset(), messagesBySession: { [session.id]: messages } });
  useDesk.setState({ layouts: { [session.worktreeId]: layout } });
  useBuffers.getState().setPrompt(session.id, { text: "保留主草稿", quotes: [quote], attachments: [] });
  useBuffers.getState().setPrompt(review.id, { text: "已有意见", attachments: [{ name: "check.txt", text: "check" }] });
});
afterEach(() => {
  cleanup();
  window.dispatchEvent(new Event("pagehide"));
  window.getSelection()?.removeAllRanges();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useFlowStore.setState(useFlowStore.getInitialState(), true);
  useBuffers.setState(useBuffers.getInitialState(), true);
  useDesk.setState(useDesk.getInitialState(), true);
  useMessageTarget.setState({ target: undefined });
  useOverlay.setState({ overlay: null });
});

it("reveals the selected occurrence in a long message, even if identical text appeared earlier in the same row", async () => {
  const repeated = { ...anchor, content: "样本17\n" + "中间段落\n".repeat(100) + "样本17" };
  const offset = repeated.content.lastIndexOf("样本17");
  useFlowStore.setState({ messagesBySession: { [session.id]: [repeated] } });
  fetcher.mockResolvedValue(response([repeated]));
  useDesk.getState().open(session.worktreeId, original);
  updatePrompt(session.id, { quotes: undefined });
  const { container } = render(createElement("div", { className: "chat" }, createElement(Source),
    createElement("div", { className: "composer" }, createElement(Links, { id: session.id }), createElement("textarea"))));
  const view = container.querySelector<HTMLElement>(".timeline")!;
  const node = view.querySelector(".message-body")!.firstChild!;
  const offsets: number[] = [];
  Object.defineProperty(view, "clientHeight", { value: 300 });
  view.querySelector<HTMLElement>(".conversation")!.style.paddingTop = "0px";
  vi.spyOn(view, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, 300));
  vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(function(this: Range) {
    offsets.push(this.startOffset);
    return new DOMRect(8, 100, 64, 25);
  });
  act(() => {
    const range = document.createRange();
    range.setStart(node, offset);
    range.setEnd(node, repeated.content.length);
    window.getSelection()!.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  });
  fireEvent.click(button("引用"));
  expect(prompts()[session.id].quotes?.[0].origin?.occurrence).toBe(1);
  offsets.length = 0;
  fireEvent.click(button("定位原文"));
  await screen.findByPlaceholderText("在聊天中查找");
  expect(offsets).toContain(offset);
  expect(offsets).not.toContain(0);
});

it("locates the correct duplicate in a quote's own pane without changing the draft or quote", async () => {
  useDesk.getState().open(session.worktreeId, original);
  const timeline = render(createElement(Source));
  render(createElement(Links, { id: session.id }));
  const before = prompts();
  fireEvent.click(button("定位原文"));
  const find = await screen.findByPlaceholderText("在聊天中查找") as HTMLInputElement;
  expect(find.value).toBe("样本17");
  expect(timeline.container.querySelector<HTMLElement>(".message.found")?.dataset.message).toBe(anchor.id);
  expect(prompts()).toBe(before);
  expect(selected().layout?.focused).toBe(0);
  expect(formatReply(before[session.id].text, before[session.id].quotes)).toBe("> 引用 我\n> 样本17\n\n保留主草稿");
  expect(fetcher).toHaveBeenCalledOnce();
  expect(dispatch).not.toHaveBeenCalled();
});

it("prepares only the selected text, chosen evidence and instructions, then returns to the edited review in its own pane", async () => {
  useDesk.getState().open(session.worktreeId, original);
  const main = prompts()[session.id];
  const dialog = render(createElement(HandoffDialog, { source }));
  const content = screen.getByLabelText("交接内容") as HTMLTextAreaElement;
  expect(content.value).toContain("样本17");
  expect(content.value).not.toMatch(/样本18|此前证据|私密附件|保留主草稿|后文/);
  fireEvent.change(screen.getByLabelText("加入相关证据"), { target: { value: "previous" } });
  expect(content.value).toContain("此前证据");
  fireEvent.change(screen.getByLabelText("补充交接要求"), { target: { value: "核对验收说明" } });
  fireEvent.click(screen.getByRole("checkbox", { name: "复核" }));
  fireEvent.click(screen.getByLabelText("与来源并排打开"));
  fireEvent.click(button("写入草稿"));
  await waitFor(() => expect(prompts()[review.id].handoffs).toEqual([origin]));
  dialog.unmount();
  expect(prompts()[review.id].text).toMatch(/^已有意见[\s\S]*样本17[\s\S]*此前证据[\s\S]*核对验收说明$/);
  expect(prompts()[review.id].text).not.toMatch(/样本18|私密附件|保留主草稿|后文|original-id|work-id|answer-id/);
  expect(prompts()[review.id].attachments[0].name).toBe("check.txt");
  expect(selected().tab?.id).toBe(review.id);
  expect(selected().layout?.groups).toHaveLength(2);
  updatePrompt(review.id, { text: prompts()[review.id].text + "，已修改" });
  const edited = prompts()[review.id];
  parkSideQuestion({ server: useFlowStore.getState().serverUrl, quote, scope: "excerpt", choice: { providerId: "mock" },
    draft: "未发送的追问", turns: [] });
  const timeline = render(createElement(Source));
  const originalLinks = render(createElement(Links, { id: session.id }));
  const target = render(createElement(Links, { id: review.id }));
  fireEvent.click(button("恢复只读追问"));
  expect(screen.getByLabelText("只读追问")).toBeTruthy();
  fireEvent.click(within(target.container).getByRole("button", { name: "定位原文" }));
  await screen.findByPlaceholderText("在聊天中查找");
  expect(screen.queryByLabelText("只读追问")).toBeNull();
  expect(useSideQuestions.getState().saved[0]?.thread.draft).toBe("未发送的追问");
  expect(selected().tab?.id).toBe(session.id);
  expect(timeline.container.querySelector<HTMLElement>(".message.found")?.dataset.message).toBe(anchor.id);
  const samePane = within(originalLinks.container).getByRole("button", { name: "定位原文" });
  fireEvent.click(samePane);
  await waitFor(() => expect(samePane.getAttribute("aria-busy")).toBe("false"));
  expect(button("返回评审草稿")).toBeTruthy();
  fireEvent.click(button("返回评审草稿"));
  expect(selected().tab?.id).toBe(review.id);
  expect(selected().layout?.focused).toBe(1);
  expect(prompts()[review.id]).toBe(edited);
  expect(prompts()[session.id]).toBe(main);
  expect(dispatch).not.toHaveBeenCalled();
});

it("resolves room messages via the original room, and never recreates a cleared review", async () => {
  const { snapshot } = useFlowStore.getState();
  const room = {
    id: "room", worktreeId: session.worktreeId, projectId: session.projectId, name: "复盘组", topic: "核对",
    memberBotIds: [], moderatorBotId: "bot", maxRounds: 2, currentRound: 1, status: "idle" as const,
    deliverableKind: "report" as const, createdAt: session.createdAt, updatedAt: session.updatedAt,
  };
  const answer: TeamRoomMessageRecord = { id: "room-answer", roomId: room.id, content: "先核实证据",
    senderType: "bot", senderName: "原发言人", round: 1, mentionedBotIds: [], createdAt: anchor.createdAt };
  const link = messageOrigin(room, "room", answer, "核实证据");
  useFlowStore.setState({ snapshot: { ...snapshot, teamRooms: [room] } });
  fetcher.mockResolvedValue(response([answer]));
  updatePrompt(review.id, { handoffs: [link] });
  render(createElement(Links, { id: review.id }));
  render(createElement(Links, { id: room.id }));
  expect(screen.getByText("交接来源 · 复盘组")).toBeTruthy();
  fireEvent.click(button("定位原文"));
  await screen.findByText("返回评审草稿");
  expect(fetcher.mock.calls[0][0]).toMatch(/\/api\/team\/rooms\/room\/messages$/);
  expect(useMessageTarget.getState().target).toMatchObject({ conversationId: room.id, messageId: answer.id, query: "核实证据" });
  act(() => updatePrompt(review.id, { text: "" }));
  expect(prompts()[review.id].handoffs).toBeUndefined();
  fireEvent.click(button("返回评审草稿"));
  expect(useFlowStore.getState().sessionNotice).toMatch(/已发送、移除或不可用/);
  expect(selected().tab?.id).toBe(room.id);
  expect(dispatch).not.toHaveBeenCalled();
});

it.each(["modified", "rewound", "missing", "unreadable", "foreign", "cli"])("keeps the review in place for a %s source", async reason => {
  updatePrompt(review.id, { handoffs: [origin] });
  if (reason === "unreadable") fetcher.mockRejectedValue(new Error("private server failure"));
  if (reason === "rewound") fetcher.mockResolvedValue(response(messages.filter(m => m !== anchor)));
  if (reason === "modified") fetcher.mockResolvedValue(response([{ ...anchor, content: "样本17 改动了后半部分" }]));
  const { snapshot } = useFlowStore.getState();
  if (reason === "missing" || reason === "foreign" || reason === "cli") useFlowStore.setState({ snapshot: {
    ...snapshot, agentSessions: reason === "missing" ? [] : [reason === "cli" ? { ...session, surface: "cli" } : { ...session, projectId: "other" }],
  } });
  render(createElement(Links, { id: review.id }));
  const before = prompts();
  fireEvent.click(button("定位原文"));
  await waitFor(() => expect(useFlowStore.getState().sessionNotice).toMatch(/无法|请先返回聊天/));
  if (["missing", "foreign", "cli"].includes(reason)) expect(fetcher).not.toHaveBeenCalled();
  expect(useMessageTarget.getState().target).toBeUndefined();
  expect(prompts()).toBe(before);
  expect(selected().tab?.id).toBe(review.id);
  expect(dispatch).not.toHaveBeenCalled();
});

it("does not publish a handoff after the original changed outside the selection", async () => {
  render(createElement(HandoffDialog, { source }));
  const before = prompts();
  fetcher.mockResolvedValue(response([{ ...anchor, content: "样本17 改动" }]));
  fireEvent.click(screen.getByRole("checkbox", { name: "复核" }));
  fireEvent.click(button("写入草稿"));
  expect((await screen.findByRole("alert")).textContent).toContain("变更");
  expect(prompts()).toBe(before);
  expect(dispatch).not.toHaveBeenCalled();
});

it.each(["cancel", "foreign"] as const)("does not write a draft when the source check is interrupted by %s", async reason => {
  let resolve!: (r: ReturnType<typeof response>) => void;
  fetcher.mockImplementation(() => new Promise(done => { resolve = done; }));
  function Dialog() {
    const overlay = useOverlay(s => s.overlay);
    return overlay?.type === "handoff" ? createElement(HandoffDialog, { source: overlay.source }) : null;
  }
  useOverlay.setState({ overlay: { type: "handoff", source } });
  render(createElement(Dialog));
  const before = prompts();
  fireEvent.click(screen.getByRole("checkbox", { name: "复核" }));
  fireEvent.click(button("写入草稿"));
  expect(fetcher).toHaveBeenCalledOnce();
  if (reason === "cancel") fireEvent.click(button("取消"));
  else {
    const { snapshot } = useFlowStore.getState();
    act(() => useFlowStore.setState({ snapshot: { ...snapshot, agentSessions: [{ ...session, projectId: "elsewhere" }] },
      messagesBySession: {} }));
  }
  await act(async () => resolve(response(messages)));
  if (reason === "foreign") {
    expect(screen.getByRole("alert").textContent).toContain("无法读取");
    expect(useFlowStore.getState().messagesBySession[session.id]).toBeUndefined();
  } else expect(screen.queryByRole("dialog")).toBeNull();
  expect(prompts()).toBe(before);
  expect(dispatch).not.toHaveBeenCalled();
});

it("ignores a late read after switching to another tab", async () => {
  let resolve!: (r: ReturnType<typeof response>) => void;
  fetcher.mockImplementation(() => new Promise(done => { resolve = done; }));
  updatePrompt(review.id, { handoffs: [origin] });
  render(createElement(Links, { id: review.id }));
  fireEvent.click(button("定位原文"));
  act(() => useDesk.getState().open(session.worktreeId, { ...review, id: "draft:next" }));
  await act(async () => resolve(response(messages)));
  expect(selected().tab?.id).toBe("draft:next");
  expect(useMessageTarget.getState().target).toBeUndefined();
});

it("does not jump to a removed quotation if React reuses its button during a slow read", async () => {
  let resolve!: (r: ReturnType<typeof response>) => void;
  fetcher.mockImplementation(() => new Promise(done => { resolve = done; }));
  useDesk.getState().open(session.worktreeId, original);
  const old = { messageId: "legacy", text: "早期引用", author: "我" };
  updatePrompt(session.id, { quotes: [quote, old] });
  render(createElement(Links, { id: session.id }));
  fireEvent.click(screen.getAllByLabelText("定位原文")[0]);
  fireEvent.click(screen.getAllByLabelText("取消引用")[0]);
  await act(async () => resolve(response(messages)));
  expect(useMessageTarget.getState().target).toBeUndefined();
  fireEvent.click(button("定位原文"));
  expect(useFlowStore.getState().sessionNotice).toMatch(/缺少可核验/);
  expect(fetcher).toHaveBeenCalledOnce();
  expect(prompts()[session.id].quotes).toEqual([old]);
});

it.each([false, true])("rejects disagreement about the anchor between a fresh read and a concurrent update (deleted in GET: %s)", async deleted => {
  const rewound = messages.filter(m => m !== anchor);
  fetcher.mockImplementation(async () => {
    useFlowStore.setState({ messagesBySession: { [session.id]: deleted ? [...messages] : rewound } });
    return response(deleted ? rewound : messages);
  });
  updatePrompt(review.id, { handoffs: [origin] });
  render(createElement(Links, { id: review.id }));
  fireEvent.click(button("定位原文"));
  await waitFor(() => expect(useFlowStore.getState().sessionNotice).toMatch(/变更、删除或回退/));
  expect(selected().tab?.id).toBe(review.id);
  expect(useMessageTarget.getState().target).toBeUndefined();
});
