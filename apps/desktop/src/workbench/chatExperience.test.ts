// @vitest-environment happy-dom
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  promptSuggestion, type AgentApproval, type AgentSessionRecord, type FlowCommand, type SessionMessageRecord, type WorktreeRecord,
} from "@flow/shared";
import { useFlowStore, type FlowUiState } from "../store/useFlowStore";
import { useTicketFiles } from "../components/teamwork/TicketAttachments";
import { AgentPrompt } from "./AgentPrompt";
import { Composer } from "./Composer";
import { TurnStatus } from "./TurnStatus";
import Reply from "./Reply";
import { blankPrompt, updatePrompt, useBuffers, useDesk } from "./desk";
import { nextPrompt } from "./nextPrompt";
import { usePredictionHistory } from "./usePromptPrediction";
import { retainPendingDrafts } from "./pendingDrafts";
import { useNoticeTarget } from "./notifications";
import { resolveMedia } from "./media";

const serverUrl = "http://127.0.0.1:44200";
const wt = { id: "tree", path: "D:\\Work\\Flow", name: "Flow" } as WorktreeRecord;
const question: SessionMessageRecord = {
  id: "q", sessionId: "chat", role: "user", status: "completed", content: "请修复显示问题",
  source: "chat", createdAt: new Date().toISOString(), toolEvents: [],
};
const answer: SessionMessageRecord = {
  ...question, id: "a", role: "assistant", content: "修复完成。下一步可以补充几个边界用例。",
};
const chat: AgentSessionRecord = {
  id: "chat", worktreeId: wt.id, projectId: "project", providerId: "codex", title: "会话",
  surface: "chat", status: "idle", policy: "ask", createdAt: question.createdAt, updatedAt: question.createdAt,
};

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  usePredictionHistory.setState({ seen: [] });
  vi.unstubAllGlobals();
  useFlowStore.setState(useFlowStore.getInitialState(), true);
  useNoticeTarget.setState(useNoticeTarget.getInitialState(), true);
  useDesk.setState(useDesk.getInitialState(), true);
  useBuffers.setState(useBuffers.getInitialState(), true);
  retainPendingDrafts(useFlowStore.getState().snapshot);
});

function setup(pending?: AgentApproval) {
  const dispatch = vi.fn(async (_cmd: FlowCommand) => ({}));
  const snapshot = { ...useFlowStore.getInitialState().snapshot, agentSessions: [chat], worktrees: [wt],
    agentApprovals: pending ? [pending] : [] };
  useFlowStore.setState({ serverUrl, connected: true, messagesBySession: { chat: [question, answer] },
    snapshot, socketSnapshot: snapshot,
    dispatchCommand: dispatch as FlowUiState["dispatchCommand"] });
  return dispatch;
}

it("renders both ordinary screenshot links and embedded media, retaining source links and code", () => {
  setup();
  const { container } = render(createElement(Reply, { wt, content: [
    "[正常](D:/Work/Flow/screens/a%20b.png) · [剩余 10%](file:///D:/Work/Flow/screens/10.png)",
    "![耗尽](screens/error.png) [录屏](screens/check.webm) [代码](src/app.ts#L2)",
    "[![缩略图](screens/thumb.jpg)](screens/large.jpg)", "\u0060![code](hidden.png)\u0060",
  ].join("\n\n") }));
  const images = [...container.querySelectorAll("img")];
  expect(images.map(el => new URL(el.src).searchParams.get("path"))).toEqual([
    "screens/a b.png", "screens/10.png", "screens/error.png", "screens/thumb.jpg",
  ]);
  expect(images.every(el => el.crossOrigin === "anonymous" && el.src.startsWith(serverUrl + "/api/media?"))).toBe(true);
  expect(container.querySelectorAll(".chat-gallery .chat-media")).toHaveLength(2);
  expect(container.querySelector(".chat-gallery")?.textContent).not.toContain("·");
  expect(container.querySelector("button button")).toBeNull();
  expect(container.querySelector("video")?.src).toContain("check.webm");
  expect(screen.getByTitle("src/app.ts:2")).toBeTruthy();
  expect(container.querySelector("code")?.textContent).toContain("hidden.png");
});

it("keeps media inside the checkout, defers remote loads and rejects active or malformed URLs", () => {
  setup();
  const { container } = render(createElement(Reply, { wt, content: [
    "![](https://example.org/pixel.png)", "![外部](file:///D:/Other/b.png)",
    "![越界](../secret.png)", "![隐私](.git/private.png)", "[官网](https://example.org)",
    "![无效](javascript:bad)", "![内嵌](data:image/svg+xml;base64,YQ==)",
  ].join(" ") }));
  expect(container.querySelectorAll("img,video,audio")).toHaveLength(0);
  expect(screen.getByText("点击加载 · example.org")).toBeTruthy();
  expect(screen.getByRole("link", { name: "官网" })).toBeTruthy();
  for (const uri of ["//remote/a.png", "file://remote/a.png", "https://user:a@a.test/a.png",
    serverUrl + "/test.png", "%00.png", "%FF.gif", "blob:http://localhost/x", "D:/Work/Flow/../other/x.png"]) {
    expect(resolveMedia(uri, serverUrl, wt)).toBeUndefined();
  }
  expect(resolveMedia("../out/test.webp", serverUrl, wt, "docs/guide.md")?.src).toContain("out%2Ftest.webp");
  expect(resolveMedia("data:image/png;base64,AAAA", serverUrl, wt)?.kind).toBe("image");
});

it("previews ticket attachments without removing them and deletes only the requested file", async () => {
  function TicketPicker() { return useTicketFiles().picker; }
  render(createElement(TicketPicker));
  fireEvent.change(screen.getByLabelText("选择单子附件"), { target: { files: [
    new File(["识别错误"], "问题.txt", { type: "text/plain" }),
    new File(["sample"], "截图.png", { type: "image/png" }),
  ] } });
  fireEvent.click(await screen.findByTitle("预览 问题.txt"));
  expect(screen.getByRole("dialog", { name: "问题.txt" }).textContent).toContain("识别错误");
  fireEvent.click(screen.getByLabelText("下一个资源"));
  expect(screen.getByRole("dialog", { name: "截图.png" }).querySelector("img")?.src).toMatch(/^data:image\/png;base64,/);
  fireEvent.click(screen.getByLabelText("关闭"));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getAllByTitle(/^预览 /)).toHaveLength(2);
  fireEvent.click(screen.getByTitle("移除 问题.txt"));
  expect(screen.queryByTitle("预览 问题.txt")).toBeNull();
  expect(screen.getByTitle("预览 截图.png")).toBeTruthy();
});

it("uses the latest completed reply, respects native suggestions and filters invalid candidates", () => {
  expect(nextPrompt([question, answer])).toBe("请补充几个边界用例");
  expect(nextPrompt([question, { ...answer, promptSuggestion: " 请检查窄窗口 " }])).toBe("请检查窄窗口");
  expect(nextPrompt([question, { ...answer, content: "测试失败" }])).toContain("定位失败");
  expect(nextPrompt([question, { ...answer, content: "", imageCount: 1 }])).toContain("画面");
  expect(nextPrompt([question, { ...answer, status: "streaming" }])).toBeUndefined();
  expect(nextPrompt([{ ...question, content: "谢谢！" }, answer])).toBeUndefined();
  expect(nextPrompt([{ ...question, sessionId: "elsewhere" }, answer])).toBeUndefined();
  expect(nextPrompt([question, answer, question])).toBeUndefined();
  for (const candidate of ["", "NO_PREDICTION", "/help", "@file", '{"x":1}', "x\nx", "x\u202ex", "a".repeat(241)]) {
    expect(promptSuggestion(candidate)).toBeUndefined();
  }
});

const field = () => screen.getByLabelText("聊天输入框") as HTMLTextAreaElement;
const ghost = () => screen.queryByRole("button", { name: /^接受预测消息/ });
it("stays silent for read-only requests, even with offers, failures and native suggestions", () => {
  for (const content of ["只分析，不修改。请列出方案和回归步骤", "/plan 请列出方案", "请给出方案\n不要执行命令", "仅分析本次改动",
    "暂缓执行，列出步骤", "先评审，等我确认后再动手", "请检查失败情况，先别动手"]) {
    for (const reply of [
      { ...answer, promptSuggestion: "请直接实施并写入文件" },
      { ...answer, content: "下一步可以执行测试。" },
      { ...answer, content: "测试失败" },
      { ...answer, content: "建议分两步处理。" },
    ]) {
      expect(nextPrompt([{ ...question, content }, reply], "worktree_write")).toBeUndefined();
    }
  }
  expect(nextPrompt([{ ...question, content: "Plan only. Do not edit files." }, answer], "ask")).toBeUndefined();
  expect(nextPrompt([{ ...question, content: "Hold off on implementation." }, answer], "ask")).toBeUndefined();
  expect(nextPrompt([{ ...question, content: "Please do a read-only review." }, answer], "ask")).toBeUndefined();
  expect(nextPrompt([{ ...question, content: "Implement a read-only preview." },
    { ...answer, promptSuggestion: "Run the tests" }], "worktree_write")).toBe("Run the tests");
  const initial = { ...question, content: "只分析，不修改" };
  const steer = { ...question, id: "steer", content: "再补充回归步骤", steeredTo: answer.id };
  expect(nextPrompt([initial, steer, answer], "worktree_write")).toBeUndefined();
  expect(nextPrompt([initial, answer, question, { ...answer, id: "next" }], "worktree_write")).toBe("请补充几个边界用例");
  expect(nextPrompt([{ ...question, content: "请实现只读预览" }, { ...answer, promptSuggestion: "请运行测试" }], "worktree_write"))
    .toBe("请运行测试");
});

it.each([
  ["plan_readonly", "请列出方案", undefined],
  ["worktree_write", "只分析，不修改", undefined],
  ["worktree_write", "请修改代码", true],
  ["full-access", "请修复窄窗口下的布局", true],
  ["ask", "/review", undefined],
  ["ask", "谢谢", undefined],
  ["own", "使用原有配置", undefined],
] as const)("requests optional native sampling only for eligible prompts (%s, %s)", async (policy, text, sample) => {
  const dispatch = setup();
  useDesk.getState().configure({ sampleCodexSuggestions: true });
  updatePrompt(chat.id, { text });
  render(createElement(Composer, { wt, chat: { ...chat, policy }, focused: true }));
  await act(async () => { fireEvent.keyDown(field(), { key: "Enter", ctrlKey: true }); });
  const sends = dispatch.mock.calls.map(([cmd]) => cmd).filter(cmd => cmd.type === "session.send");
  expect(sends).toHaveLength(1);
  expect(sends[0].prompt).toBe(text);
  expect(sends[0].sampleSuggestion).toBe(sample);
});

it("rechecks native suggestions when permissions change, with Tab filling and Escape dismissing only", () => {
  const dispatch = setup();
  const native = { ...answer, promptSuggestion: "请执行修复" };
  useFlowStore.setState({ messagesBySession: { chat: [question, native] } });
  const view = render(createElement(Composer, { wt, chat, focused: true }));
  expect(ghost()?.getAttribute("aria-label")).toContain("执行修复");
  view.rerender(createElement(Composer, { wt, chat: { ...chat, policy: "plan_readonly" }, focused: true }));
  expect(ghost()).toBeNull();
  view.rerender(createElement(Composer, { wt, chat, focused: true }));
  expect(ghost()?.getAttribute("aria-label")).toContain("执行修复");
  fireEvent.keyDown(field(), { key: "Escape" });
  expect(ghost()).toBeNull();
  expect(field().value).toBe("");
  act(() => useFlowStore.setState({ messagesBySession: { chat: [question, { ...native, id: "new", promptSuggestion: "检查修复结果" }] } }));
  fireEvent.keyDown(field(), { key: "Tab" });
  expect(field().value).toBe("检查修复结果");
  expect(dispatch).not.toHaveBeenCalled();
});

it("keeps a prediction outside the input until plain Tab, then places the caret without sending", () => {
  const dispatch = setup();
  render(createElement(Composer, { wt, chat, focused: true }));
  const input = field();
  expect(input.value).toBe("");
  expect(ghost()).toBeTruthy();
  expect(useBuffers.getState().prompts.chat).toBeUndefined();
  fireEvent.keyDown(input, { key: "Tab", shiftKey: true });
  fireEvent.keyDown(input, { key: "Tab", ctrlKey: true });
  fireEvent.keyDown(input, { key: "Tab", repeat: true });
  expect(input.value).toBe("");
  fireEvent.compositionStart(input);
  expect(ghost()).toBeNull();
  fireEvent.keyDown(input, { key: "Tab" });
  expect(input.value).toBe("");
  fireEvent.compositionEnd(input);
  expect(ghost()).toBeTruthy();
  fireEvent.keyDown(input, { key: "Tab" });
  expect(input.value).toBe("请补充几个边界用例");
  expect(input.selectionStart).toBe(input.value.length);
  expect(ghost()).toBeNull();
  expect(dispatch).not.toHaveBeenCalled();
});

it("never overwrites a draft or reopens a dismissed suggestion for the same reply", () => {
  setup();
  const view = render(createElement(Composer, { wt, chat, focused: false }));
  expect(ghost()).toBeNull();
  view.rerender(createElement(Composer, { wt, chat, focused: true }));
  expect(ghost()).toBeTruthy();
  act(() => updatePrompt(chat.id, { text: "保留草稿" }));
  expect(ghost()).toBeNull();
  const next = { ...answer, promptSuggestion: "更晚返回的消息" };
  act(() => useFlowStore.setState({ messagesBySession: { chat: [question, next] } }));
  expect(field().value).toBe("保留草稿");
  act(() => updatePrompt(chat.id, { text: "", attachments: [{ name: "test.txt", text: "one" }] }));
  expect(ghost()).toBeNull();
  act(() => updatePrompt(chat.id, blankPrompt));
  expect(ghost()).toBeTruthy();
  fireEvent.keyDown(field(), { key: "Escape" });
  expect(ghost()).toBeNull();
  act(() => useFlowStore.setState({ messagesBySession: { chat: [question, answer] } }));
  expect(ghost()).toBeNull();
  act(() => useFlowStore.setState({ messagesBySession: { chat: [question, { ...next, id: "a2" }] } }));
  expect(ghost()).toBeTruthy();
  fireEvent.click(ghost()!);
  expect(field().value).toBe("更晚返回的消息");
});

it("remembers visible and dismissed hints across tabs, but never across sessions or servers", () => {
  setup();
  const view = render(createElement(Composer, { wt, chat, focused: true }));
  expect(ghost()).toBeTruthy();
  expect(sessionStorage.getItem("flow.promptPredictions.v1")).not.toContain("补充几个边界用例");
  fireEvent.click(screen.getByRole("button", { name: "忽略预测消息" }));
  expect(ghost()).toBeNull();
  view.unmount();
  const reopened = render(createElement(Composer, { wt, chat, focused: true }));
  expect(ghost()).toBeNull();
  act(() => useFlowStore.setState({ serverUrl: "http://other-server" }));
  expect(ghost()).toBeTruthy();
  act(() => useFlowStore.setState({ serverUrl, messagesBySession: {
    chat: [question, answer], other: [{ ...question, sessionId: "other" }, { ...answer, sessionId: "other" }],
  } }));
  expect(ghost()).toBeNull();
  reopened.rerender(createElement(Composer, { wt, chat: { ...chat, id: "other" }, focused: true }));
  expect(ghost()).toBeTruthy();
  reopened.rerender(createElement(Composer, { wt, chat, focused: true }));
  const original = [question, answer];
  const repeat = [{ ...question, id: "q2" }, { ...answer, id: "a2", promptSuggestion: "补充几个边界用例！" }];
  act(() => useFlowStore.setState({ messagesBySession: { chat: [...original, ...repeat] } }));
  expect(ghost()).toBeNull();
  const interlude = Array.from({ length: 10 }, (_, i) =>
    [{ ...question, id: "x" + i }, { ...answer, id: "y" + i, content: "已通过。" }]).flat();
  act(() => useFlowStore.setState({ messagesBySession: { chat: [...original, ...interlude.slice(0, 10), ...repeat] } }));
  expect(ghost()).toBeNull();
  act(() => useFlowStore.setState({ messagesBySession: { chat: [...original, ...interlude, ...repeat] } }));
  expect(ghost()).toBeTruthy();
});

it("does not repeat an ignored or accepted suggestion on a new turn even after the provider drops it", () => {
  const dispatch = setup();
  render(createElement(Composer, { wt, chat, focused: true }));
  expect(ghost()).toBeTruthy();
  const history = [question, answer, { ...question, id: "q2" }];
  const next = { ...answer, id: "a2" };
  act(() => useFlowStore.setState({ messagesBySession: { chat: [...history, next] } }));
  expect(ghost()).toBeNull();
  const suggested = { ...next, promptSuggestion: "请检查边框颜色" };
  act(() => useFlowStore.setState({ messagesBySession: { chat: [...history, suggested] } }));
  expect(ghost()).toBeTruthy();
  fireEvent.keyDown(field(), { key: "ArrowRight" });
  expect(field().value).toBe("请检查边框颜色");
  expect(dispatch).not.toHaveBeenCalled();
  act(() => updatePrompt(chat.id, blankPrompt));
  expect(ghost()).toBeNull();
  act(() => useFlowStore.setState({ messagesBySession: { chat: [
    ...history, next, { ...question, id: "q3" }, { ...suggested, id: "a3", promptSuggestion: "检查边框颜色。" },
  ] } }));
  expect(ghost()).toBeNull();
});

it("keeps the composer empty while sampling and when a model declines, without overriding typed text", () => {
  setup();
  const pending = { ...answer, promptSuggestion: null };
  useFlowStore.setState({ messagesBySession: { chat: [question, pending] } });
  render(createElement(Composer, { wt, chat, focused: true }));
  expect(ghost()).toBeNull();
  act(() => updatePrompt(chat.id, { text: "先保留这段" }));
  act(() => useFlowStore.setState({ messagesBySession: { chat: [
    question, { ...pending, promptSuggestion: "请补充窄窗口用例" },
  ] } }));
  expect(ghost()).toBeNull();
  expect(field().value).toBe("先保留这段");
  act(() => updatePrompt(chat.id, blankPrompt));
  expect(ghost()).toBeTruthy();
});

const request: AgentApproval = {
  id: "ask", sessionId: "chat", title: "等待回答", options: [],
  questions: [
    { header: "选择范围", question: "需要哪些检查？", multiple: true, options: [
      { label: "测试 (Recommended)", description: "覆盖边界情况", preview: "npm test" },
      { label: "类型", description: "静态检查" },
    ] },
    { header: "提交", question: "提交变更吗？", multiple: false, allowOther: false, options: [
      { label: "仅检查", description: "" }, { label: "提交", description: "" },
    ] },
  ],
};

it("separates provider-branded choices from permissions and sends the original option values in order", async () => {
  const dispatch = setup(request);
  render(createElement(AgentPrompt, { provider: "claude", request }));
  const form = screen.getByRole("form", { name: "智能体提问" });
  expect(form.dataset.provider).toBe("claude");
  expect(screen.getByText("推荐")).toBeTruthy();
  expect(screen.queryByText("npm test")).toBeNull();
  fireEvent.keyDown(form, { key: "2" });
  fireEvent.keyDown(form, { key: "1" });
  expect(screen.getByText("npm test")).toBeTruthy();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "  只读  " } });
  fireEvent.click(screen.getByRole("button", { name: /下一题/ }));
  expect(screen.queryByRole("textbox")).toBeNull();
  fireEvent.click(screen.getByRole("radio", { name: "仅检查" }));
  fireEvent.click(screen.getByRole("button", { name: /上一题/ }));
  expect(screen.getAllByRole("checkbox", { checked: true })).toHaveLength(2);
  fireEvent.click(screen.getByRole("button", { name: /下一题/ }));
  expect(dispatch).not.toHaveBeenCalled();
  fireEvent.submit(form);
  await waitFor(() => expect(dispatch).toHaveBeenCalledWith({
    type: "agents.answer", id: "ask", answers: [["测试 (Recommended)", "类型", "只读"], ["仅检查"]],
  }, expect.any(AbortSignal)));
});

it("auto-advances single choices, allows corrections and never submits the last answer implicitly", async () => {
  const dispatch = setup(request);
  const [multi, single] = request.questions!;
  render(createElement(AgentPrompt, { provider: "codex", request: { ...request, questions: [single, multi] } }));
  const form = screen.getByRole("form");
  expect(form.dataset.provider).toBe("codex");
  fireEvent.click(screen.getByRole("radio", { name: "仅检查" }));
  await screen.findByText(multi.question);
  fireEvent.keyDown(form, { key: "1" });
  expect(dispatch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "跳过问题" }));
  await waitFor(() => expect(dispatch).toHaveBeenCalledWith({ type: "agents.respond", id: "ask", optionId: null }, expect.any(AbortSignal)));
});

it("keeps the current question and answers only for the lifetime of a pending prompt", () => {
  setup(request);
  const fixture = () => render(createElement(AgentPrompt, { provider: "claude", request }));
  const first = fixture();
  fireEvent.click(screen.getByRole("checkbox", { name: /测试/ }));
  fireEvent.click(screen.getByRole("button", { name: /下一题/ }));
  fireEvent.click(screen.getByRole("radio", { name: "仅检查" }));
  first.unmount();
  retainPendingDrafts({ ...useFlowStore.getState().snapshot, agentApprovals: [request] });
  const second = fixture();
  expect(screen.getByRole("radio", { checked: true }).closest("label")?.textContent).toContain("仅检查");
  second.unmount();
  retainPendingDrafts({ ...useFlowStore.getState().snapshot, agentApprovals: [] });
  fixture();
  expect(screen.getByText(request.questions![0].question)).toBeTruthy();
  expect(screen.queryByRole("checkbox", { checked: true })).toBeNull();
});

it("uses pane height for the prompt, preserving the queue, composer and current step when switching views", () => {
  const dispatch = setup();
  const queue = { paused: true, items: ["先核对登录", "再核对支付"].map((preview, id) =>
    ({ id: String(id), preview, imageCount: 0 })) };
  const running = { ...chat, status: "running" as const, queue };
  const { container } = render(createElement("div", { className: "chat" },
    createElement("div", { className: "timeline-wrap" }), createElement(Composer, { wt, chat: running, focused: true })));
  const pane = container.querySelector<HTMLElement>(".chat")!;
  const dock = pane.querySelector<HTMLElement>(".composer-wrap")!;
  const editor = pane.querySelector<HTMLElement>(".prompt-editor")!;
  const input = field();
  act(() => updatePrompt(chat.id, { text: "保留编辑内容" }));
  Object.defineProperty(pane, "clientHeight", { value: 554 });
  Object.defineProperty(editor, "offsetHeight", { get: () => editor.hidden ? 0 : 219 });
  const change = (...agentApprovals: AgentApproval[]) => {
    const snapshot = { ...useFlowStore.getState().snapshot, agentApprovals, agentSessions: [running] };
    act(() => useFlowStore.setState({ snapshot, socketSnapshot: snapshot }));
  };
  change(request);
  expect(parseInt(dock.style.maxHeight)).toBeLessThanOrEqual(pane.clientHeight - 200);
  expect(editor.hidden).toBe(true);
  expect(screen.getByText("2 条待发 · 已暂停")).toBeTruthy();
  expect(screen.queryByRole("textbox", { name: "聊天输入框" })).toBeNull();
  const form = screen.getByRole("form");
  fireEvent.keyDown(form, { key: "2" });
  fireEvent.change(screen.getByLabelText("自定义回答 1"), { target: { value: "保留第一题" } });
  fireEvent.click(screen.getByText("下一题"));
  fireEvent.keyDown(form, { key: "1" });
  fireEvent.click(screen.getByLabelText("收起提问"));
  const restore = screen.getByRole("button", { name: /展开提问/ });
  expect(restore.textContent).toContain("第 2 / 2 题 · 提交变更吗？");
  expect(document.activeElement).toBe(restore);
  expect(editor.hidden).toBe(false);
  expect(field()).toBe(input);
  expect(input.value).toBe("保留编辑内容");
  expect([...pane.querySelectorAll(".queued-row .truncate")].map(e => e.textContent)).toEqual(["先核对登录", "再核对支付"]);
  fireEvent.click(restore);
  expect(document.activeElement).toBe(screen.getByRole("form"));
  expect(screen.getByText("第 2 / 2 题")).toBeTruthy();
  expect(screen.getByRole("radio", { checked: true, name: "仅检查" })).toBeTruthy();
  fireEvent.click(screen.getByText("上一题"));
  expect(screen.getByRole("checkbox", { checked: true, name: /类型/ })).toBeTruthy();
  expect((screen.getByLabelText("自定义回答 1") as HTMLInputElement).value).toBe("保留第一题");
  fireEvent.click(screen.getByRole("button", { name: /编辑消息/ }));
  expect(document.activeElement).toBe(input);
  fireEvent.change(input, { target: { value: "编辑后" } });
  fireEvent.click(screen.getByRole("button", { name: /展开提问/ }));
  change();
  expect(editor.hidden).toBe(false);
  expect(field().value).toBe("编辑后");
  expect(document.activeElement).toBe(input);
  expect(dispatch).not.toHaveBeenCalled();
});

it("reacts to split and receipt heights without losing the focused answer or reusing another target", async () => {
  const dispatch = setup(request);
  let measure!: () => void;
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { measure = callback; }
    observe() {}
    disconnect() {}
  });
  const { container } = render(createElement("div", { className: "chat" },
    createElement("div", { className: "timeline-wrap" }), createElement("div", { className: "decision-history" }),
    createElement("div", { className: "chat-ticket-bar" }), createElement(Composer, { wt, chat, focused: true })));
  const pane = container.querySelector<HTMLElement>(".chat")!;
  const dock = pane.querySelector<HTMLElement>(".composer-wrap")!;
  const editor = pane.querySelector<HTMLElement>(".prompt-editor")!;
  let height = 845;
  Object.defineProperty(pane, "clientHeight", { get: () => height });
  Object.defineProperty(pane.querySelector(".chat-ticket-bar"), "offsetHeight", { value: 26 });
  Object.defineProperty(pane.querySelector(".decision-history"), "offsetHeight", { value: 64 });
  Object.defineProperty(editor, "offsetHeight", { get: () => editor.hidden ? 0 : 145 });
  act(measure);
  expect(editor.hidden).toBe(false);
  const field = screen.getByLabelText("自定义回答 1") as HTMLInputElement;
  field.focus();
  fireEvent.change(field, { target: { value: "切换前的回答" } });
  height = 554;
  act(measure);
  expect(editor.hidden).toBe(true);
  expect(parseInt(dock.style.maxHeight)).toBeLessThanOrEqual(height - 26 - 64 - 200);
  expect(document.activeElement).toBe(field);
  height = 362;
  act(measure);
  fireEvent.click(screen.getByRole("button", { name: /编辑消息/ }));
  expect(dock.dataset.scrollEditor).toBe("true");
  const navigate = () => act(() => useNoticeTarget.setState({ target: {
    kind: "question", id: request.id, sessionId: chat.id, worktreeId: wt.id,
  } }));
  navigate();
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("form")));
  fireEvent.click(screen.getByLabelText("收起提问"));
  expect(screen.queryByRole("form")).toBeNull();
  navigate();
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("form")));
  height = 845;
  act(measure);
  expect(editor.hidden).toBe(false);
  expect((screen.getByLabelText("自定义回答 1") as HTMLInputElement).value).toBe("切换前的回答");
  const input = screen.getByLabelText("聊天输入框");
  input.focus();
  fireEvent.input(input, { target: { value: "仍在编辑" } });
  height = 554;
  act(measure);
  expect(editor.hidden).toBe(false);
  expect(screen.getByRole("button", { name: /展开提问/ })).toBeTruthy();
  expect(document.activeElement).toBe(input);
  expect(dispatch).not.toHaveBeenCalled();
});

it("matches progress to the targeted request and safely falls back when it disappears", () => {
  const dispatch = setup(request);
  const permission = { id: "extra", sessionId: chat.id, title: "请求操作", options: [] };
  const before = useFlowStore.getState().snapshot;
  const snapshot = { ...before, agentApprovals: [request, permission] };
  useFlowStore.setState({ snapshot, socketSnapshot: snapshot });
  render(createElement(TurnStatus, { message: { ...answer, status: "streaming" } }));
  render(createElement(Composer, { wt, chat, focused: true }));
  expect(screen.getByText("等待回答")).toBeTruthy();
  act(() => useNoticeTarget.setState({ target: { kind: "approval", id: permission.id, sessionId: chat.id, worktreeId: wt.id } }));
  expect(screen.getByText("等待你的审批")).toBeTruthy();
  expect(screen.getByLabelText("审批内容").textContent).toContain("请求操作");
  act(() => useFlowStore.setState({ snapshot: before, socketSnapshot: before }));
  expect(screen.getByText("等待回答")).toBeTruthy();
  expect(screen.getByRole("form", { name: "智能体提问" })).toBeTruthy();
  expect(dispatch).not.toHaveBeenCalled();
});

it("focuses a newly opened question without taking focus back from the next edit", async () => {
  const dispatch = setup(request);
  useNoticeTarget.setState({ target: {
    kind: "question", id: request.id, sessionId: chat.id, worktreeId: wt.id,
  } });
  render(createElement(Composer, { wt, chat, focused: true }));
  expect(document.activeElement).toBe(screen.getByRole("form"));
  const input = screen.getByRole("textbox", { name: "聊天输入框" });
  input.focus();
  fireEvent.change(input, { target: { value: "补充草稿" } });
  await act(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
  expect(document.activeElement).toBe(input);
  expect(dispatch).not.toHaveBeenCalled();
});

it("allows reviewing the entire permission payload without an action on focus or expand", () => {
  const permission = { id: "tool", sessionId: chat.id, title: "修改文件？", detail: "内容\n".repeat(400) + "末行",
    options: [{ optionId: "yes", kind: "allow_once", name: "允许一次" }] };
  const dispatch = setup(permission);
  render(createElement(Composer, { wt, chat, focused: true }));
  const content = () => screen.getByLabelText("审批内容");
  expect(content().querySelector("pre")?.textContent).toBe(permission.detail);
  fireEvent.click(screen.getByLabelText("收起审批"));
  expect(screen.queryByText("允许一次")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /展开审批/ }));
  expect(document.activeElement).toBe(content().closest(".agent-approval"));
  fireEvent.keyDown(document.activeElement!, { key: "Enter" });
  expect(content().textContent).toContain("末行");
  expect(dispatch).not.toHaveBeenCalled();
});
