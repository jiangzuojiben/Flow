import { expect, it } from "vitest";
import { promptSuggestion, type SessionMessageRecord } from "@flow/shared";
import { nextPrompt, promptKey } from "./nextPrompt";

const request: SessionMessageRecord = {
  id: "q", sessionId: "s", role: "user", source: "chat", status: "completed",
  createdAt: "", content: "检查这次变更", toolEvents: [],
};
const reply: SessionMessageRecord = { ...request, id: "a", role: "assistant", content: "已完成。",
  toolEvents: [
    { id: "1", name: "shell", summary: "first attempt", status: "error" },
    { id: "2", name: "shell", summary: "retry", status: "done" },
  ],
};

it.each([
  "测试失败已修复，全部通过。", "没有报错，已完成。", "测试没有失败。", "没有测试失败。",
  "没有未通过的测试。", "0 项测试失败", "0 tests failed.", "No tests failed.", "2 tests failed, fixed on retry.",
  "两项测试失败。修复后重新运行，全部通过。", "构建完成。", "完成。\n> 测试失败",
  "问题描述里提到“测试失败”。", "示例\n~~~log\n测试失败\n~~~", "检查通过。\n\x60测试失败\x60",
  "下一步可以继续。", "下一步没有其他改动。", "测试失败？", "失败时会显示提示。", "已整理提交本地修改", "请确认要使用哪个环境？", "", "我可以帮你推送本地分支。",
])("ignores intermediate failures and avoids generic follow-ups for %s", content => {
  expect(nextPrompt([request, { ...reply, content }])).toBeUndefined();
});

it("recognizes specific next steps, unverified artifacts, previews and outstanding failures", () => {
  const ask = (content: string) => nextPrompt([request, { ...reply, content }]);
  expect(ask("已修复。需要我补充窄窗口下的截图对比吗？")).toBe("请补充窄窗口下的截图对比");
  expect(ask("下一步可以为 \x60Composer.tsx\x60 补充测试。")).toBe("请为 Composer.tsx 补充测试");
  expect(ask("仍有 2 项测试失败。")).toContain("重新运行测试");
  expect(ask("发布已暂停，构建仍未通过。")).toContain("重新运行构建");
  const edited = { ...reply, toolEvents: [{ ...reply.toolEvents[1], files: [{ action: "update" as const, path: "src/Composer.tsx" }] }] };
  expect(nextPrompt([request, edited])).toBeUndefined();
  expect(nextPrompt([request, { ...edited, content: "已改动。尚未运行测试。" }])).toBe("请运行 Composer.tsx 的相关测试");
  const en = (content: string) => nextPrompt([{ ...request, content: "Check the composer." }, { ...reply, content }]);
  expect(en("Ready. I can also check Composer.tsx.")).toBe("Please check Composer.tsx");
  expect(en("2 tests failed.")).toContain("failing tests");
  expect(en("Checks finished. 2 tests failed.")).toContain("failing tests");
  expect(en("I can run the tests. All tests passed.")).toBeUndefined();
  expect(en("I can also deploy this.")).toBeUndefined();
});

it("only suggests testing unverified edits still present in a fresh Git snapshot", () => {
  const edited = { ...reply, createdAt: "2026-12-12T12:00:00Z", durationMs: 1000, content: "尚未运行测试。",
    toolEvents: [{ ...reply.toolEvents[1], files: [
      { action: "update" as const, path: "D:\\repo\\src\\Composer.tsx" },
      { action: "read" as const, path: "src/other.ts" },
    ] }],
  };
  const file = { path: "src/Composer.tsx", status: "M" as const, additions: 1, deletions: 0 };
  const diff = { root: "D:/repo", isClean: false, capturedAt: "2026-12-12T12:00:02Z",
    changedFiles: [file, { ...file, path: "src/other.ts" }] };
  expect(nextPrompt([request, edited], "full-access", diff)).toBe("请运行 Composer.tsx 的相关测试");
  for (const snapshot of [
    null, { ...diff, isClean: true }, { ...diff, root: "D:/other" }, { ...diff, error: "unavailable" }, { ...diff, capturedAt: edited.createdAt },
    { ...diff, changedFiles: diff.changedFiles.slice(1) },
    { ...diff, changedFiles: [{ ...file, status: "D" as const }] },
    { ...diff, changedFiles: [{ ...file, status: "U" as const }] },
  ]) expect(nextPrompt([request, edited], "ask", snapshot)).toBeUndefined();
  expect(nextPrompt([request, { ...edited, content: "最初未运行测试，现已全部通过。" }], "ask", diff)).toBeUndefined();
});

it("honors model abstention, keeps constraints and skips steered or imported turns", () => {
  const withOffer = { ...reply, content: "下一步可以补充窄窗口测试。" };
  for (const promptSuggestion of [null, "NO_PREDICTION", "/help", "请检查这次变更！", withOffer.content]) {
    expect(nextPrompt([request, { ...withOffer, promptSuggestion }])).toBeUndefined();
  }
  expect(nextPrompt([{ ...request, content: "/review" }, withOffer])).toBeUndefined();
  expect(nextPrompt([{ ...request, content: "" }, withOffer])).toBeUndefined();
  expect(nextPrompt([{ ...request, steeredTo: reply.id }, withOffer])).toBeUndefined();
  expect(nextPrompt([request, { ...withOffer, source: "cli_imported" }])).toBeUndefined();
  expect(nextPrompt([request, { ...withOffer, status: "aborted" }])).toBeUndefined();
  expect(nextPrompt([request, { ...withOffer, status: "error" }])).toBeUndefined();
});

it("avoids echoing recent messages including accepted suggestions, without merging distinct file names", () => {
  const first = { ...request, content: "请检查 编辑器.tsx！" };
  const last = { ...reply, id: "latest", promptSuggestion: "检查编辑器.tsx" };
  const turns = Array.from({ length: 5 }, (_, i) => [{ ...request, id: "q" + i }, { ...reply, id: "a" + i }]);
  expect(nextPrompt([first, reply, ...turns.slice(1).flat(), request, last])).toBeUndefined();
  expect(nextPrompt([first, reply, ...turns.flat(), request, last])).toBe(last.promptSuggestion);
  expect(nextPrompt([request, { ...reply, promptSuggestion: last.promptSuggestion }, request, last])).toBeUndefined();
  expect(promptKey("Please check File.ts.")).toBe(promptKey("CHECK file.ts"));
  expect(promptKey("请检查 窗口１。")).toBe(promptKey("帮我检查窗口1"));
  expect(promptKey("check file.ts")).not.toBe(promptKey("check files.ts"));
});

it("filters protocol text, invisible markup, multiline guesses and commands", () => {
  for (const value of [
    "NO_PREDICTION.", "<think>internal</think>Yes", "x\u2060x", "x\n/help", "assistant: yes",
    '"NO_PREDICTION"', "“/help”", "x <thought>reason</thought>", "word ".repeat(29), "• option",
    "请重新执行全部测试。请重新执行全部测试！", "请检查输入栏是否正常，检查输入栏是否正常，检查输入栏是否正常。",
    "Predicted next user message: test", "Next prompt: example", "用户：提交", "- first", "1. first", "!cmd", "~~~", " # Markdown", "@src/a.ts",
  ]) expect(promptSuggestion(value)).toBeUndefined();
  expect(promptSuggestion("  请验证小窗口布局  ")).toBe("请验证小窗口布局");
  expect(promptSuggestion("“检查 Composer.tsx”")).toBe("检查 Composer.tsx");
});
