// @vitest-environment happy-dom
import { createElement } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ANTIGRAVITY_EFFORTS, DEFAULT_AGENTS, type AgentCliHealth } from "@flow/shared";
import { useFlowStore, type FlowUiState } from "../store/useFlowStore";
import { ModelPicker } from "./ModelPicker";
import { AgentRow } from "./settings/AgentRow";

const agent: AgentCliHealth = {
  providerId: "antigravity", displayName: "Antigravity", installed: true, binaryPath: "agy",
  supportsStructuredChat: true, supportsInteractiveCli: true, supportsSessionResume: true,
  defaultModel: "first", defaultEffort: "high", models: [
    { id: "first", label: "First", efforts: ["low", "high"] },
    { id: "second", label: "Second", efforts: ANTIGRAVITY_EFFORTS },
    { id: "fixed", label: "Fixed", efforts: [] },
  ],
};

afterEach(() => {
  cleanup();
  useFlowStore.setState(useFlowStore.getInitialState(), true);
});

it("probes the selected executable and keeps the menu open to choose a model-specific level", () => {
  const dispatch = vi.fn(async () => ({ found: true }));
  useFlowStore.setState({ connected: true, dispatchCommand: dispatch as FlowUiState["dispatchCommand"],
    snapshot: { ...useFlowStore.getState().snapshot, installedAgents: [agent], agentSettings: DEFAULT_AGENTS } });
  const change = vi.fn();
  const picker = (model: string) => createElement(ModelPicker, {
    draft: true, busy: false, change, config: { providerId: "antigravity", policy: "ask", model },
  });
  const view = render(picker("first"));
  expect(dispatch).toHaveBeenCalledWith({ type: "agents.probeModels", id: "antigravity", binaryPath: "agy" }, expect.anything());
  fireEvent.click(screen.getByRole("button", { name: "模型和推理强度" }));
  expect(screen.queryByTitle("max")).toBeNull();
  fireEvent.click(screen.getByRole("menuitem", { name: "Second" }));
  expect(change).toHaveBeenCalledWith({ model: "second", effort: "" });
  view.rerender(picker("second"));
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
