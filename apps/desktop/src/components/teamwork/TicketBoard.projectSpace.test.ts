import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type { AppStateSnapshot, TeamTicketRecord } from "@flow/shared";
import { useFlowStore, useTicketScope } from "../../store/useFlowStore";
import { TeamWorkHub } from "./TeamWorkHub";
import { startTicket } from "./ticketShared";

const initial = useFlowStore.getInitialState();
const originalSnapshot = initial.snapshot;
const originalScope = useTicketScope.getInitialState().scope;

afterEach(() => {
  initial.snapshot = originalSnapshot;
  useTicketScope.getInitialState().scope = originalScope;
  useFlowStore.setState(initial);
  vi.unstubAllGlobals();
});

function boardSnapshot() {
  const projects = ["A", "B"];
  const teamTickets: TeamTicketRecord[] = [];
  for (const projectId of projects) {
    const base = { projectId, epicId: "E-01", priority: "P1" as const, useCase: "Check", acceptance: [],
      createdAt: "", updatedAt: "" };
    teamTickets.push(
      { ...base, id: "E-01-T1", title: "First " + projectId, status: projectId === "A" ? "done" : "open", dependsOn: [] },
      { ...base, id: "E-01-T2", title: "Next " + projectId, status: "open", dependsOn: ["E-01-T1"],
        agentSpec: { providerId: "mock", botId: "bot-A" } },
    );
  }
  return {
    ...originalSnapshot, teamTickets,
    projects: projects.map(id => ({ id, name: "Project " + id })),
    worktrees: projects.map(projectId => ({ projectId, id: "main-" + projectId, isMainCheckout: true, status: "ready" })),
    ticketEpics: projects.map(projectId => ({ projectId, id: "E-01", title: "Epic " + projectId })),
    roleBots: projects.map(id => ({ id: "bot-" + id, name: "Reviewer", role: "reviewer", projectIds: [id] })),
  } as AppStateSnapshot;
}

it.each(["table", "kanban"])("isolates dependencies and stale Bot assignments on the all-project %s board", mode => {
  vi.stubGlobal("localStorage", { getItem: (key: string) => key === "flow.ticketViewMode" ? mode : null });
  // Zustand's server renderer reads getInitialState, including on repeated renders.
  const snap = initial.snapshot = boardSnapshot();
  const render = () => renderToStaticMarkup(createElement(TeamWorkHub, {
    worktree: snap.worktrees[0], roleBots: snap.roleBots, teamPipelines: [], teamRooms: [],
  }));
  useTicketScope.getInitialState().scope = "all";
  const html = render();
  const end = mode === "table" ? "</tr>" : "</article>";
  const row = (id: string) => html.split(`id="formal-${id}-E-01-T2"`)[1]?.split(end)[0];
  expect(row("A")).toContain("Next A");
  expect(row("A")).toContain("Reviewer");
  expect(row("A")).not.toContain("阻塞");
  expect(row("B")).toContain("Next B");
  expect(row("B")).toContain("阻塞");
  expect(row("B")).toContain("Bot 不可用");
  expect(row("B")).not.toContain("Reviewer");
  useTicketScope.getInitialState().scope = "project";
  const scoped = render();
  expect(scoped).toContain("Next A");
  expect(scoped).not.toContain("Next B");
});

it("claims the selected ticket from its own project even when another checkout is active", async () => {
  const snapshot = boardSnapshot();
  const dispatchCommand = vi.fn().mockRejectedValue(new Error("stop after dispatch"));
  useFlowStore.setState({ snapshot, dispatchCommand });
  const ticket = snapshot.teamTickets.find(t => t.projectId === "B" && t.id === "E-01-T1")!;
  await expect(startTicket({ ...ticket, agentSpec: { providerId: "mock", botId: "bot-B" } }, snapshot.worktrees[0]))
    .rejects.toThrow("stop after dispatch");
  expect(dispatchCommand).toHaveBeenCalledWith({
    type: "ticket.claim", projectId: "B", ticketId: "E-01-T1", baseWorktreeId: "main-B",
  });
});
