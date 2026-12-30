import { describe, expect, it } from "vitest";
import { parseFlowVisualDirective, splitFlowVisualSegments } from "./Reply";

describe("Reply ::flow-visual directive parsing", () => {
  it("parses standalone directive attributes with double, single or bare values", () => {
    expect(parseFlowVisualDirective('::flow-visual{file="report.html" title="性能分析"}')).toEqual({
      file: "report.html",
      title: "性能分析",
    });
    expect(parseFlowVisualDirective("  ::flow-visual{file='charts/fps.html' title='FPS \\'对比\\''}  ")).toEqual({
      file: "charts/fps.html",
      title: "FPS '对比'",
    });
    expect(parseFlowVisualDirective("::flow-visual{file=summary.htm}")).toEqual({
      file: "summary.htm",
    });
    expect(parseFlowVisualDirective('::flow-visual{title="missing file"}')).toBeNull();
    expect(parseFlowVisualDirective("not a directive")).toBeNull();
  });

  it("splits markdown around standalone directives while ignoring fenced code blocks", () => {
    const content = [
      "前面一段说明。",
      "",
      '::flow-visual{file="perf.html" title="帧率报告"}',
      "",
      "```markdown",
      '::flow-visual{file="ignored.html" title="示例"}',
      "```",
      "",
      "~~~",
      '::flow-visual{file="also-ignored.html"}',
      "~~~",
      "",
      "结尾文字。",
    ].join("\n");

    const segments = splitFlowVisualSegments(content);
    expect(segments).toHaveLength(3);
    expect(segments[0]).toEqual({ kind: "markdown", text: "前面一段说明。\n" });
    expect(segments[1]).toEqual({
      kind: "visual",
      file: "perf.html",
      title: "帧率报告",
      raw: '::flow-visual{file="perf.html" title="帧率报告"}',
    });
    expect(segments[2].kind).toBe("markdown");
    if (segments[2].kind === "markdown") {
      expect(segments[2].text).toContain('::flow-visual{file="ignored.html" title="示例"}');
      expect(segments[2].text).toContain('::flow-visual{file="also-ignored.html"}');
      expect(segments[2].text).toContain("结尾文字。");
    }
  });
});
