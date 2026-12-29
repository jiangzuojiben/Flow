// @vitest-environment happy-dom
import { createElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectRecord, TeamTicketRecord, TicketEpicRecord, WorktreeRecord } from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { useBuffers, useDesk } from "../../workbench/desk";
import { TicketBoard } from "./TicketBoard";

const dates = { createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };

function makeProject(id: string, name: string): ProjectRecord {
  return { id, name, repoPath: `/${id}`, defaultBranch: "main", isGitRepo: true, ...dates };
}

function makeWorktree(id: string, projectId: string, branch = "main", isMainCheckout = true): WorktreeRecord {
  return {
    id, projectId, name: branch, path: `/${projectId}/${branch}`,
    branch, baseRef: "main", baseCommit: "abc12345", isMainCheckout, status: "ready", ...dates,
  };
}

function makeEpic(id: string, projectId: string, title = "母单"): TicketEpicRecord {
  return { id, projectId, title, summary: "摘要", createdBy: "Alice", ...dates };
}

function makeTicket(id: string, projectId: string, epicId: string, extra: Partial<TeamTicketRecord> = {}): TeamTicketRecord {
  return {
    id, projectId, epicId, title: `标题 ${id}`, priority: "P1", status: "open",
    useCase: `用例 ${id}`, dependsOn: [],
    acceptance: [{ id: `chk-${id}`, text: "验收通过", checked: false }],
    ...dates,
    ...extra,
  };
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  useFlowStore.setState(useFlowStore.getInitialState(), true);
  useDesk.setState(useDesk.getInitialState(), true);
  useBuffers.setState(useBuffers.getInitialState(), true);
});

describe("TicketBoard batch claim", () => {
  it("selects multiple claimable tickets in table view, dispatches ticket.claim.batch, and prepares sessions without leaving board", async () => {
    const project = makeProject("p1", "Flow");
    const mainWt = makeWorktree("wt-1", "p1");
    const epic = makeEpic("E-05", "p1", "类型区分");
    const t1 = makeTicket("E-05-T1", "p1", "E-05");
    const t2 = makeTicket("E-05-T2", "p1", "E-05");
    const t3 = makeTicket("E-05-T3", "p1", "E-05", { dependsOn: ["E-05-T1"] });
    const t4 = makeTicket("E-05-T4", "p1", "E-05", { status: "done" });

    const wt1 = makeWorktree("wt-t1", "p1", "flow/ticket-e-05-t1", false);
    const wt2 = makeWorktree("wt-t2", "p1", "flow/ticket-e-05-t2", false);
    const batchCalls: unknown[] = [];
    const dispatchCommand = vi.fn().mockImplementation(async (cmd: { type: string }) => {
      if (cmd.type === "ticket.claim.batch") {
        batchCalls.push(cmd);
        return {
          claimed: [
            { ticket: { ...t1, status: "in_progress", worktreeId: wt1.id, sessionId: "sess-1" }, worktree: wt1, session: { id: "sess-1" } },
            { ticket: { ...t2, status: "in_progress", worktreeId: wt2.id, sessionId: "sess-2" }, worktree: wt2, session: { id: "sess-2" } },
          ],
          failed: [],
        };
      }
      return {};
    });

    useFlowStore.setState({
      activeNav: "teamwork",
      selectedWorktreeId: mainWt.id,
      dispatchCommand,
      snapshot: {
        ...useFlowStore.getState().snapshot,
        projects: [project],
        worktrees: [mainWt],
        installedAgents: [{
          providerId: "codex", displayName: "Codex", installed: true,
          supportsStructuredChat: true, supportsInteractiveCli: true, supportsSessionResume: true,
        }],
        teamHub: {
          paired: false, connected: false,
          self: { id: "u1", name: "Alice", handle: "alice", online: true, lastSeenAt: dates.updatedAt },
          members: [],
        },
      },
    });

    render(createElement(TicketBoard, {
      wt: mainWt,
      scope: "project",
      epics: [epic],
      tickets: [t1, t2, t3, t4],
      temps: [],
    }));

    // Arbitrary selection is unlocked: blocked (T3) and done (T4) tickets can also be checked.
    expect((screen.getByLabelText("选择单子 E-05-T3") as HTMLInputElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: /已隐藏 1 张已完成子单 · 展开/ }));
    expect((screen.getByLabelText("选择单子 E-05-T4") as HTMLInputElement).disabled).toBe(false);

    fireEvent.click(screen.getByLabelText("选择单子 E-05-T1"));
    fireEvent.click(screen.getByLabelText("选择单子 E-05-T2"));
    fireEvent.click(screen.getByLabelText("选择单子 E-05-T3"));
    fireEvent.click(screen.getByLabelText("选择单子 E-05-T4"));

    // Clicking checkboxes must not open the side details drawer.
    expect(screen.queryByRole("complementary", { name: /单子详情/ })).toBeNull();

    // Floating bar shows 4 selected total, while batch claim targets only the 2 claimable tickets.
    const batchBar = screen.getByRole("region", { name: "批量操作浮动工具栏" });
    expect(batchBar.textContent).toContain("已选 4 项");
    const batchBtn = screen.getByRole("button", { name: /批量认领开工 \(2\)/ });
    fireEvent.click(batchBtn);

    await waitFor(() => expect(batchCalls).toHaveLength(1));
    expect(batchCalls[0]).toEqual(expect.objectContaining({
      type: "ticket.claim.batch",
      projectId: "p1",
      ticketIds: ["E-05-T1", "E-05-T2"],
      baseWorktreeId: mainWt.id,
      providerId: "codex",
    }));

    await waitFor(() => expect(useFlowStore.getState().sessionNotice).toContain("已批量认领 2 张单子"));
    expect(useFlowStore.getState().activeNav).toBe("teamwork");
    expect(useDesk.getState().layouts[wt1.id].groups[0].tabs).toContainEqual({ kind: "session", id: "sess-1" });
    expect(useDesk.getState().layouts[wt2.id].groups[0].tabs).toContainEqual({ kind: "session", id: "sess-2" });
    expect(useBuffers.getState().prompts["sess-1"]?.text).toContain("[E-05-T1 · 需求 · P1]");
    expect(useBuffers.getState().prompts["sess-2"]?.text).toContain("[E-05-T2 · 需求 · P1]");
  });

  it("supports select-all in kanban view and cross-project batch claiming", async () => {
    const p1 = makeProject("p1", "Alpha");
    const p2 = makeProject("p2", "Beta");
    const wt1 = makeWorktree("wt-p1", "p1");
    const wt2 = makeWorktree("wt-p2", "p2");
    const e1 = makeEpic("E-01", "p1", "Alpha Epic");
    const e2 = makeEpic("E-02", "p2", "Beta Epic");
    const t1 = makeTicket("E-01-T1", "p1", "E-01");
    const t2 = makeTicket("E-02-T1", "p2", "E-02");

    const batchCalls: Array<{ type: string; projectId: string; ticketIds: string[]; baseWorktreeId?: string }> = [];
    const dispatchCommand = vi.fn().mockImplementation(async (cmd: { type: string; projectId?: string; ticketIds?: string[]; baseWorktreeId?: string }) => {
      if (cmd.type === "ticket.claim.batch") {
        batchCalls.push(cmd as { type: string; projectId: string; ticketIds: string[]; baseWorktreeId?: string });
        if (cmd.projectId === "p1") {
          return {
            claimed: [{ ticket: { ...t1, status: "in_progress" }, worktree: wt1, session: { id: "s1" } }],
            failed: [],
          };
        }
        return {
          claimed: [],
          failed: [{ ticketId: "E-02-T1", reason: "此单已指派给 Bob，请先改派" }],
        };
      }
      return {};
    });

    useFlowStore.setState({
      activeNav: "teamwork",
      selectedWorktreeId: wt1.id,
      dispatchCommand,
      snapshot: {
        ...useFlowStore.getState().snapshot,
        projects: [p1, p2],
        worktrees: [wt1, wt2],
        installedAgents: [{
          providerId: "codex", displayName: "Codex", installed: true,
          supportsStructuredChat: true, supportsInteractiveCli: true, supportsSessionResume: true,
        }],
      },
    });

    render(createElement(TicketBoard, {
      wt: wt1,
      scope: "all",
      epics: [e1, e2],
      tickets: [t1, t2],
      temps: [],
    }));

    fireEvent.click(screen.getByRole("button", { name: "看板" }));
    fireEvent.click(screen.getByLabelText("全选待认领列单子"));

    fireEvent.click(screen.getByRole("button", { name: /批量认领开工 \(2\)/ }));

    await waitFor(() => expect(batchCalls).toHaveLength(2));
    expect(batchCalls[0]).toEqual(expect.objectContaining({
      type: "ticket.claim.batch",
      projectId: "p1",
      ticketIds: ["E-01-T1"],
      baseWorktreeId: wt1.id,
    }));
    expect(batchCalls[1]).toEqual(expect.objectContaining({
      type: "ticket.claim.batch",
      projectId: "p2",
      ticketIds: ["E-02-T1"],
      baseWorktreeId: wt2.id,
    }));

    await waitFor(() => {
      const msg = useFlowStore.getState().sessionNotice ?? "";
      expect(msg).toContain("已批量认领 1 张单子");
      expect(msg).toContain("1 张未能认领");
    });
  });
});
