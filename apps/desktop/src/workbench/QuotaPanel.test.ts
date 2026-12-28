// @vitest-environment happy-dom
import { createElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_AGENTS, type AgentProviderId, type AppStateSnapshot } from "@flow/shared";
import { useFlowStore, type FlowUiState } from "../store/useFlowStore";
import { useOverlay } from "./actions";
import { useDesk } from "./desk";
import { StatusBar } from "./StatusBar";

afterEach(() => {
  cleanup();
  useFlowStore.setState(useFlowStore.getInitialState(), true);
  useDesk.setState(useDesk.getInitialState(), true);
  useOverlay.setState({ overlay: null });
});

function mount() {
  const fetchedAt = new Date().toISOString();
  const settings = { ...DEFAULT_AGENTS, revision: 1, preferred: "codex" as const };
  const installed = (providerId: AgentProviderId, displayName: string) => ({
    providerId, displayName, installed: true, supportsInteractiveCli: true, supportsSessionResume: true, supportsStructuredChat: true,
  });
  const snapshot: AppStateSnapshot = {
    ...useFlowStore.getState().snapshot, agentSettings: settings,
    installedAgents: [installed("codex", "Codex"), installed("claude", "Claude"), installed("dsh", "DeepSeek Harness"),
      installed("kimi", "Kimi"), installed("mock", "Mock"), { ...installed("gemini", "Gemini"), installed: false }],
    agentQuotas: [
      { providerId: "codex", usedPercent: 80, status: "ok", planType: "Plus", fetchedAt, buckets: [
        { label: "5 小时", usedPercent: 30, resetAt: new Date(Date.now() + 3600_000).toISOString() },
        { label: "7 天", usedPercent: 80 },
      ] },
      { providerId: "claude", usedPercent: 95, status: "ok", planType: "Max", fetchedAt,
        buckets: [{ label: "Opus", usedPercent: 95 }] },
      { providerId: "dsh", usedPercent: null, status: "ok", planType: "按量付费", buckets: [],
        balances: [{ currency: "CNY", amount: 3.5 }], fetchedAt },
      { providerId: "kimi", usedPercent: null, status: "expired", planType: null, buckets: [], fetchedAt },
    ],
    agentSessions: [
      { id: "run", providerId: "claude", worktreeId: "other", title: "正在构建", status: "running", surface: "chat" },
      { id: "cli", providerId: "claude", title: "活动终端", status: "idle", surface: "cli" },
      { id: "idle", providerId: "claude", title: "闲置会话", status: "idle", surface: "chat" },
    ] as AppStateSnapshot["agentSessions"],
    terminals: [{ status: "running", linkedAgentSessionId: "cli" }] as AppStateSnapshot["terminals"],
  };
  const dispatch = vi.fn(async () => ({ settings: { ...settings, preferred: "claude", revision: 2 }, agents: snapshot.installedAgents }));
  const selectWorktree = vi.fn(), open = vi.fn();
  useDesk.setState({ open });
  useFlowStore.setState({ snapshot, connected: true, selectWorktree, dispatchCommand: dispatch as FlowUiState["dispatchCommand"] });
  render(createElement(StatusBar));
  return { dispatch, selectWorktree, open };
}

const button = (name: string | RegExp) => screen.getByRole("button", { name });

it("shows used percentages, thresholds, balance fallback and the live session badge", () => {
  mount();
  expect(screen.getByText("80%").dataset.level).toBe("warning");
  expect(screen.getByText("95%").dataset.level).toBe("critical");
  expect(button(/^Claude ·/).querySelector("sup")?.textContent).toBe("2");
  expect(button(/^DeepSeek/).textContent).toBe("—");
  expect(button(/^Kimi/).textContent).toBe("—");
  expect(screen.queryByRole("button", { name: /Mock|Gemini/ })).toBeNull();
  fireEvent.click(button(/^Claude ·/));
  expect(screen.getAllByRole("progressbar").map(el => el.getAttribute("aria-valuenow"))).toEqual(["95", "30", "80"]);
  expect(screen.getByText("CNY 3.50")).toBeTruthy();
  expect(screen.getByText(/登录已过期/)).toBeTruthy();
  expect(screen.getByText("Plus")).toBeTruthy();
  expect(screen.getByText(/后重置/)).toBeTruthy();
  expect(screen.queryByText("闲置会话")).toBeNull();
  fireEvent.click(button("Claude 设置"));
  expect(useOverlay.getState().overlay).toEqual({ type: "settings", agent: "claude" });
  expect(screen.queryByRole("menu")).toBeNull();
});

it("refreshes, changes the default and jumps directly to the running conversation", async () => {
  const { dispatch, selectWorktree, open } = mount();
  expect(dispatch).toHaveBeenCalledWith({ type: "agents.refreshQuotas" });
  fireEvent.click(button(/^Codex ·/));
  fireEvent.click(button("刷新配额"));
  expect(dispatch).toHaveBeenCalledWith({ type: "agents.refreshQuotas", manual: true });
  fireEvent.click(button("将 Claude 设为默认"));
  await waitFor(() => expect(useFlowStore.getState().snapshot.agentSettings?.preferred).toBe("claude"));
  expect(dispatch).toHaveBeenCalledWith({ type: "agents.update", change: { kind: "defaults", patch: { preferred: "claude" } },
    confirmFullAccess: false });
  fireEvent.click(button(/正在构建/));
  expect(selectWorktree).toHaveBeenCalledWith("other");
  expect(open).toHaveBeenCalledWith("other", { kind: "session", id: "run" });
  expect(screen.queryByRole("menu")).toBeNull();
});
