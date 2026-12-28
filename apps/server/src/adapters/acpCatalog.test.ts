import { describe, expect, it } from "vitest";
import { ANTIGRAVITY_EFFORTS } from "@flow/shared";
import { readCatalog } from "./acpCatalog.js";
import { modelRoster, parseAntigravityModels } from "./cliHealth.js";

describe("Antigravity catalogs", () => {
  it("joins ACP base IDs to their own legacy variants, leaving standalone models alone", () => {
    const result = readCatalog({
      configOptions: [
        { id: "model", currentValue: "neon", options: [
          { value: "neon", name: "Neon" }, { group: "others", options: [
            { value: "carbon", name: "Carbon" }, { value: "carbon" }, { value: "orchestrator" },
          ] },
        ] },
        { id: "thought_level", currentValue: "xhigh", options: ["low", "xhigh", "low"].map(value => ({ value })) },
      ],
      models: { currentModelId: "neon-xhigh", availableModels: [
        { modelId: "neon-xhigh" }, { modelId: "carbon-max" }, { modelId: "carbon-none" },
        { modelId: "orchestrator" }, { modelId: "-invalid" }, { modelId: "bad\nvalue" },
      ] },
    }, "antigravity");
    expect(result).toEqual({
      defaultModel: "neon", defaultEffort: "xhigh",
      models: [
        { id: "neon", label: "Neon", efforts: ["low", "xhigh"], defaultEffort: "xhigh" },
        { id: "carbon", label: "Carbon", efforts: ["none", "max"] },
        { id: "orchestrator", label: "orchestrator", efforts: [] },
      ],
    });
  });

  it("parses the agy models TSV and includes all levels and models in the split roster", () => {
    const result = parseAntigravityModels([
      "ID\tName", "invalid row", "model-a-high\tA (High)", "model-a-xhigh\tA (XHigh)",
      ...ANTIGRAVITY_EFFORTS.map(level => "model-a-" + level + "\tA (" + level + ")"),
      ...Array.from({ length: 11 }, (_, i) => "other-" + i + "\tAnother (" + i + ")"),
    ].join("\r\n"));
    expect(result.models).toHaveLength(12);
    expect(result.models[0]).toEqual({ id: "model-a", label: "A", efforts: ANTIGRAVITY_EFFORTS });
    const roster = modelRoster({ ...result, providerId: "antigravity", displayName: "Antigravity",
      installed: true, supportsStructuredChat: true, supportsInteractiveCli: true, supportsSessionResume: true });
    expect(roster).toContain("model-a [efforts: none,low,medium,high,xhigh,max]");
    expect(roster).toContain("other-10");
  });

  it("supports shared selectors and does not rewrite other providers' IDs", () => {
    const result = readCatalog({ configOptions: [
      { id: "model", currentValue: "a", options: [{ value: "a" }, { value: "b-max" }] },
      { id: "reasoning_effort", currentValue: "none", options: [{ value: "none" }, { value: "high" }] },
    ], models: { availableModels: [{ modelId: "b-max" }] } }, "copilot");
    expect(result.models[1]).toEqual({ id: "b-max", label: "b-max", efforts: ["none", "high"] });
  });
});
