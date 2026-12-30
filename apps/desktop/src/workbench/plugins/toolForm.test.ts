import { describe, expect, it } from "vitest";
import type { PluginTool } from "@flow/shared";
import { taskInfo, taskList } from "./taskInfo";
import { formFields, toParams } from "./toolForm";

const tool: PluginTool = {
  name: "image_to_3d", risk: "credits", description: "",
  inputSchema: { required: ["image_upload_id"], properties: {
    image_upload_id: { type: "string" }, target_polycount: { type: ["integer", "null"] },
    enable_pbr: { anyOf: [{ type: "null" }, { type: "boolean" }] },
    quality: { type: "integer", enum: [1, 2, 4] }, views: { type: "array" },
    extra: { type: "object" }, toString: { type: "string" },
  } },
};

describe("plugin forms", () => {
  it("preserves the selected primitive types, requests required fields and omits unused defaults", () => {
    const fields = formFields(tool);
    expect(fields[0]).toMatchObject({ key: "image_upload_id", common: true, required: true });
    expect(fields.find(f => f.key === "enable_pbr")?.choices).toEqual([true, false]);
    expect(toParams(tool, { image_upload_id: " photo ", target_polycount: "1500", enable_pbr: "false",
      quality: "2", views: '["front","side"]', extra: '{"height_m":1.2}', unknown: "ignore" }))
      .toEqual({ image_upload_id: "photo", target_polycount: 1500, enable_pbr: false, quality: 2,
        views: ["front", "side"], extra: { height_m: 1.2 } });
    expect(() => toParams(tool, {})).toThrow(/请填写/);
    expect(() => toParams(tool, { image_upload_id: "a", target_polycount: "4.2" })).toThrow(/数字/);
    expect(() => toParams(tool, { image_upload_id: "a", views: "not json" })).toThrow(/JSON/);
  });

  it("offers valid task IDs only and recognizes nested progress and terminal states", () => {
    const result = taskList({ data: { tasks: [
      { id: "task-abc", status: "PENDING", progress: 12.4 }, { task_id: "task-xyz", status: "succeeded", progress: 108 },
      { id: "../path" }, { id: 2 }, null,
    ] } });
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({ id: "task-abc", pending: true, progress: 12 });
    expect(result[1]).toMatchObject({ id: "task-xyz", ready: true, progress: 100 });
    expect(taskInfo({ task_id: "task-xyz", task: { status: "FAILED" } })).toMatchObject({
      id: "task-xyz", failed: true, pending: false, ready: false,
    });
  });
});
