import { describe, expect, test } from "vitest";
import {
  editShortcut, matchShortcut, readShortcuts, shortcutFromEvent, shortcutIds, shortcutLabel,
  shortcutListLabel, shortcuts, shortcutTitle, type ShortcutOverrides, type ShortcutScope,
} from "./keybindings";

function press(key: string, scope: ShortcutScope = "global", overrides: ShortcutOverrides = {}) {
  const parts = key.split("+");
  return matchShortcut({
    code: parts.at(-1)!, ctrlKey: parts.includes("Ctrl"), altKey: parts.includes("Alt"), shiftKey: parts.includes("Shift"),
  }, scope, overrides);
}

describe("workbench shortcuts", () => {
  test.each(["workspaceBoard", "sessionCenter"] as const)("%s is opt-in, works across surfaces and cannot take an existing binding", id => {
    expect(shortcutLabel(id, {})).toBe("");
    expect(editShortcut({}, id, "Ctrl+KeyK").error).toContain("搜索所有内容");
    const keys = readShortcuts(editShortcut({}, id, "Ctrl+Shift+KeyK").next);
    for (const scope of ["terminal", "browser", "editor", "global"] as const) {
      expect(press("Ctrl+Shift+KeyK", scope, keys)).toBe(id);
    }
    expect(editShortcut(keys, id, undefined).next).toEqual({});
  });

  test("selection actions only shadow the sidebar inside a message selection", () => {
    expect(press("Ctrl+KeyL")).toBe("toggleRight");
    expect(press("Ctrl+KeyL", "selection")).toBe("quote");
    expect(press("Ctrl+KeyE", "selection")).toBe("sideQuestion");
    const edits = readShortcuts({ quote: null, sideQuestion: "Alt+KeyE" });
    expect(press("Ctrl+KeyL", "selection", edits)).toBeUndefined();
    expect(press("Ctrl+KeyE", "selection", edits)).toBeUndefined();
    expect(press("Alt+KeyE", "selection", edits)).toBe("sideQuestion");
    expect(press("Ctrl+KeyL", "global", edits)).toBe("toggleRight");
    expect(editShortcut({}, "quote", "Ctrl+KeyE").error).toContain("Side Question");
  });

  test("all defaults, aliases and reset targets agree with the dispatcher", () => {
    for (const id of shortcutIds) {
      const { scope, keys } = shortcuts[id];
      for (const key of keys) {
        expect(press(key, scope), key).toBe(id);
        expect(editShortcut({}, id, key).error, key).toBeUndefined();
      }
      expect(editShortcut({ [id]: null }, id, undefined).next, id).toEqual({});
    }
  });

  test("keeps the same keys independent across local scopes", () => {
    expect(press("Ctrl+Shift+KeyA", "editor")).toBe("review");
    expect(press("Ctrl+Shift+KeyA", "terminal")).toBe("selectAll");
    expect(press("Ctrl+Shift+KeyA", "global")).toBeUndefined();
    const next = editShortcut({}, "reload", "Ctrl+Shift+KeyA").next;
    expect(press("Ctrl+Shift+KeyA", "browser", next)).toBe("reload");
    expect(press("Ctrl+Shift+KeyA", "terminal", next)).toBe("selectAll");
    expect(press("Ctrl+KeyL", "browser")).toBe("address");
    expect(press("Ctrl+KeyL", "editor")).toBe("toggleRight");
    expect(press("Ctrl+KeyL", "browser", { address: null })).toBeUndefined();
    expect(press("Ctrl+Slash", "terminal")).toBeUndefined();
    expect(press("Ctrl+Slash", "editor")).toBeUndefined();
    expect(press("Ctrl+Slash", "global")).toBe("help");
  });

  test("rejects conflicts with named actions in either direction and when restoring aliases", () => {
    expect(editShortcut({}, "newAgent", "Ctrl+KeyK").error).toContain("搜索所有内容");
    expect(editShortcut({}, "paste", "Ctrl+Shift+KeyC").error).toContain("复制终端选区");
    expect(editShortcut({}, "address", "Ctrl+KeyP").error).toContain("按名称打开文件");
    expect(editShortcut({}, "search", "Ctrl+KeyS").error).toContain("保存文件");
    expect(editShortcut({}, "search", "Ctrl+Shift+KeyA").error).toMatch(/终端全选.*添加评审意见/);
    expect(editShortcut({}, "newBrowser", "Ctrl+KeyR").error).toContain("重新加载网页");
    expect(editShortcut({}, "find", "Ctrl+Shift+KeyN").error).toContain("新建工作区");
    const current = { newWorkspace: null, review: "Ctrl+Shift+KeyN" };
    expect(editShortcut(current, "newWorkspace", undefined).error).toContain("添加评审意见");
    expect(current.newWorkspace).toBeNull();
    expect(press("Ctrl+Shift+KeyN", "editor", current)).toBe("review");
  });

  test("replacing or clearing a binding retires its aliases and updates every label", () => {
    const next = editShortcut({}, "newWorkspace", "Alt+Shift+KeyW").next!;
    expect(press("Ctrl+Shift+KeyN", "global", next)).toBeUndefined();
    expect(press("Ctrl+KeyN", "global", next)).toBeUndefined();
    expect(press("Alt+Shift+KeyW", "browser", next)).toBe("newWorkspace");
    expect(shortcutLabel("newWorkspace", next, true)).toBe("Alt ⇧ W");
    expect(shortcutTitle("新建工作区", "newWorkspace", next)).toBe("新建工作区 (Alt+Shift+W)");
    const cleared = editShortcut(next, "newWorkspace", null).next!;
    expect(shortcutLabel("newWorkspace", cleared)).toBe("");
    expect(shortcutTitle("新建工作区", "newWorkspace", cleared)).toBe("新建工作区");
    expect(press("Alt+Shift+KeyW", "global", cleared)).toBeUndefined();
    const reset = editShortcut(cleared, "newWorkspace", undefined).next!;
    expect(reset).toEqual({});
    expect(shortcutListLabel("newWorkspace", reset)).toBe("Ctrl+N / Ctrl+Shift+N");
  });

  test("keeps all nine positions addressable and checks the full range for conflicts", () => {
    expect(editShortcut({}, "workspaceByIndex", "Ctrl+KeyJ").error).toContain("1–9");
    expect(editShortcut({}, "search", "Ctrl+Digit9").error).toContain("按序切换工作区");
    expect(editShortcut({}, "review", "Alt+Digit4").error).toContain("按序切换标签");
    const next = editShortcut({}, "workspaceByIndex", "Ctrl+Alt+Digit6").next!;
    expect(next.workspaceByIndex).toBe("Ctrl+Alt+Digit1");
    expect(shortcutLabel("workspaceByIndex", next)).toBe("Ctrl+Alt+1–9");
    for (let n = 1; n <= 9; n++) {
      expect(press("Ctrl+Digit" + n, "global", next)).toBeUndefined();
      expect(press("Ctrl+Alt+Digit" + n, "terminal", next)).toBe("workspaceByIndex");
    }
    expect(press("Ctrl+Alt+Digit0", "global", next)).toBeUndefined();
    const other = { ...next, search: "Ctrl+Digit8" };
    expect(editShortcut(other, "workspaceByIndex", undefined).error).toContain("搜索所有内容");
  });

  test("separates tab cycle direction from adjacent tabs and workspace navigation", () => {
    expect(press("Ctrl+Tab", "terminal")).toBe("recentTab");
    expect(press("Ctrl+Shift+Tab", "browser")).toBe("reverseRecentTab");
    expect(press("Ctrl+Shift+BracketRight", "editor")).toBe("nextTab");
    expect(press("Ctrl+Shift+ArrowUp")).toBe("previousWorkspace");
    expect(press("Ctrl+Shift+ArrowDown")).toBe("nextWorkspace");
    expect(press("Ctrl+Tab", "global", { recentTab: null })).toBeUndefined();
    expect(press("Ctrl+KeyY", "browser", { reverseRecentTab: "Ctrl+KeyY" })).toBe("reverseRecentTab");
  });

  test("uses physical codes, exact modifiers, and leaves IME and AltGr input alone", () => {
    const key = { code: "KeyK", key: "k", ctrlKey: true };
    expect(matchShortcut({ code: "KeyK", metaKey: true }, "editor", {})).toBe("search");
    expect(matchShortcut({ ...key, shiftKey: true }, "global", {})).toBeUndefined();
    expect(shortcutFromEvent({ ...key, altKey: true, shiftKey: true })).toBe("Ctrl+Alt+Shift+KeyK");
    expect(shortcutFromEvent({ code: "ControlLeft", ctrlKey: true })).toBeUndefined();
    for (const extra of [{ isComposing: true }, { keyCode: 229 }, { key: "Process" }, { key: "Dead" },
      { key: "Unidentified" }, { getModifierState: () => true }, { metaKey: true }]) {
      expect(shortcutFromEvent({ ...key, ...extra })).toBeUndefined();
      expect(matchShortcut({ ...key, ...extra }, "browser", {})).toBeUndefined();
    }
    expect(editShortcut({}, "help", "Ctrl+Enter").error).toContain("发送消息");
    expect(editShortcut({}, "help", "F2").error).toContain("编辑工作区");
    for (const input of ["KeyA", "Shift+KeyA", "Digit6", "Space", "Alt+F4", "Ctrl+Escape", "Ctrl+ControlLeft"]) {
      expect(editShortcut({}, "search", input).error, input).toBeTruthy();
    }
  });

  test("validates legacy or corrupt preferences while preserving cleared actions and valid swaps", () => {
    for (const bad of [undefined, null, 42, ["Ctrl+KeyA"], {}, { search: "KeyK", settings: [] }]) {
      expect(readShortcuts(bad)).toEqual({});
    }
    const swap = { search: "Ctrl+KeyP", openFile: "Ctrl+KeyK", wrap: null };
    expect(readShortcuts({ ...swap, runCommand: "Ctrl+KeyC", paste: {}, help: "Alt+Tab" })).toEqual(swap);
    expect(readShortcuts({ search: "Ctrl+KeyP", toggleLeft: "Ctrl+KeyK" })).toEqual({});
    expect(readShortcuts({ save: "Ctrl+Digit4", workspaceByIndex: null })).toEqual({ save: "Ctrl+Digit4", workspaceByIndex: null });
    expect(readShortcuts({ workspaceByIndex: "Ctrl+Alt+Digit9" })).toEqual({ workspaceByIndex: "Ctrl+Alt+Digit1" });
  });
});
