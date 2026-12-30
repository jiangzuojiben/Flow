// @vitest-environment happy-dom
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentSessionRecord, FlowCommand } from "@flow/shared";
import { useFlowStore, type FlowUiState } from "../store/useFlowStore";
import { PromptQueue } from "./PromptQueue";

afterEach(() => {
  cleanup();
  useFlowStore.setState(useFlowStore.getInitialState(), true);
});

const button = (name: string) => screen.getByRole("button", { name });
const text = "完整内容".repeat(80);
const item = { id: "pending", preview: "消息开头", imageCount: 1, revision: 2 };
const editing = { paused: true, pauseReason: "edit" as const, items: [item] };

function setup(queue: AgentSessionRecord["queue"] = { paused: false, items: [item] }) {
  const dispatch = vi.fn(async ({ operation }: Extract<FlowCommand, { type: "session.queue" }>) =>
    ({ prompt: text, imageCount: 1, revision: 2, editToken: operation.action === "edit" && !queue?.paused ? "token" : undefined }));
  useFlowStore.setState({ connected: true, connectionId: "live", dispatchCommand: dispatch as FlowUiState["dispatchCommand"] });
  const props = { connected: true, canSend: true, allowImages: true };
  const session = { id: "chat", status: "running", turn: { id: "turn" }, updatedAt: "version", queue } as AgentSessionRecord;
  const view = render(createElement(PromptQueue, { ...props, session }));
  return {
    operations: () => dispatch.mock.calls.map(([command]) => command.operation),
    changeQueue: (queue?: AgentSessionRecord["queue"]) =>
      view.rerender(createElement(PromptQueue, { ...props, session: { ...session, queue } })),
    edit: async () => {
      fireEvent.click(button("编辑待发消息"));
      const input = await screen.findByLabelText("待发消息内容");
      if (!queue?.paused) view.rerender(createElement(PromptQueue, { ...props, session: { ...session, queue: editing } }));
      return input;
    },
  };
}

it.each([false, true])("opens a read-only full body without editing or pausing (unconfirmed=%s)", async unconfirmed => {
  const { operations } = setup({ paused: unconfirmed, items: [{ ...item, unconfirmed }] });
  const trigger = button("消息开头");
  trigger.focus();
  fireEvent.click(trigger);
  const input = await screen.findByLabelText("待发消息全文") as HTMLTextAreaElement;
  expect(input.value).toBe(text);
  expect(input.readOnly).toBe(true);
  expect(document.activeElement).toBe(input);
  fireEvent.click(button("关闭"));
  expect(document.activeElement).toBe(trigger);
  expect(operations()).toEqual([{ action: "view", id: item.id, revision: 2 }]);
});

it("keeps the opened copy readable while the real queue changes and drains", async () => {
  const { operations, changeQueue: update } = setup();
  expect(screen.getByRole("status").closest(".prompt-queue")).toBeTruthy();
  fireEvent.click(button("消息开头"));
  const input = await screen.findByLabelText("待发消息全文") as HTMLTextAreaElement;
  expect(screen.getByRole("dialog").contains(screen.getByRole("status"))).toBe(true);
  expect(screen.getByRole("status").textContent).toContain("当前回合结束后依次发送");
  update({ paused: true, pauseReason: "manual", items: [item] });
  expect(screen.getByRole("status").textContent).toContain("已手动暂停");
  update({ paused: true, items: [{ ...item, revision: 3 }] });
  expect(screen.getByRole("status").textContent).toContain("消息已更新");
  update();
  expect(screen.getByRole("status").textContent).toContain("已离开队列");
  expect(input.value).toBe(text);
  expect(operations().map(op => op.action)).toEqual(["view"]);
});

it.each(["取消", "保存"])("offers keeping the pause first and sends one conditional %s operation", async action => {
  const { edit, operations } = setup();
  const input = await edit();
  expect((screen.getByLabelText("保持暂停") as HTMLInputElement).checked).toBe(true);
  fireEvent.change(input, { target: { value: "改后" } });
  fireEvent.click(screen.getByLabelText("继续原队列"));
  fireEvent.click(button(action));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(operations()).toEqual([
    { action: "edit", id: item.id, revision: 2, connectionId: "live" },
    { action: action === "保存" ? "save" : "cancel", id: item.id, resume: true, editToken: "token",
      ...(action === "保存" && { original: text, revision: 2, prompt: "改后" }) },
  ]);
});

it("keeps the pause on Escape even after choosing to continue", async () => {
  const { edit, operations } = setup();
  await edit();
  fireEvent.click(screen.getByLabelText("继续原队列"));
  fireEvent(screen.getByRole("dialog"), new Event("cancel", { cancelable: true }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(operations()[1]).toEqual({ action: "cancel", id: item.id, editToken: "token" });
});

it("drops the continuation across reconnect and keeps Ctrl+Enter as save only", async () => {
  const { edit, operations } = setup();
  const input = await edit();
  fireEvent.click(screen.getByLabelText("继续原队列"));
  act(() => useFlowStore.setState({ connectionId: "new" }));
  expect(screen.queryByLabelText("继续原队列")).toBeNull();
  fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(operations()[1]).toEqual({ action: "save", id: item.id, prompt: text, original: text, revision: 2 });
});

it("keeps a previously paused queue untouched when cancelling", async () => {
  const { edit, operations } = setup({ paused: true, pauseReason: "manual", items: [item] });
  await edit();
  expect(screen.queryByLabelText("继续原队列")).toBeNull();
  fireEvent.click(button("取消"));
  expect(operations()).toHaveLength(1);
});

it("does not restore an earlier choice to continue after an approval", async () => {
  const { edit, operations } = setup();
  await edit();
  fireEvent.click(screen.getByLabelText("继续原队列"));
  const { snapshot } = useFlowStore.getState();
  act(() => useFlowStore.setState({ snapshot: { ...snapshot, agentApprovals: [
    { sessionId: "chat", id: "ask", title: "确认", options: [] },
  ] } }));
  act(() => useFlowStore.setState({ snapshot }));
  expect(screen.queryByLabelText("继续原队列")).toBeNull();
  fireEvent.click(button("取消"));
  expect(operations()).toHaveLength(1);
});

it("preserves unsaved text for copying if the item disappears and blocks saving into the next queue", async () => {
  const { edit, changeQueue, operations } = setup();
  const input = await edit() as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: "保留本次编辑" } });
  changeQueue(undefined);
  expect(input.value).toBe("保留本次编辑");
  expect(input.readOnly).toBe(true);
  expect(screen.queryByLabelText("继续原队列")).toBeNull();
  changeQueue({ ...editing, items: [{ ...item, id: "new" }] });
  expect((button("保存") as HTMLButtonElement).disabled).toBe(true);
  fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
  fireEvent.click(button("取消"));
  expect(operations()).toHaveLength(1);
});
