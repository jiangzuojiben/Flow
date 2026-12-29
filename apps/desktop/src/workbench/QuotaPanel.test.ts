// @vitest-environment happy-dom
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_AGENTS, type AgentProviderId, type AgentQuota, type AgentSessionRecord, type AppStateSnapshot, type WorktreeRecord } from "@flow/shared";
import { useFlowStore, type FlowUiState } from "../store/useFlowStore";
import { useOverlay } from "./actions";
import { useDesk } from "./desk";
import { StatusBar } from "./StatusBar";
import { Composer } from "./Composer";
import { accountSummary, displayedPercent, formatRelativeFetched, quotaLevel } from "./accountQuota";

afterEach(() => {
  cleanup();
  useFlowStore.setState(useFlowStore.getInitialState(), true);
  useDesk.setState(useDesk.getInitialState(), true);
  useOverlay.setState({ overlay: null });
});

function mount(prepare?: (snapshot: AppStateSnapshot) => void) {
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
  prepare?.(snapshot);
  const dispatch = vi.fn(async () => ({ settings: { ...settings, preferred: "claude", revision: 2 }, agents: snapshot.installedAgents }));
  const selectWorktree = vi.fn(), open = vi.fn();
  useDesk.setState({ open });
  useFlowStore.setState({ snapshot, connected: true, selectWorktree, dispatchCommand: dispatch as FlowUiState["dispatchCommand"] });
  render(createElement(StatusBar));
  return { dispatch, selectWorktree, open };
}

const button = (name: string | RegExp) => screen.getByRole("button", { name });

it("summarizes the limiting window and cash balances, refreshes in place and opens provider accounts", async () => {
  const { dispatch } = mount();
  fireEvent.click(button("本机智能体"));
  expect(screen.getByRole("menuitem", { name: /Codex.*7 天.*剩余 20%/ })).toBeTruthy();
  expect(screen.getByRole("menuitem", { name: /Claude.*Opus.*剩余 5%/ })).toBeTruthy();
  expect(screen.getByRole("menuitem", { name: /DeepSeek Harness.*CNY 3.50/ })).toBeTruthy();
  expect(screen.getByRole("menuitem", { name: /Kimi.*登录已过期/ })).toBeTruthy();
  fireEvent.click(button("刷新余额"));
  expect(dispatch).toHaveBeenCalledWith({ type: "agents.refreshQuotas", manual: true });
  await waitFor(() => expect(button("刷新余额")).toBeTruthy());
  fireEvent.click(screen.getByRole("menuitem", { name: "AI 提供商账户" }));
  expect(useOverlay.getState().overlay).toEqual({ type: "settings", page: "providers" });
  expect(screen.queryByRole("menu")).toBeNull();
});

function composer(providerId: AgentProviderId, withUsage = true) {
  const wt = { id: "tree", name: "Flow", path: "/flow" } as WorktreeRecord;
  const chat = { id: "chat", providerId, status: "idle", policy: "ask", surface: "chat",
    contextUsage: withUsage ? { usedTokens: 18000, windowTokens: 20000, estimated: false } : undefined,
  } as AgentSessionRecord;
  return createElement(Composer, { wt, chat, focused: true });
}

it("warns only for the current account at 10% or less, independently of session usage", () => {
  mount(snap => {
    const quota = snap.agentQuotas![0];
    quota.usedPercent = quota.buckets[1].usedPercent = 89;
  });
  const view = render(composer("codex"));
  const input = screen.getByRole("textbox", { name: "聊天输入框" });
  expect(button(/^上下文已用/).dataset.critical).toBe("true");
  expect(screen.queryByRole("button", { name: /账户额度/ })).toBeNull();
  const { snapshot } = useFlowStore.getState();
  const [codex, ...others] = snapshot.agentQuotas!;
  act(() => useFlowStore.setState({ snapshot: { ...snapshot, agentQuotas: [
    { ...codex, usedPercent: 90, buckets: [{ label: "7 天", usedPercent: 90 }] }, ...others,
  ] } }));
  const warning = button("Codex 账户额度剩余 10%");
  expect(document.activeElement).toBe(input);
  expect(warning.getAttribute("popovertarget")).not.toBe(button(/^上下文已用/).getAttribute("popovertarget"));
  expect(document.getElementById(warning.getAttribute("popovertarget")!)?.textContent).toContain("7 天 · 剩余 10%");
  view.rerender(composer("claude", false));
  expect(button("Claude 账户额度剩余 5%")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^上下文已用/ })).toBeNull();
  act(() => useDesk.getState().configure({ autoRefreshQuotas: false }));
  expect(screen.queryByRole("button", { name: /账户额度/ })).toBeNull();
});

it("keeps manual refresh available with automatic queries off and no readings", () => {
  useDesk.getState().configure({ autoRefreshQuotas: false });
  const { dispatch } = mount(snap => { snap.agentQuotas = []; });
  expect(dispatch).not.toHaveBeenCalledWith({ type: "agents.refreshQuotas" });
  fireEvent.click(button("本机智能体"));
  expect(screen.getByText("自动查询已关闭")).toBeTruthy();
  expect(screen.getByRole("menu").textContent).not.toMatch(/0%|0\.00/);
  fireEvent.click(button("刷新余额"));
  expect(dispatch).toHaveBeenCalledWith({ type: "agents.refreshQuotas", manual: true });
});

it("does not poll or show stale warnings for unsupported or disabled providers", () => {
  const { dispatch } = mount(snap => {
    const claude = snap.installedAgents[1];
    snap.installedAgents = [{ ...claude, enabled: false }, { ...claude, providerId: "pi", displayName: "Pi" }];
    snap.agentQuotas!.push({ ...snap.agentQuotas![1], providerId: "pi" });
  });
  const view = render(composer("pi"));
  expect(screen.queryByRole("button", { name: /账户额度/ })).toBeNull();
  view.rerender(composer("claude"));
  expect(screen.queryByRole("button", { name: /账户额度/ })).toBeNull();
  fireEvent.click(button("本机智能体"));
  expect(screen.getByRole("menuitem", { name: /Pi.*不支持查询/ })).toBeTruthy();
  expect(screen.queryByRole("menuitem", { name: /Claude/ })).toBeNull();
  expect(screen.queryByRole("button", { name: /^Claude ·/ })).toBeNull();
  expect(button("刷新余额").hasAttribute("disabled")).toBe(true);
  expect(dispatch).not.toHaveBeenCalledWith({ type: "agents.refreshQuotas" });
});

it("updates the strip and the open quota panel when an agent is unchecked, even if it has live sessions", () => {
  mount();
  fireEvent.click(button(/^Codex ·/));
  const { snapshot } = useFlowStore.getState();
  const change = (enabled: boolean) => act(() => useFlowStore.setState({ snapshot: {
    ...snapshot, installedAgents: snapshot.installedAgents.map(a => a.providerId === "claude" ? { ...a, enabled } : a),
  } }));
  change(false);
  expect(screen.queryByRole("button", { name: /^Claude ·/ })).toBeNull();
  expect(screen.queryByRole("button", { name: "Claude 设置" })).toBeNull();
  expect(screen.queryByText("正在构建")).toBeNull();
  change(true);
  expect(button(/^Claude ·/).querySelector("sup")?.textContent).toBe("2");
  expect(button("Claude 设置")).toBeTruthy();
});

it("ignores failed queries and empty individual currencies until all balances are exhausted", () => {
  const reading: AgentQuota = { providerId: "dsh", status: "ok", usedPercent: null, planType: null, buckets: [],
    balances: [{ currency: "CNY", amount: 0 }], fetchedAt: new Date().toISOString() };
  expect(accountSummary(reading)?.warning).toBe("余额耗尽");
  expect(accountSummary({ ...reading, balances: [...reading.balances!, { currency: "USD", amount: 1 }] })?.warning).toBeUndefined();
  expect(accountSummary({ ...reading, balances: [] })).toBeUndefined();
  expect(accountSummary({ ...reading, status: "error" })).toBeUndefined();
  expect(accountSummary({ ...reading, balances: [], usedPercent: 100 })?.warning).toBe("额度用尽");
});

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

it("toggles between used and remaining percentage modes across status bar and panel, and supports inline refresh", async () => {
  const { dispatch } = mount();
  expect(quotaLevel(79)).toBe("normal");
  expect(quotaLevel(80)).toBe("warning");
  expect(quotaLevel(90)).toBe("critical");
  expect(displayedPercent(80, "used")).toBe(80);
  expect(displayedPercent(80, "remaining")).toBe(20);
  expect(formatRelativeFetched(new Date(Date.now() - 10_000).toISOString(), Date.now())).toBe("刚刚");
  expect(formatRelativeFetched(new Date(Date.now() - 180_000).toISOString(), Date.now())).toBe("3 分钟前");

  fireEvent.click(button("刷新账户余额和额度"));
  expect(dispatch).toHaveBeenCalledWith({ type: "agents.refreshQuotas", manual: true });
  await waitFor(() => expect(button("刷新账户余额和额度").hasAttribute("disabled")).toBe(false));

  fireEvent.click(button("当前显示已用比例，点击切换为剩余比例"));
  expect(useDesk.getState().prefs.quotaDisplay).toBe("remaining");
  expect(screen.getByText("20%").dataset.level).toBe("warning");
  expect(screen.getByText("5%").dataset.level).toBe("critical");

  fireEvent.click(button(/^Claude ·/));
  expect(screen.getAllByRole("progressbar").map(el => el.getAttribute("aria-valuenow"))).toEqual(["5", "70", "20"]);
  fireEvent.click(screen.getByRole("menuitem", { name: "管理 AI 提供商账户" }));
  expect(useOverlay.getState().overlay).toEqual({ type: "settings", page: "providers" });
});

it("provides in-place refresh and account settings actions inside the chat low-balance popover", async () => {
  const { dispatch } = mount(snap => {
    snap.agentQuotas![0] = {
      providerId: "codex", usedPercent: 92, status: "ok", planType: "Plus", fetchedAt: new Date().toISOString(),
      buckets: [{ label: "7 天", usedPercent: 92, resetAt: new Date(Date.now() + 7200_000).toISOString() }],
    };
  });
  render(composer("codex"));
  const input = screen.getByRole("textbox", { name: "聊天输入框" });
  const warning = button("Codex 账户额度剩余 8%");
  const details = document.getElementById(warning.getAttribute("popovertarget")!)!;
  expect(details.textContent).toContain("7 天 · 剩余 8%");
  expect(details.textContent).toContain("后重置");
  expect(details.textContent).toContain("刚刚");

  fireEvent.click(screen.getByRole("button", { name: "刷新额度" }));
  expect(dispatch).toHaveBeenCalledWith({ type: "agents.refreshQuotas", manual: true });
  expect(document.activeElement).toBe(input);

  fireEvent.click(screen.getByRole("button", { name: "账户设置" }));
  expect(useOverlay.getState().overlay).toEqual({ type: "settings", page: "providers" });
});
