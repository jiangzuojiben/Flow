import { describe, expect, it } from "vitest";
import { resolve, sep } from "node:path";
import { localProjectsFromList } from "./orca.js";

describe("local Orca project picker", () => {
  it("passes only local project labels and paths through to the picker", async () => {
    const path = resolve(".");
    const missing = resolve("not-found-for-orca-picker-test");
    const repos = [
      { path, executionHostId: "local", displayName: " 项目 ", gitUsername: "private", hookSettings: { setup: "private" } },
      { path: path + sep, displayName: "duplicate" }, { path: missing, displayName: "" },
      { path: resolve("a"), hiddenAt: 1 }, { path: resolve("b"), connectionId: "remote" },
      { path: resolve("c"), executionHostId: "ssh:1" }, { path: resolve("d"), executionHostId: "runtime:2" },
      { path: "//remote/share" }, { path: "relative" }, null, {},
    ];
    const result = await localProjectsFromList(JSON.stringify({ ok: true, result: { repos } }));
    expect(result).toEqual([
      { name: "项目", path, available: true },
      { name: "not-found-for-orca-picker-test", path: missing, available: false },
    ]);
  });
  it("fails without displaying private CLI output", async () => {
    await expect(localProjectsFromList("private")).rejects.toThrow("格式不正确");
    await expect(localProjectsFromList('{"ok":false,"error":"private"}')).rejects.toThrow("无法获取");
    await expect(localProjectsFromList('{"ok":true,"result":{"repos":[]}}')).resolves.toEqual([]);
  });
});
