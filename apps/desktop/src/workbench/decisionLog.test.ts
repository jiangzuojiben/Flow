// @vitest-environment happy-dom
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentApproval, AgentSessionRecord, WorktreeRecord } from "@flow/shared";
import { useFlowStore, type FlowUiState } from "../store/useFlowStore";
import { AgentPrompt } from "./AgentPrompt";
import { DecisionHistory } from "./DecisionHistory";
import { decisionLogKey, decisionSummary, readDecisionLog, recordDecision, retainDecisionLogs } from "./decisionLog";
import { useDesk } from "./desk";
import { openNotice, submitAgentReply, useDesktopNotifications, useNoticeTarget } from "./notifications";
import { retainPendingDrafts } from "./pendingDrafts";
import { emptyLayout, openTab } from "./tabs";

const serverUrl = "http://127.0.0.1:46321";
const session: AgentSessionRecord = { id: "one", projectId: "project", worktreeId: "tree", surface: "chat",
  title: "检查登录", providerId: "mock", policy: "ask", createdAt: "", updatedAt: "", status: "running" };
const other = { ...session, id: "two" };
const key = decisionLogKey(serverUrl, session);
const approval: AgentApproval = { id: "live-capability", sessionId: session.id, title: "untrusted tool title",
  detail: "secret shell command", options: [{ optionId: "grant-id", kind: "allow_once", name: "opaque name" }] };
const ask: AgentApproval = { ...approval, id: "question-id", options: [], questions: [{
  header: "private header", question: "需要检查哪些部分？", multiple: true, options: [
    { label: "登录页面", description: "private description", preview: "private preview" },
    { label: "会话管理", description: "" }, { label: "api_key=secret", description: "" },
  ],
}] };
const draft = [{ selected: ["登录页面", "api_key=secret"], other: "会话管理" }];
const snapshot = { ...useFlowStore.getInitialState().snapshot, agentSessions: [session, other], agentApprovals: [ask],
  worktrees: [{ id: "tree", projectId: "project", name: "test" } as WorktreeRecord] };
const dispatch = vi.fn<(_command: unknown, signal?: AbortSignal) => Promise<{ resolved: boolean }>>();
function delayedResult() {
  let resolve!: (value: { resolved: boolean }) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<{ resolved: boolean }>((ok, fail) => { resolve = ok; reject = fail; });
  return { resolve, reject, promise };
}
function sync(...agentApprovals: AgentApproval[]) {
  const next = { ...snapshot, agentApprovals };
  act(() => useFlowStore.setState({ snapshot: next, socketSnapshot: next }));
}
function Listener() {
  useDesktopNotifications();
  return null;
}
function open(request = ask) {
  act(() => openNotice({ kind: request.questions ? "question" : "approval", id: request.id,
    sessionId: session.id, worktreeId: session.worktreeId }));
}

beforeEach(() => {
  dispatch.mockReset();
  useFlowStore.setState({ ready: true, connected: true, selectedWorktreeId: "tree", activeNav: "workspace",
    serverUrl, snapshot, socketSnapshot: snapshot, refreshDiff: vi.fn(), dispatchCommand: dispatch as FlowUiState["dispatchCommand"] });
  useDesk.setState({ layouts: { tree: openTab(emptyLayout(), { id: session.id, kind: "session" }) } });
  render(createElement(Listener));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  retainDecisionLogs(serverUrl, []);
  localStorage.clear();
  useFlowStore.setState(useFlowStore.getInitialState(), true);
  useDesk.setState(useDesk.getInitialState(), true);
  useNoticeTarget.setState(useNoticeTarget.getInitialState(), true);
  retainPendingDrafts(useFlowStore.getInitialState().snapshot);
});

it("keeps the original message as a display anchor when the next queued turn starts first", async () => {
  const delivery = delayedResult();
  dispatch.mockReturnValue(delivery.promise);
  const setTurn = (id: string) => {
    const state = { ...snapshot, agentSessions: [{ ...session, turn: { id } }], agentApprovals: id === "first" ? [ask] : [] };
    act(() => useFlowStore.setState({ snapshot: state, socketSnapshot: state }));
  };
  setTurn("first");
  let result!: Promise<boolean>;
  act(() => { result = submitAgentReply(ask, draft); });
  setTurn("next");
  await act(async () => { delivery.resolve({ resolved: true }); await result; });
  expect(readDecisionLog(key).records).toMatchObject([{ messageId: "first", outcome: "已回答" }]);
  expect(localStorage.getItem(key)).not.toMatch(/question-id|会话管理|private|api_key/);
});

it.each(["socket", "command"])("only confirms the local reply with a positive receipt (%s arrives first)", async first => {
  const delivery = delayedResult();
  dispatch.mockReturnValue(delivery.promise);
  open();
  render(createElement(AgentPrompt, { request: ask, provider: "mock" }));
  const view = render(createElement(DecisionHistory, { session }));
  const form = screen.getByRole("form");
  fireEvent.keyDown(form, { key: "1" });
  fireEvent.keyDown(form, { key: "3" });
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "会话管理" } });
  fireEvent.submit(form);
  fireEvent.submit(form);
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(dispatch).toHaveBeenCalledWith({ type: "agents.answer", id: ask.id,
    answers: [["登录页面", "api_key=secret", "会话管理"]] }, expect.any(AbortSignal));
  if (first === "socket") sync();
  expect(localStorage.getItem(key)).toBeNull();
  expect(useFlowStore.getState().sessionNotice).toBeNull();
  await act(async () => delivery.resolve({ resolved: true }));
  if (first === "command") sync();
  expect(useFlowStore.getState().sessionNotice).toBeNull();
  expect(useNoticeTarget.getState().target).toBeUndefined();
  expect(useNoticeTarget.getState().replies.size).toBe(0);
  expect([...useNoticeTarget.getState().activity!.items.values()][0]?.request?.label).toBe("已处理");
  const records = readDecisionLog(key).records;
  expect(records).toEqual([{ at: expect.any(Number), outcome: "已回答",
    questions: [{ text: "需要检查哪些部分？", choices: ["登录页面"], custom: true, omitted: true }] }]);
  expect(localStorage.getItem(key)).not.toMatch(/会话管理|secret|question-id|private|untrusted|grant-id|opaque/);
  expect(readDecisionLog(decisionLogKey(serverUrl, other)).records).toEqual([]);
  expect(readDecisionLog(decisionLogKey(serverUrl, { ...session, worktreeId: "elsewhere" })).records).toEqual([]);
  expect(useFlowStore.getState().messagesBySession).toEqual({});
  // Rehydrate from storage only, with no cached receipt or live controls.
  const saved = localStorage.getItem(key)!;
  view.unmount();
  retainDecisionLogs(serverUrl, []);
  localStorage.setItem(key, saved);
  render(createElement(DecisionHistory, { session }));
  const details = screen.getByText(/本机决定记录/).closest("details")!;
  expect(details.open).toBe(false);
  fireEvent.click(details.querySelector("summary")!);
  expect(details.textContent).toContain(ask.questions![0].question);
  expect(details.textContent).toContain("登录页面");
  expect(details.textContent).toContain("自定义回答（内容未留存）");
  expect(details.textContent).toContain("部分选项未留存");
  expect(within(details).queryByRole("button")).toBeNull();
  expect(details.querySelector("time")?.dateTime).toBe(new Date(records[0].at).toISOString());
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it("distinguishes a negative result, a lost receipt and external withdrawal, without assuming an answer", async () => {
  open();
  dispatch.mockResolvedValueOnce({ resolved: false });
  await act(async () => { await submitAgentReply(ask, draft); });
  sync();
  expect(useFlowStore.getState().sessionNotice).toMatch(/已失效/);
  expect(readDecisionLog(key).records[0]).toMatchObject({ outcome: "已失效", questions: [{ choices: [], custom: false }] });
  sync(ask);
  open();
  const response = delayedResult();
  dispatch.mockReturnValueOnce(response.promise);
  let pending!: Promise<boolean>;
  act(() => { pending = submitAgentReply(ask, draft); });
  sync();
  await act(async () => { response.reject(new TypeError("offline")); expect(await pending).toBe(false); });
  expect(useFlowStore.getState().sessionNotice).toMatch(/未能核实/);
  expect(readDecisionLog(key).records[0]).toMatchObject({ outcome: "结果未核实", questions: [{ choices: [], custom: false }] });
  sync(approval);
  open(approval);
  sync();
  expect(useFlowStore.getState().sessionNotice).toMatch(/已处理或已撤回/);
  expect(readDecisionLog(key).records[0]).toMatchObject({ outcome: "已处理或撤回", questions: [] });
  expect(dispatch).toHaveBeenCalledTimes(2);
});

it("keeps a timeout after reconnect on its original chat without retrying, disclosing its answer or interrupting the new chat", async () => {
  const nextAsk = { ...ask, id: "other-request", sessionId: other.id };
  sync(ask, nextAsk);
  open();
  const controller = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(controller.signal);
  dispatch.mockImplementationOnce((_command, signal) => new Promise((_, reject) =>
    signal!.addEventListener("abort", () => reject(signal!.reason))));
  let pending!: Promise<boolean>;
  act(() => { pending = submitAgentReply(ask, draft); });
  expect(timeout).toHaveBeenCalledWith(12_000);
  act(() => useFlowStore.setState({ socketSnapshot: undefined }));
  sync(nextAsk);
  act(() => openNotice({ kind: "question", id: nextAsk.id, sessionId: other.id, worktreeId: other.worktreeId }));
  await act(async () => { controller.abort(); expect(await pending).toBe(false); });
  expect(useFlowStore.getState().sessionNotice).toBeNull();
  expect(useNoticeTarget.getState().target?.id).toBe(nextAsk.id);
  expect(useNoticeTarget.getState().replies.size).toBe(0);
  expect(readDecisionLog(key).records).toEqual([{ at: expect.any(Number), outcome: "结果未核实",
    questions: [{ text: ask.questions![0].question, choices: [], custom: false }] }]);
  expect(readDecisionLog(decisionLogKey(serverUrl, other)).records).toHaveLength(0);
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it("does not affect a new target or leak a permission request when a late reply arrives", async () => {
  sync(approval, ask);
  open(approval);
  const response = delayedResult();
  dispatch.mockReturnValueOnce(response.promise);
  let pending!: Promise<boolean>;
  act(() => { pending = submitAgentReply(approval, "grant-id"); });
  open();
  sync(ask);
  await act(async () => { response.resolve({ resolved: true }); await pending; });
  expect(useNoticeTarget.getState().target?.id).toBe(ask.id);
  expect(useFlowStore.getState().sessionNotice).toBeNull();
  expect(readDecisionLog(key).records).toEqual([{ at: expect.any(Number), outcome: "已允许一次", questions: [] }]);
  expect(localStorage.getItem(key)).not.toMatch(/secret|live-capability|untrusted|grant-id|opaque|allow_once/);
  sync();
  expect(useFlowStore.getState().sessionNotice).toMatch(/已处理或已撤回/);
});

it("does not submit using cached requests, and preserves editable answers after a transport failure", async () => {
  open();
  render(createElement(AgentPrompt, { request: ask, provider: "mock" }));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "private input" } });
  act(() => useFlowStore.setState({ socketSnapshot: undefined }));
  fireEvent.submit(screen.getByRole("form"));
  expect(dispatch).not.toHaveBeenCalled();
  sync(ask);
  dispatch.mockRejectedValueOnce(new TypeError("offline"));
  await act(async () => { fireEvent.submit(screen.getByRole("form")); });
  expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("private input");
  expect((screen.getByText("提交回答") as HTMLButtonElement).disabled).toBe(false);
  expect(localStorage.getItem(key)).not.toContain("private input");
  dispatch.mockResolvedValueOnce({ resolved: true });
  await act(async () => { fireEvent.click(screen.getByText("跳过问题")); });
  expect(readDecisionLog(key).records.map(r => r.outcome)).toEqual(["已跳过", "结果未核实"]);
});

it("retains no free text, credential, command or path disguised as a choice or question", () => {
  const rejected = ["sk-something", "验证码 123456", "git push --token", "D:\\private", "用户@example.org", "abcdef".repeat(6)];
  const questions = rejected.map(question => ({ ...ask.questions![0], question }));
  const answers = rejected.map(() => ({ selected: ["登录页面"], other: "typed answer" }));
  const receipt = decisionSummary({ ...ask, questions }, answers, true);
  recordDecision(key, receipt);
  const stored = localStorage.getItem(key)!;
  for (const value of [...rejected, "登录页面", "typed answer"]) expect(stored).not.toContain(value);
  expect(readDecisionLog(key).records[0].questions.every(q => !q.text && q.omitted && q.custom)).toBe(true);
});

it("keeps a bounded display-only log, tolerates corrupt or full storage and prunes removed sessions", () => {
  localStorage.setItem(key, "bad json");
  expect(readDecisionLog(key).records).toEqual([]);
  const receipt = decisionSummary(approval, null, true);
  for (let n = 0; n < 35; n++) recordDecision(key, { ...receipt, at: n });
  expect(readDecisionLog(key).records).toHaveLength(30);
  expect(readDecisionLog(key).records[0].at).toBe(34);
  const otherKey = decisionLogKey(serverUrl, other);
  recordDecision(otherKey, receipt);
  retainDecisionLogs(serverUrl, [session]);
  expect(localStorage.getItem(otherKey)).toBeNull();
  const storage = localStorage;
  vi.stubGlobal("localStorage", { setItem: () => { throw new Error("quota"); } });
  recordDecision(key, decisionSummary(ask, draft, true));
  render(createElement(DecisionHistory, { session }));
  expect(screen.getByText(/本机决定记录/).textContent).toContain("仅本次可见");
  expect(storage.getItem(key)).not.toContain("已回答");
});
