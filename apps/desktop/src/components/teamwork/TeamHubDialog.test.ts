/// <reference lib="dom.asynciterable" />
// @vitest-environment happy-dom
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  evaluateTeamHubVersionWarning,
  EXPECTED_HUB_SCHEMA_VERSION,
  type TeamHubStatus,
  type TeamMemberRecord,
} from "@flow/shared";
import { createFlowServer, type FlowServerHandle } from "../../../../server/src/server";
import { useFlowStore, useTicketScope } from "../../store/useFlowStore";
import { useOverlay } from "../../workbench/actions";
import { HubBadge, TeamHubDialog } from "./TeamHubDialog";
import { TeamWorkHub } from "./TeamWorkHub";

let root: string;
let server: FlowServerHandle;
let projectCounter = 0;

const alice: TeamMemberRecord = {
  id: "m-alice",
  name: "Alice",
  handle: "alice",
  avatarIndex: 0,
  online: true,
  lastSeenAt: "2026-01-01T00:00:00.000Z",
};

const bob: TeamMemberRecord = {
  id: "m-bob",
  name: "Bob",
  handle: "bob",
  avatarIndex: 1,
  online: true,
  lastSeenAt: "2026-01-01T00:00:00.000Z",
};

function makeHubStatus(overrides: Partial<TeamHubStatus>): TeamHubStatus {
  return {
    paired: true,
    connected: true,
    serverUrl: "http://192.168.1.50:4318",
    hubName: "Flow Team Hub",
    self: alice,
    members: [alice, bob],
    expectedSchemaVersion: EXPECTED_HUB_SCHEMA_VERSION,
    ...overrides,
  };
}

beforeEach(async () => {
  localStorage.clear();
  root = mkdtempSync(join(tmpdir(), "flow-team-hub-ui-"));
  server = await createFlowServer({ dataDir: join(root, "data"), port: 0 });
});

afterEach(async () => {
  cleanup();
  localStorage.clear();
  useFlowStore.setState(useFlowStore.getInitialState(), true);
  useOverlay.setState({ overlay: null });
  useTicketScope.setState({ scope: "project" });
  await server?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 4 });
});

async function seedProjectWithHub(teamHub: TeamHubStatus) {
  const repoPath = mkdtempSync(join(root, `proj-${++projectCounter}-`));
  const { mainWorktree } = await server.executeCommand({
    type: "project.import",
    repoPath,
  });
  const baseSnap = server.store.getSnapshot();
  useFlowStore.setState({
    snapshot: { ...baseSnap, teamHub },
    connected: true,
    selectedWorktreeId: mainWorktree.id,
    activeNav: "teamwork",
    refreshDiff: vi.fn(),
    dispatchCommand: vi.fn(server.executeCommand),
  });
  return mainWorktree;
}

describe("TeamWorkHub & TeamHubDialog remote Hub version mismatch alerts", () => {
  it("shows prominent upgrade banners in TeamWorkHub topbar, HubBadge and TeamHubDialog for a legacy unversioned Hub", async () => {
    const legacyHub = makeHubStatus({
      hubVersion: undefined,
      hubSchemaVersion: undefined,
      versionWarning: evaluateTeamHubVersionWarning(undefined, undefined, EXPECTED_HUB_SCHEMA_VERSION),
    });
    const wt = await seedProjectWithHub(legacyHub);
    const snap = useFlowStore.getState().snapshot;

    render(
      createElement("div", null,
        createElement(TeamWorkHub, {
          worktree: wt,
          roleBots: snap.roleBots,
          teamPipelines: snap.teamPipelines,
          teamRooms: snap.teamRooms,
        }),
        createElement(TeamHubDialog),
      ),
    );

    const alerts = screen.getAllByRole("alert");
    const topbarAlert = alerts.find(el => el.getAttribute("data-hub-version-warning") === "topbar");
    const dialogAlert = alerts.find(el => el.getAttribute("data-hub-version-warning") === "dialog");
    expect(topbarAlert).toBeDefined();
    expect(dialogAlert).toBeDefined();

    expect(topbarAlert!.textContent).toContain("旧版");
    expect(topbarAlert!.textContent).toContain("未返回协议版本");
    expect(topbarAlert!.textContent).toContain("缺陷类别");
    expect(topbarAlert!.textContent).toContain("评论");
    expect(topbarAlert!.textContent).toContain("标签");
    expect(topbarAlert!.textContent).toContain("update-hub.ps1");

    expect(dialogAlert!.textContent).toContain("未知版本（旧版 Hub）");
    expect(dialogAlert!.textContent).toContain(`schema v${EXPECTED_HUB_SCHEMA_VERSION}`);
    expect(dialogAlert!.textContent).toContain("flow-hub-standalone.mjs");
    expect(dialogAlert!.textContent).toContain("pwsh -ExecutionPolicy Bypass -File .\\update-hub.ps1");

    const badge = screen.getByRole("button", { name: /Hub 版本落后 · 需升级/ });
    expect(badge.getAttribute("data-warning")).toBe("true");

    fireEvent.click(within(topbarAlert!).getByRole("button", { name: "查看升级指引" }));
    expect(useOverlay.getState().overlay).toEqual({ type: "teamHub" });
  });

  it("shows outdated version and schema mismatch details for a Hub with lower schemaVersion", async () => {
    const outdatedHub = makeHubStatus({
      hubVersion: "0.1.7",
      hubSchemaVersion: 1,
      versionWarning: evaluateTeamHubVersionWarning("0.1.7", 1, EXPECTED_HUB_SCHEMA_VERSION),
    });
    const wt = await seedProjectWithHub(outdatedHub);
    const snap = useFlowStore.getState().snapshot;

    render(
      createElement("div", null,
        createElement(TeamWorkHub, {
          worktree: wt,
          roleBots: snap.roleBots,
          teamPipelines: snap.teamPipelines,
          teamRooms: snap.teamRooms,
        }),
        createElement(TeamHubDialog),
      ),
    );

    const alerts = screen.getAllByRole("alert");
    const topbarAlert = alerts.find(el => el.getAttribute("data-hub-version-warning") === "topbar")!;
    const dialogAlert = alerts.find(el => el.getAttribute("data-hub-version-warning") === "dialog")!;

    expect(topbarAlert.textContent).toContain("v0.1.7");
    expect(topbarAlert.textContent).toContain("schema v1");
    expect(topbarAlert.textContent).toContain(`schema v${EXPECTED_HUB_SCHEMA_VERSION}`);

    expect(dialogAlert.textContent).toContain("v0.1.7");
    expect(dialogAlert.textContent).toContain("schema v1");
    expect(dialogAlert.textContent).toContain("缺陷类别");
    expect(dialogAlert.textContent).toContain("升级引导");
  });

  it("hides warning banners and shows normal sync status for a matching-version Hub, and clears live after upgrade", async () => {
    const outdatedHub = makeHubStatus({
      hubVersion: "0.1.7",
      hubSchemaVersion: 1,
      versionWarning: evaluateTeamHubVersionWarning("0.1.7", 1, EXPECTED_HUB_SCHEMA_VERSION),
    });
    const wt = await seedProjectWithHub(outdatedHub);
    const snap = useFlowStore.getState().snapshot;

    function CombinedHarness() {
      const currentSnap = useFlowStore(s => s.snapshot);
      return createElement("div", null,
        createElement(TeamWorkHub, {
          worktree: wt,
          roleBots: snap.roleBots,
          teamPipelines: snap.teamPipelines,
          teamRooms: snap.teamRooms,
        }),
        createElement(HubBadge, { hub: currentSnap.teamHub }),
        createElement(TeamHubDialog),
      );
    }

    render(createElement(CombinedHarness));
    expect(screen.getAllByRole("alert").filter(el => el.hasAttribute("data-hub-version-warning"))).toHaveLength(2);

    // Simulate Hub restarting and reconnecting on matching version
    const upgradedHub = makeHubStatus({
      hubVersion: "0.1.9",
      hubSchemaVersion: EXPECTED_HUB_SCHEMA_VERSION,
      expectedSchemaVersion: EXPECTED_HUB_SCHEMA_VERSION,
      versionWarning: undefined,
    });
    act(() => {
      const prev = useFlowStore.getState().snapshot;
      useFlowStore.setState({ snapshot: { ...prev, teamHub: upgradedHub } });
    });

    expect(screen.queryAllByRole("alert").filter(el => el.hasAttribute("data-hub-version-warning"))).toHaveLength(0);
    expect(screen.queryByRole("button", { name: /Hub 版本落后/ })).toBeNull();
    expect(screen.getAllByRole("button", { name: /已连 Hub · 在线 2 人/ }).length).toBeGreaterThanOrEqual(1);
    const statusBanner = screen.getByRole("status");
    expect(statusBanner.textContent).toContain("协议版本匹配");
    expect(statusBanner.textContent).toContain("v0.1.9");
    expect(statusBanner.textContent).toContain(`schema v${EXPECTED_HUB_SCHEMA_VERSION}`);
  });
});
