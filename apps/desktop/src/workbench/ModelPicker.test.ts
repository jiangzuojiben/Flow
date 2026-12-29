// @vitest-environment happy-dom
import { createElement, useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ANTIGRAVITY_EFFORTS, DEFAULT_AGENTS, type AgentCliHealth } from "@flow/shared";
import { useFlowStore, type FlowUiState } from "../store/useFlowStore";
import { ModelPicker } from "./ModelPicker";
import { useNoticeTarget } from "./notifications";
import { AgentRow } from "./settings/AgentRow";
import type { ChatConfig } from "./tabs";

const agent: AgentCliHealth = {
  providerId: "antigravity", displayName: "Antigravity", installed: true, binaryPath: "agy",
  supportsStructuredChat: true, supportsInteractiveCli: true, supportsSessionResume: true,
  defaultModel: "first", defaultEffort: "high", models: [
    { id: "first", label: "First", efforts: ["low", "high"] },
    { id: "second", label: "Second", efforts: ANTIGRAVITY_EFFORTS },
    { id: "fixed", label: "Fixed", efforts: [] },
  ],
};

const codex: AgentCliHealth = {
  ...agent, providerId: "codex", displayName: "Codex", binaryPath: "codex", defaultModel: "regular",
  models: [
    { id: "quick", label: "Quick", efforts: ["high"], supportsFast: true },
    { id: "regular", label: "Regular", efforts: [] },
  ],
};

function renderPicker(current: AgentCliHealth, initial: Partial<ChatConfig> = {},
  dispatch = vi.fn(async () => ({ found: true })), draft = false) {
  useFlowStore.setState({ connected: true, dispatchCommand: dispatch as FlowUiState["dispatchCommand"],
    snapshot: { ...useFlowStore.getState().snapshot, installedAgents: [current], agentSettings: DEFAULT_AGENTS } });
  const change = vi.fn();
  function Picker() {
    const [config, setConfig] = useState<ChatConfig>({ providerId: current.providerId, policy: "ask", ...initial });
    return createElement(ModelPicker, { config, draft, busy: false, change: patch => {
      change(patch);
      setConfig(previous => ({ ...previous, ...patch }));
    } });
  }
  render(createElement(Picker));
  return { change, dispatch };
}

const trigger = () => screen.getByRole("button", { name: "模型和推理强度" }) as HTMLButtonElement;
const openPicker = () => fireEvent.click(trigger());

afterEach(() => {
  cleanup();
  useFlowStore.setState(useFlowStore.getInitialState(), true);
});

it("probes the selected executable and keeps the menu open to choose a model-specific level", () => {
  const { change, dispatch } = renderPicker(agent, { model: "first" }, undefined, true);
  expect(dispatch).toHaveBeenCalledWith({ type: "agents.probeModels", id: "antigravity", binaryPath: "agy" }, expect.anything());
  openPicker();
  expect(screen.queryByTitle("max")).toBeNull();
  fireEvent.click(screen.getByRole("menuitem", { name: "Second" }));
  expect(change).toHaveBeenCalledWith({ model: "second", effort: "" });
  for (const level of ANTIGRAVITY_EFFORTS) expect(screen.getByTitle(level).getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(screen.getByTitle("none"));
  expect(change).toHaveBeenLastCalledWith({ effort: "none" });
  expect(screen.queryByRole("menu")).toBeNull();
});

it("offers the same levels in settings and clears a previous effort on model selection", () => {
  const save = vi.fn(async () => true);
  render(createElement(AgentRow, { agent, expanded: true, toggle: vi.fn(), reset: vi.fn(), save,
    settings: { ...DEFAULT_AGENTS, profiles: { antigravity: { model: "second", effort: "max" } } } }));
  const effort = screen.getByRole("combobox", { name: /推理强度/ }) as HTMLSelectElement;
  expect(Array.from(effort.options, o => o.value)).toEqual(["", ...ANTIGRAVITY_EFFORTS]);
  fireEvent.change(screen.getByRole("combobox", { name: /默认模型/ }), { target: { value: "fixed" } });
  expect(save).toHaveBeenCalledWith({ kind: "profile", id: "antigravity", patch: { model: "fixed", effort: null } });
});

it("clears an explicit effort and distinguishes the inherited default from an override", () => {
  const { change } = renderPicker(agent, { effort: "low" });
  openPicker();
  expect(screen.getByTitle("low").getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "默认" }));
  expect(change).toHaveBeenCalledWith({ effort: "" });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(trigger().textContent).toContain("高");
  openPicker();
  expect(screen.getByRole("button", { name: "默认" }).getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByTitle("high").getAttribute("aria-pressed")).toBe("false");
});

it("shows the configured CLI effort ahead of the model catalog recommendation after clearing", () => {
  renderPicker({ ...codex, defaultModel: "quick", defaultEffort: "low", models: [
    { id: "quick", label: "Quick", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
  ] }, { effort: "high" });
  openPicker();
  fireEvent.click(screen.getByRole("button", { name: "默认" }));
  expect(trigger().textContent).toContain("低");
  expect(trigger().textContent).not.toContain("中");
});

it.each(["fixed", "unknown"])("offers no speculative effort levels for %s", model => {
  const { change } = renderPicker(agent, { model, effort: "max" });
  expect(trigger().textContent).not.toContain("最高");
  openPicker();
  for (const level of ANTIGRAVITY_EFFORTS) expect(screen.queryByTitle(level)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "默认" }));
  expect(change).toHaveBeenCalledWith({ effort: "" });
  openPicker();
  expect(screen.queryByText("推理强度")).toBeNull();
});

it.each([
  ["Regular", "regular"], ["使用 CLI 默认值", ""], ["指定模型", "custom"],
])("turns off Fast when selecting %s without Fast support", (name, model) => {
  const { change, dispatch } = renderPicker(codex, { model: "quick", fast: true });
  expect(dispatch).not.toHaveBeenCalled();
  expect(trigger().textContent).toContain("⚡Speed");
  openPicker();
  if (name === "指定模型") {
    fireEvent.change(screen.getByLabelText(name), { target: { value: " custom " } });
    fireEvent.click(screen.getByTitle("使用此模型"));
  } else fireEvent.click(screen.getByRole("menuitem", { name }));
  expect(change).toHaveBeenCalledWith({ model, effort: "", fast: false });
  expect(trigger().textContent).not.toContain("⚡Speed");
  openPicker();
  expect(screen.queryByRole("switch")).toBeNull();
});

it("lets the user disable Fast on a capable CLI default", () => {
  const { change } = renderPicker({ ...codex, defaultModel: "quick", defaultFast: true }, { model: "quick", fast: true });
  openPicker();
  fireEvent.click(screen.getByRole("menuitem", { name: "使用 CLI 默认值" }));
  expect(trigger().textContent).toContain("⚡Speed");
  openPicker();
  fireEvent.click(screen.getByRole("switch", { checked: true }));
  expect(change).toHaveBeenCalledWith({ fast: false });
  expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("false");
  expect(trigger().textContent).not.toContain("⚡Speed");
});

it("does not inherit default Fast on an incompatible Codex profile when switching agents", () => {
  const { change } = renderPicker(agent, {}, undefined, true);
  act(() => useFlowStore.setState(({ snapshot }) => ({ snapshot: {
    ...snapshot, installedAgents: [agent, { ...codex, defaultModel: "quick", defaultFast: true }],
    agentSettings: { ...DEFAULT_AGENTS, profiles: { codex: { model: "regular" } } },
  } })));
  openPicker();
  fireEvent.click(screen.getByTitle("Codex"));
  expect(change).toHaveBeenCalledWith(expect.objectContaining({ providerId: "codex", model: "regular", fast: false }));
  expect(screen.queryByRole("switch")).toBeNull();
});

it.each(["Escape", "outside", "trigger"])("drops the custom draft and navigation guard on %s", method => {
  const { change } = renderPicker(codex, { model: "regular" });
  openPicker();
  fireEvent.change(screen.getByLabelText("指定模型"), { target: { value: "not-saved" } });
  expect(useNoticeTarget.getState().editors.map(e => e.title)).toEqual(["指定模型"]);
  if (method === "Escape") fireEvent.keyDown(document, { key: "Escape" });
  else if (method === "outside") fireEvent.pointerDown(document.body);
  else fireEvent.click(trigger());
  expect(screen.queryByRole("menu")).toBeNull();
  expect(useNoticeTarget.getState().editors).toEqual([]);
  expect(change).not.toHaveBeenCalled();
  openPicker();
  expect((screen.getByLabelText("指定模型") as HTMLInputElement).value).toBe("regular");
});

it.each(["dsh", "gemini"] as const)("retries failed and empty probes for %s using the chat executable", async providerId => {
  const dispatch = vi.fn(async () => ({ found: true }))
    .mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ found: false });
  renderPicker({ ...agent, providerId, chatBinaryPath: "chat", models: [] }, {}, dispatch);
  openPicker();
  expect(screen.getByRole("status").textContent).toContain("正在读取");
  for (let i = 0; i < 2; i++) {
    fireEvent.click(await screen.findByRole("button", { name: "重试" }));
    expect(screen.getByRole("status").textContent).toContain("正在读取");
  }
  await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  expect(dispatch).toHaveBeenCalledTimes(3);
  expect(dispatch).toHaveBeenLastCalledWith({ type: "agents.probeModels", id: providerId, binaryPath: "chat" }, expect.anything());
  expect(screen.getByRole("menu")).toBeTruthy();
});

it("closes an open picker on disconnect and stays disabled for an unavailable agent", () => {
  const { dispatch } = renderPicker(agent);
  openPicker();
  fireEvent.change(screen.getByLabelText("指定模型"), { target: { value: "unused" } });
  act(() => useFlowStore.setState({ connected: false }));
  expect(trigger().disabled).toBe(true);
  expect(screen.queryByRole("menu")).toBeNull();
  expect(useNoticeTarget.getState().editors).toEqual([]);
  const snapshot = useFlowStore.getState().snapshot;
  act(() => useFlowStore.setState({ connected: true,
    snapshot: { ...snapshot, installedAgents: [{ ...agent, enabled: false }] } }));
  expect(trigger().disabled).toBe(true);
  expect(dispatch).toHaveBeenCalledTimes(1);
  act(() => useFlowStore.setState({ snapshot }));
  expect(trigger().disabled).toBe(false);
  expect(screen.queryByRole("menu")).toBeNull();
  expect(dispatch).toHaveBeenCalledTimes(2);
});
