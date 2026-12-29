import { describe, expect, it } from "vitest";
import { fileLink } from "./fileLink";

describe("Markdown links to workspace files", () => {
  const windows = "D:\\Dev\\Flow";
  it("accepts paths from native CLIs and editor line fragments", () => {
    const target = { path: "src/页面 A.ts", line: 23 };
    for (const link of ["D:\\Dev\\Flow\\src\\页面 A.ts:23:9", "d:/dev/FLOW/src/页面%20A.ts#L23-L31",
      "/D:/Dev/Flow/src/页面%20A.ts#L23C1", "file:///D:/Dev/Flow/src/%E9%A1%B5%E9%9D%A2%20A.ts:23",
      "./src/页面%20A.ts#23"]) {
      expect(fileLink(link, windows)).toEqual({ ...target, column: link.endsWith(":9") ? 9 : link.endsWith("C1") ? 1 : undefined });
    }
    expect(fileLink("/home/me/project/lib/x.go:1", "/home/me/project/")).toEqual({ path: "lib/x.go", line: 1 });
    expect(fileLink("file:///home/me/project/LICENSE", "/home/me/project")?.path).toBe("LICENSE");
  });
  it("retains columns, ranges and literal hashes", () => {
    for (const link of ["../src/a%23b.ts:4:9", "../src/a#b.ts#L4C9", "../src/a#b.ts:4:9", "../src/a%23b.ts#L4C9-L7C1"]) {
      expect(fileLink(link, windows, "doc/index.md")).toEqual({ path: "src/a#b.ts", line: 4, column: 9 });
    }
    expect(fileLink("name%23L4C9", windows)).toEqual({ path: "name#L4C9" });
    expect(fileLink("name:4", windows)).toEqual({ path: "name", line: 4 });
  });
  it("resolves documentation links relative to their source", () => {
    expect(fileLink("../src/index.ts#L2", windows, "docs/README.md")).toEqual({ path: "src/index.ts", line: 2 });
    expect(fileLink("guide.md#examples", windows, "docs/index.md")?.path).toBe("docs/guide.md");
    expect(fileLink("demo%20%231.webm#preview", windows)?.path).toBe("demo #1.webm");
    expect(fileLink("D:/dev/flow/README.md", windows, "docs/index.md")?.path).toBe("README.md");
  });
  it("leaves outside paths, network URLs and non-file schemes alone", () => {
    for (const link of ["../other/a.txt", "./%2E%2E/other.ts", "D:/dev/flow-copy/file.ts", "/etc/hosts",
      "D:/dev/Flow/../../.git/config", "D:/dev/Flow/.GIT/config", "file:///C:/Other/file.txt", "file://host/a",
      "\\\\host\\share\\a", "https://example.com/a", "javascript:foo", "data:text/plain,x", "#section",
      "a%00b", "%ff", "x.txt:stream", "//remote.test/file.txt"]) {
      expect(fileLink(link, windows), link).toBeUndefined();
    }
  });
});
