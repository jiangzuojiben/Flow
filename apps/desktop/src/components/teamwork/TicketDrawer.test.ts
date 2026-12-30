/// <reference lib="dom.asynciterable" />
// @vitest-environment happy-dom
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FlowCommand, TeamTicketRecord } from "@flow/shared";
import { createFlowServer, type FlowServerHandle } from "../../../../server/src/server";
import { useFlowStore } from "../../store/useFlowStore";
import { TicketDrawer } from "./TicketDrawer";

let root: string;
let server: FlowServerHandle;
let projectCounter = 0;

beforeEach(async () => {
  localStorage.clear();
  root = mkdtempSync(join(tmpdir(), "flow-ticket-drawer-ui-"));
  server = await createFlowServer({ dataDir: join(root, "data"), port: 0 });
});

afterEach(async () => {
  vi.useRealTimers();
  cleanup();
  localStorage.clear();
  useFlowStore.setState(useFlowStore.getInitialState(), true);
  await server?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 4 });
});

async function createProject() {
  const repoPath = mkdtempSync(join(root, `drawer-proj-${++projectCounter}-`));
  const { project, mainWorktree } = await server.executeCommand({
    type: "project.import",
    repoPath,
  });
  return { project, wt: mainWorktree, projectId: project.id };
}

function mountDrawer(
  wtId: string,
  ticketId: string,
  options?: {
    autoSaveDelayMs?: number;
    onClose?: () => void;
    dispatchImpl?: (cmd: FlowCommand) => Promise<unknown>;
  },
) {
  const onClose = options?.onClose ?? vi.fn();
  const dispatchCommand = vi.fn(
    options?.dispatchImpl
      ? ((cmd => options.dispatchImpl!(cmd)) as FlowServerHandle["executeCommand"])
      : server.executeCommand
  );

  function DrawerHost({ activeTicketId }: { activeTicketId: string }) {
    const snap = useFlowStore(s => s.snapshot);
    const wt = snap.worktrees.find(w => w.id === wtId)!;
    const ticket = snap.teamTickets.find(t => t.projectId === wt.projectId && t.id === activeTicketId)!;
    const epic = snap.ticketEpics.find(e => e.projectId === wt.projectId && e.id === ticket.epicId);
    const siblings = snap.teamTickets.filter(t => t.projectId === wt.projectId && t.epicId === ticket.epicId);
    return createElement(TicketDrawer, {
      ticket,
      epic,
      siblings,
      wt,
      onClose,
      autoSaveDelayMs: options?.autoSaveDelayMs ?? 120,
    });
  }

  useFlowStore.setState({
    snapshot: server.store.getSnapshot(),
    connected: true,
    selectedWorktreeId: wtId,
    activeNav: "teamwork",
    refreshDiff: vi.fn(),
    dispatchCommand,
  });
  const unsub = server.store.subscribe((_, nextSnap) => {
    useFlowStore.setState({ snapshot: nextSnap });
  });

  const rendered = render(createElement(DrawerHost, { activeTicketId: ticketId }));
  return {
    ...rendered,
    dispatchCommand,
    onClose,
    unsub,
    switchTicket(nextTicketId: string) {
      rendered.rerender(createElement(DrawerHost, { activeTicketId: nextTicketId }));
    },
  };
}

describe("TicketDrawer E-21-T4 auto-save, status indicator, retry & switch-ticket flush", () => {
  it("auto-saves title, Markdown description & verify command on blur and after debounce with '保存中 / 已保存' status", async () => {
    const { wt, projectId } = await createProject();
    const { ticket } = await server.executeCommand({
      type: "ticket.create",
      projectId,
      title: "初始标题",
      kind: "feature",
      priority: "P1",
      useCase: "初始描述",
      verifyCommand: "",
      acceptance: ["验收通过"],
    });

    // Gate the first ticket.update promise to observe the transient 「保存中…」 indicator deterministically
    let resolveFirstUpdate!: () => void;
    let firstUpdateBlocked = true;
    const { unsub, dispatchCommand } = mountDrawer(wt.id, ticket.id, {
      autoSaveDelayMs: 60,
      dispatchImpl: async cmd => {
        if (cmd.type === "ticket.update" && firstUpdateBlocked) {
          firstUpdateBlocked = false;
          await new Promise<void>(resolve => {
            resolveFirstUpdate = resolve;
          });
        }
        return server.executeCommand(cmd);
      },
    });

    try {
      const drawer = within(screen.getByLabelText(`单子详情 ${ticket.id}`));

      // 1. Edit title -> blur triggers immediate save -> shows 「保存中…」 then 「已保存」
      const titleInput = drawer.getByLabelText("单子标题");
      fireEvent.change(titleInput, { target: { value: "失焦自动保存标题" } });
      expect(drawer.getByRole("status").textContent).toContain("待保存");

      fireEvent.blur(titleInput);
      await waitFor(() => {
        expect(drawer.getByRole("status").textContent).toContain("保存中");
      });

      await act(async () => {
        resolveFirstUpdate();
      });

      await waitFor(() => {
        expect(drawer.getByRole("status").textContent).toContain("已保存");
      });
      expect(server.store.getSnapshot().teamTickets.find(t => t.id === ticket.id)?.title).toBe("失焦自动保存标题");

      // 2. Edit Markdown description & verify command -> debounced auto-save without manual blur or click
      fireEvent.click(drawer.getByRole("button", { name: "编辑" }));
      fireEvent.change(drawer.getByLabelText("正文描述"), {
        target: { value: "### 自动保存正文\n\n- 防抖落盘" },
      });
      fireEvent.change(drawer.getByLabelText("验收命令"), {
        target: { value: "npx vitest run" },
      });

      await waitFor(() => {
        const latest = server.store.getSnapshot().teamTickets.find(t => t.id === ticket.id)!;
        expect(latest.description).toBe("### 自动保存正文\n\n- 防抖落盘");
        expect(latest.verifyCommand).toBe("npx vitest run");
      });
      await waitFor(() => {
        expect(drawer.getByRole("status").textContent).toContain("已保存");
      });

      expect(dispatchCommand).toHaveBeenCalledWith(expect.objectContaining({
        type: "ticket.update",
        projectId,
        ticketId: ticket.id,
        verifyCommand: "npx vitest run",
      }));
    } finally {
      unsub();
    }
  });

  it("shows '保存失败' with retry action on RPC failure and recovers to '已保存' on retry", async () => {
    const { wt, projectId } = await createProject();
    const { ticket } = await server.executeCommand({
      type: "ticket.create",
      projectId,
      title: "重试保存测试单",
      kind: "bug",
      priority: "P0",
      useCase: "模拟保存失败",
      acceptance: ["可重试恢复"],
    });

    let shouldFail = true;
    const { unsub } = mountDrawer(wt.id, ticket.id, {
      autoSaveDelayMs: 50,
      dispatchImpl: async cmd => {
        if (cmd.type === "ticket.update" && shouldFail) {
          throw new Error("模拟网络超时");
        }
        return server.executeCommand(cmd);
      },
    });

    try {
      const drawer = within(screen.getByLabelText(`单子详情 ${ticket.id}`));
      const titleInput = drawer.getByLabelText("单子标题");
      fireEvent.change(titleInput, { target: { value: "失败后重试的新标题" } });
      fireEvent.blur(titleInput);

      await waitFor(() => {
        expect(drawer.getByRole("status").textContent).toContain("保存失败");
      });
      expect(drawer.getByRole("alert").textContent).toContain("模拟网络超时");
      // Global error should stay cleared because inline retry handles it
      expect(useFlowStore.getState().lastError).toBeNull();

      // Now allow RPC to succeed and click 「重试」 in header status pill
      shouldFail = false;
      fireEvent.click(drawer.getByRole("button", { name: "重试" }));

      await waitFor(() => {
        expect(drawer.getByRole("status").textContent).toContain("已保存");
      });
      expect(server.store.getSnapshot().teamTickets.find(t => t.id === ticket.id)?.title).toBe("失败后重试的新标题");
    } finally {
      unsub();
    }
  });

  it("flushes pending unsaved edits before switching tickets and on drawer close without duplicating RPCs", async () => {
    const { wt, projectId } = await createProject();
    const t1: TeamTicketRecord = (await server.executeCommand({
      type: "ticket.create",
      projectId,
      title: "单子 A 原标题",
      kind: "feature",
      priority: "P1",
      useCase: "A 原描述",
      acceptance: ["ok"],
    })).ticket;
    const t2: TeamTicketRecord = (await server.executeCommand({
      type: "ticket.create",
      projectId,
      epicId: t1.epicId,
      title: "单子 B 原标题",
      kind: "task",
      priority: "P2",
      useCase: "B 原描述",
      acceptance: ["ok"],
    })).ticket;

    // Long debounce delay ensures neither edit fires via timer before switch / close
    const { unsub, switchTicket, dispatchCommand, unmount } = mountDrawer(wt.id, t1.id, {
      autoSaveDelayMs: 60_000,
    });

    try {
      const drawerA = within(screen.getByLabelText(`单子详情 ${t1.id}`));
      fireEvent.change(drawerA.getByLabelText("单子标题"), { target: { value: "单子 A 切换前改动" } });
      fireEvent.click(drawerA.getByRole("button", { name: "编辑" }));
      fireEvent.change(drawerA.getByLabelText("正文描述"), { target: { value: "单子 A 新正文" } });

      // Switch directly to ticket B without blur or timer firing
      switchTicket(t2.id);

      await waitFor(() => {
        const savedA = server.store.getSnapshot().teamTickets.find(t => t.id === t1.id)!;
        expect(savedA.title).toBe("单子 A 切换前改动");
        expect(savedA.description).toBe("单子 A 新正文");
      });

      // Ticket B displays its own untouched content
      const drawerB = within(screen.getByLabelText(`单子详情 ${t2.id}`));
      expect((drawerB.getByLabelText("单子标题") as HTMLInputElement).value).toBe("单子 B 原标题");

      // Edit Ticket B and click Close -> flushes Ticket B once, then unmount does NOT duplicate
      fireEvent.change(drawerB.getByLabelText("验收命令"), { target: { value: "npm test" } });
      fireEvent.click(drawerB.getByRole("button", { name: "关闭详情" }));
      unmount();

      await waitFor(() => {
        const savedB = server.store.getSnapshot().teamTickets.find(t => t.id === t2.id)!;
        expect(savedB.verifyCommand).toBe("npm test");
      });

      const bUpdateCalls = dispatchCommand.mock.calls.filter(
        ([cmd]) => cmd.type === "ticket.update" && cmd.ticketId === t2.id
      );
      expect(bUpdateCalls).toHaveLength(1);
    } finally {
      unsub();
    }
  });
});
