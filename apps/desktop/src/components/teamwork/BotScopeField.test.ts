import { describe, expect, it, vi } from "vitest";
import type { AppStateSnapshot, ProjectRecord, RoleBotRecord } from "@flow/shared";
import { useFlowStore } from "../../store/useFlowStore";
import { botChat, materialize, newChat } from "../../workbench/actions";
import { agentForProject, botsForWorktree } from "../../workbench/desk";
import { botScopePlan, initialBotScope } from "./BotScopeField";

const projects = [{ id: "a" }, { id: "b" }] as ProjectRecord[];
const shared = { projectIds: ["a", "b"], shareState: "shared" as const };

describe("Bot project visibility and mirror authorization", () => {
  it("keeps new and legacy Bots private, including when a scope is specified", () => {
    for (const bot of [undefined, {}, { projectIds: [] }, { projectIds: ["a", "b"] }]) {
      const plan = botScopePlan(bot, initialBotScope(bot), projects);
      expect(plan.save).toEqual({ projectIds: bot?.projectIds ?? [], shareState: "private" });
      expect(plan.writes).toHaveLength(0);
    }
  });

  it("never widens an incomplete selection to global or grants writes without confirmation", () => {
    for (const projectIds of [null, [], ["missing"], ["a", "missing"]]) {
      expect(botScopePlan(undefined, { projectIds, shared: true, confirmed: true }, projects).save).toBeUndefined();
    }
    expect(botScopePlan(undefined, { projectIds: [], shared: false }, projects).save).toBeUndefined();
    const scope = { projectIds: ["a", "b"], shared: true };
    expect(botScopePlan(undefined, scope, projects).save).toBeUndefined();
    const plan = botScopePlan(undefined, { ...scope, confirmed: true }, projects);
    expect(plan.writes).toEqual(projects);
    expect(plan.save).toEqual(shared);
  });

  it("separates updates from stopped mirrors and keeps files unless cleanup is confirmed", () => {
    const scope = { projectIds: ["a"], shared: true, confirmed: true };
    const narrowed = botScopePlan(shared, scope, projects);
    expect(narrowed.writes).toEqual([projects[0]]);
    expect(narrowed.stops).toEqual([projects[1]]);
    expect(narrowed.save).not.toHaveProperty("confirmDeleteMirror");
    const off = { projectIds: null, shared: false };
    expect(botScopePlan(shared, off, projects).save).toEqual({ projectIds: [], shareState: "private" });
    expect(botScopePlan(shared, { ...off, cleanup: true }, projects).save).toBeUndefined();
    const cleanup = botScopePlan(shared, { ...off, cleanup: true, confirmed: true }, projects);
    expect(cleanup.stops).toEqual(projects);
    expect(cleanup.save?.confirmDeleteMirror).toBe(true);
  });

  it("drops inaccessible Bot assignments while keeping valid roles and direct agent choices", () => {
    const snap = {
      worktrees: [{ id: "first", projectId: "a" }, { id: "second", projectId: "b" }],
      roleBots: [{ id: "global" }, { id: "both", ...shared }, { id: "one", projectIds: ["a"] }],
    } as AppStateSnapshot;
    expect(botsForWorktree(snap, "first").map(b => b.id)).toEqual(["global", "both", "one"]);
    expect(botsForWorktree(snap, "second").map(b => b.id)).toEqual(["global", "both"]);
    expect(botsForWorktree(snap, null).map(b => b.id)).toEqual(["global"]);
    const agent = { providerId: "codex", model: "local" } as const;
    expect(agentForProject(snap, "b", { ...agent, botId: "one" })).toBeUndefined();
    expect(agentForProject(snap, "b", { ...agent, botId: "removed" })).toBeUndefined();
    expect(agentForProject(snap, "b", { ...agent, botId: "both" })?.botId).toBe("both");
    expect(agentForProject(snap, "b", agent)).toBe(agent);
  });

  it("rechecks stale chat actions and drafts against the current worktree before launching", async () => {
    const initial = useFlowStore.getState();
    const stale = { id: "one", projectIds: ["a", "b"] } as RoleBotRecord;
    const dispatchCommand = vi.fn();
    const snapshot = {
      ...initial.snapshot, worktrees: [{ id: "second", projectId: "b" }],
      roleBots: [{ ...stale, projectIds: ["a"] }],
    } as AppStateSnapshot;
    useFlowStore.setState({ snapshot, selectedWorktreeId: "second", dispatchCommand });
    try {
      newChat(undefined, stale);
      expect(useFlowStore.getState().sessionNotice).toContain("不可使用");
      useFlowStore.getState().setSessionNotice(null);
      botChat(stale);
      expect(useFlowStore.getState().sessionNotice).toContain("不可使用");
      await expect(materialize("second", {
        id: "draft", kind: "draft", botId: stale.id, providerId: "codex", policy: "plan_readonly",
      }, "chat")).rejects.toThrow("不可使用");
      expect(dispatchCommand).not.toHaveBeenCalled();
    } finally {
      useFlowStore.setState(initial);
    }
  });
});
