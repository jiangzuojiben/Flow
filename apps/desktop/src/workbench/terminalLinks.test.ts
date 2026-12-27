import { describe, expect, it, vi } from "vitest";
import { Terminal, type ILink } from "@xterm/xterm";
import { terminalLinks } from "./terminalLinks";
import { registerTerminalLinks, terminalLine } from "./terminalLinkProvider";

const root = "D:\\Code\\Flow Demo";
const targets = (text: string, cwd = root) => terminalLinks(text, root, cwd).map(link => link.target);

describe("terminal diagnostics", () => {
  it("preserves the complete hit range and line/column across diagnostic formats", () => {
    for (const path of [
      "./src/组件%20A.ts:23:9", "src\\组件 A.ts(23, 9)", "D:\\Code\\Flow Demo\\src\\组件 A.ts:23:9",
      "d:/code/FLOW DEMO/src/组件 A.ts#L23C9", '"D:\\Code\\Flow Demo\\src\\组件 A.ts":23:9',
      "'./src/组件 A.ts:23:9'", "file:///D:/Code/Flow%20Demo/src/组件%20A.ts:23:9",
    ]) {
      const line = "  at render (" + path + ")";
      const links = terminalLinks(line, root);
      expect(links, line).toHaveLength(1);
      expect(line.slice(links[0].start, links[0].end)).toEqual(path);
      expect(links[0].target).toEqual({ kind: "file", path: "src/组件 A.ts", line: 23, column: 9 });
    }
    expect(targets("错误：D:\\Code\\Flow Demo\\src\\types.d.ts: error")).toEqual([{ kind: "file", path: "src/types.d.ts" }]);
    expect(targets("main.ts(12, 4): error TS123")).toEqual([{ kind: "file", path: "main.ts", line: 12, column: 4 }]);
  });

  it("resolves relative paths in the terminal's launch directory and absolute paths in its checkout", () => {
    const cwd = root + "\\packages\\ui";
    expect(targets("17:31:40 ../index.ts:9 and ./view.ts:3:2", cwd)).toEqual([
      { kind: "file", path: "packages/index.ts", line: 9 },
      { kind: "file", path: "packages/ui/view.ts", line: 3, column: 2 },
    ]);
    expect(targets("../a.ts localhost:5173", cwd)).toEqual([
      { kind: "file", path: "packages/a.ts" },
      { kind: "preview", url: "http://localhost:5173/" },
    ]);
    expect(targets("../a.ts failed at 12:34", cwd)).toEqual([
      { kind: "file", path: "packages/a.ts" },
    ]);
    expect(targets("../a.ts and ../b.ts:5", cwd)).toEqual([
      { kind: "file", path: "packages/a.ts" },
      { kind: "file", path: "packages/b.ts", line: 5 },
    ]);
    expect(targets("../my file.ts and ./sub dir/other file.ts:8:3", cwd)).toEqual([
      { kind: "file", path: "packages/my file.ts" },
      { kind: "file", path: "packages/ui/sub dir/other file.ts", line: 8, column: 3 },
    ]);
    expect(targets("../../../outside.ts and ../a.ts:5", cwd)).toEqual([
      { kind: "file", path: "packages/a.ts", line: 5 },
    ]);
    expect(targets("../../../outside.ts localhost:5173/ok", cwd)).toEqual([
      { kind: "preview", url: "http://localhost:5173/ok" },
    ]);
    expect(targets("../../../other.ts:5", cwd)).toEqual([]);
    expect(targets("src/index.ts:5", "D:\\Elsewhere")).toEqual([]);
    expect(targets("D:\\Code\\Flow Demo\\src\\index.ts:0:0", cwd)).toEqual([
      { kind: "file", path: "src/index.ts", line: 1, column: 1 },
    ]);
    expect(terminalLinks("/repo/src/main.go:7", "/repo")[0].target).toEqual({ kind: "file", path: "src/main.go", line: 7 });
  });

  it("handles workspace roots and subdirectories containing dots and spaces", () => {
    const dottedRoot = "C:\\Users\\v1.0 Demo";
    for (const [text, expected] of [
      ["C:\\Users\\v1.0 Demo\\src\\my file.ts", [{ kind: "file", path: "src/my file.ts" }]],
      ["C:\\Users\\v1.0 Demo\\src\\my file.ts:12:4", [{ kind: "file", path: "src/my file.ts", line: 12, column: 4 }]],
      ["file:///C:/Users/v1.0%20Demo/src/my%20file.ts", [{ kind: "file", path: "src/my file.ts" }]],
      ["Workspace C:\\Users\\v1.0 Demo\\ and src/other.ts:3:2", [{ kind: "file", path: "src/other.ts", line: 3, column: 2 }]],
      ["C:\\Users\\v1.0 Demo copy\\src\\my file.ts", []],
    ] as const) {
      expect(terminalLinks(text, dottedRoot).map(link => link.target), text).toEqual(expected);
    }
    const plainMatch = terminalLinks("open C:\\Users\\v1.0 Demo\\src\\my file.ts", dottedRoot);
    expect(plainMatch).toHaveLength(1);
    expect("open C:\\Users\\v1.0 Demo\\src\\my file.ts".slice(plainMatch[0].start, plainMatch[0].end))
      .toBe("C:\\Users\\v1.0 Demo\\src\\my file.ts");
    expect(targets("D:\\Code\\Flow Demo\\v1.0 Demo\\src\\my file.ts")).toEqual([
      { kind: "file", path: "v1.0 Demo/src/my file.ts" },
    ]);
  });

  it("does not turn the tail of an unsafe path or URL into a workspace link", () => {
    for (const path of [
      "../outside.ts:3", "..\\other project\\src\\index.ts:2:3", "%2e%2e/out.ts", "/etc/passwd",
      "D:\\Code\\Flow Demo copy\\src\\main.ts:2", '"C:\\Other files\\src\\main.ts":3',
      "\\\\?\\D:\\Code\\Flow Demo\\src\\main.ts:4", "\\\\server\\repo folder\\src\\main.ts",
      "C:\\My.App src\\relative.ts", "TAIL_LEAK C:\\My.App src\\same.ts", "../dir.1 src/relative.ts",
      "C:\\Users\\v1.0 Demo\\src\\my file.ts", "C:\\My.App Beta 2\\src\\same.ts",
      "C:\\v1.0 beta src\\same.ts", "C:\\My.App v1\\Sub.2 Dir\\src\\same.ts",
      "../v1.0 beta/src/same.ts", "C:\\Program Files (2)\\App\\same.ts", "C:\\Other Dir\\src\\README",
      "\\\\server\\v1.0 share\\src\\same.ts", "file://host/v1.0 project/src/same.ts", "~/my.app src/same.ts",
      ".git/config:1", "src/../../outside.ts", "src/foo.ts:stream", "file://host/another project/file.txt",
      "http://localhost.example/path.ts:3", "https://localhost:3000@other.invalid/a.ts", "http://other.invalid/src/a.ts",
      "localhost:99999/main.ts", "ws://localhost:8080/path", "javascript:alert(1)", "data:text/plain,src/a.ts",
    ]) expect(targets(path), path).toEqual([]);
  });

  it("keeps subsequent workspace files and loopback URLs clickable after an out-of-workspace path", () => {
    expect(targets("Error comparing ../baseline/expected.ts with src/actual.ts:42:5")).toEqual([
      { kind: "file", path: "src/actual.ts", line: 42, column: 5 },
    ]);
    expect(targets("Loaded C:\\Users\\me\\.config.json, listening on localhost:5173")).toEqual([
      { kind: "preview", url: "http://localhost:5173/" },
    ]);
    expect(targets("Serving C:\\Users\\me\\site.html on localhost:3000/app")).toEqual([
      { kind: "preview", url: "http://localhost:3000/app" },
    ]);
    expect(targets("C:\\Outside Dir\\out.ts and src/other.ts:3:2")).toEqual([
      { kind: "file", path: "src/other.ts", line: 3, column: 2 },
    ]);
    expect(targets("../outside.ts localhost:5173/after-rel")).toEqual([
      { kind: "preview", url: "http://localhost:5173/after-rel" },
    ]);
    expect(targets("../outside.ts 127.0.0.1:8080/health [::1]:4000/view")).toEqual([
      { kind: "preview", url: "http://127.0.0.1:8080/health" },
      { kind: "preview", url: "http://[::1]:4000/view" },
    ]);
    expect(targets("C:\\My.App src\\same.ts and src/other.ts:3:2")).toEqual([
      { kind: "file", path: "src/other.ts", line: 3, column: 2 },
    ]);
    expect(targets("C:\\My.App src\\same.ts localhost:5173/demo")).toEqual([
      { kind: "preview", url: "http://localhost:5173/demo" },
    ]);
  });

  it("only previews explicit local HTTP(S) links, preserving paths, queries and fragments", () => {
    expect(targets("D:\\Code\\Flow Demo\\src\\view.ts localhost:5173/log src/main.ts:6")).toEqual([
      { kind: "file", path: "src/view.ts" },
      { kind: "preview", url: "http://localhost:5173/log" },
      { kind: "file", path: "src/main.ts", line: 6 },
    ]);
    expect(targets("Local: (http://localhost:5173/app(a)?q=1#view), localhost:3000")).toEqual([
      { kind: "preview", url: "http://localhost:5173/app(a)?q=1#view" },
      { kind: "preview", url: "http://localhost:3000/" },
    ]);
    expect(targets("https://127.0.0.1:4567/ [::1]:4000/view")).toEqual([
      { kind: "preview", url: "https://127.0.0.1:4567/" },
      { kind: "preview", url: "http://[::1]:4000/view" },
    ]);
  });
});

describe("xterm link provider", () => {
  it("uses the visible URL even if an OSC 8 escape supplies a different destination", async () => {
    const terminal = new Terminal();
    const hidden = vi.fn(() => true);
    const earlier = terminal.parser.registerOscHandler(8, hidden);
    const register = vi.spyOn(terminal, "registerLinkProvider");
    const dispose = registerTerminalLinks(terminal, root, root, vi.fn());
    try {
      const label = "http://localhost:4321/demo";
      await new Promise<void>(done => terminal.write("\x1b]8;;https://other.invalid\x07" + label + "\x1b]8;;\x07", done));
      expect(hidden).not.toHaveBeenCalled();
      const result = vi.fn();
      register.mock.calls[0][0].provideLinks(1, result);
      expect(result).toHaveBeenCalledWith([expect.objectContaining({ text: label })]);
    } finally {
      dispose();
      earlier.dispose();
      terminal.dispose();
    }
  });

  it("maps ANSI output, combining marks, wide cells and soft wraps to one Ctrl+click target", async () => {
    const terminal = new Terminal({ cols: 12, rows: 4 });
    const register = vi.spyOn(terminal, "registerLinkProvider");
    const selection = vi.spyOn(terminal, "hasSelection").mockReturnValue(false);
    const open = vi.fn();
    const dispose = registerTerminalLinks(terminal, root, root, open);
    try {
      await new Promise<void>(done => terminal.write("\x1b[31m错误\x1b[0m e\u0301 src/界面.ts:3:2", done));
      const provider = register.mock.calls[0][0];
      const forRow = (row: number) => {
        let found: ILink[] = [];
        provider.provideLinks(row, links => { found = links ?? []; });
        return found;
      };
      for (const row of [1, 2]) {
        const [link] = forRow(row);
        expect(link.text).toBe("src/界面.ts:3:2");
        expect(link.range).toEqual({ start: { x: 8, y: 1 }, end: { x: 11, y: 2 } });
      }
      expect(forRow(3)).toEqual([]);
      const [link] = forRow(2);
      const click = (event: Partial<MouseEvent> = {}) =>
        link.activate({ button: 0, ctrlKey: true, preventDefault: vi.fn(), ...event } as MouseEvent, link.text);
      click({ ctrlKey: false });
      click({ button: 1 });
      click({ altKey: true });
      selection.mockReturnValue(true);
      click();
      expect(open).not.toHaveBeenCalled();
      selection.mockReturnValue(false);
      click();
      expect(open).toHaveBeenCalledExactlyOnceWith({ kind: "file", path: "src/界面.ts", line: 3, column: 2 });
      await new Promise<void>(done => terminal.write("\x1b[2J", done));
      click();
      expect(open).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
      terminal.dispose();
    }
  });

  it("provides separate file and preview links in a subdirectory terminal cwd", async () => {
    const terminal = new Terminal({ cols: 80, rows: 4 });
    const register = vi.spyOn(terminal, "registerLinkProvider");
    const open = vi.fn();
    const dispose = registerTerminalLinks(terminal, root, root + "\\packages\\ui", open);
    try {
      await new Promise<void>(done => terminal.write("../a.ts localhost:5173\r\n../a.ts and ../b.ts:5", done));
      const provider = register.mock.calls[0][0];
      const forRow = (row: number) => {
        let found: ILink[] = [];
        provider.provideLinks(row, links => { found = links ?? []; });
        return found;
      };
      expect(forRow(1).map(link => link.text)).toEqual(["../a.ts", "localhost:5173"]);
      expect(forRow(2).map(link => link.text)).toEqual(["../a.ts", "../b.ts:5"]);
      for (const link of [...forRow(1), ...forRow(2)]) {
        link.activate({ button: 0, ctrlKey: true, preventDefault: vi.fn() } as unknown as MouseEvent, link.text);
      }
      expect(open.mock.calls.map(([target]) => target)).toEqual([
        { kind: "file", path: "packages/a.ts" },
        { kind: "preview", url: "http://localhost:5173/" },
        { kind: "file", path: "packages/a.ts" },
        { kind: "file", path: "packages/b.ts", line: 5 },
      ]);
    } finally {
      dispose();
      terminal.dispose();
    }
  });

  it("does not scan an unbounded logical line or link a truncated tail", async () => {
    const terminal = new Terminal({ cols: 10, rows: 4 });
    try {
      await new Promise<void>(done => terminal.write("x".repeat(1400) + " src/main.ts:3", done));
      for (const row of [1, 100, 142]) expect(terminalLine(terminal.buffer.active, row, terminal.cols)).toBeUndefined();
    } finally { terminal.dispose(); }
  });
});
