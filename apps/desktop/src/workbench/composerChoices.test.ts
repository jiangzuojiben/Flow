import { describe, expect, it } from "vitest";
import { agentPermissions, type ComposerEntry } from "@flow/shared";
import { agentDeclares, choiceGroup, completionToken, mentionQuery, mentionText, slashChoices } from "./composerChoices";

describe("composer completion tokens", () => {
  it("recognizes the part before the caret without matching paths, prose or a completed token", () => {
    expect(completionToken("前文\n/格式-2_v1.0")).toBe("/格式-2_v1.0");
    expect(completionToken("调用 /skill:lint")).toBe("/skill:lint");
    expect(completionToken("引用 @src/util.ts")).toBe("@src/util.ts");
    for (const text of ["", "a/b", "https://example", "/write ", "a /dir/file", "斜杠/命令"]) {
      expect(completionToken(text)).toBe("");
    }
  });

  it("completes quoted and pasted file references up to the caret", () => {
    for (const input of ['看 @"src/a b.ts":4:9', '看 @"src/a b.ts:4:9"', "看 @src/a b.ts:4:9"]) {
      expect(mentionQuery(completionToken(input))).toBe("src/a b.ts:4:9");
    }
    expect(completionToken('看 @"src/a ')).toBe('@"src/a ');
    expect(mentionText("src/a b.ts", 4, 9)).toBe('@"src/a b.ts":4:9 ');
    expect(mentionText("src/a b/")).toBe('@"src/a b/');
    for (const text of ["email@example.com", "请 @ 其他人", '看 @"src/a b.ts" 好吗', "用@表示"]) {
      expect(completionToken(text)).toBe("");
    }
  });

  it("keeps like-named agent commands and skills ahead of explicit Flow actions", () => {
    const entries: ComposerEntry[] = [
      { kind: "command", token: "/write", source: ".claude/commands" },
      { kind: "skill", token: "/write", source: ".claude/skills" },
      { kind: "builtin", token: "/write", source: "untrusted" } as unknown as ComposerEntry,
    ];
    const full = agentPermissions("claude", "chat");
    expect(slashChoices("/WRI", full, entries).map(e => e.kind)).toEqual(["command", "skill", "builtin"]);
    expect(slashChoices("/write", ["own"], entries)).toEqual(entries.slice(0, 2));
    expect(slashChoices("/", full, []).map(e => e.token))
      .toEqual(["/new", "/terminal", "/diff", "/files", "/plan", "/write", "/split", "/help"]);
    expect(slashChoices("/plan", ["own"], [])).toEqual([]);
    expect(slashChoices("@", full, entries)).toEqual([]);
  });

  it("groups provider, project and global results and forwards exact command names with arguments", () => {
    const entries: ComposerEntry[] = [
      { kind: "command", token: "/plan", source: "~/.claude/commands" },
      { kind: "skill", token: "/split", source: ".claude/skills" },
      { kind: "command", token: "/preview", source: "ACP", description: "查看预览" },
    ];
    const choices = slashChoices("/p", ["plan_readonly"], entries);
    expect(choices.map(choiceGroup)).toEqual(["智能体提供", "用户全局", "Flow 内置"]);
    expect(choices[0].description).toBe("查看预览");
    expect(agentDeclares("/plan", entries)).toBe(true);
    expect(agentDeclares("  /SPLIT 附加参数", entries)).toBe(true);
    expect(agentDeclares("/planning", entries)).toBe(false);
    expect(agentDeclares("/plan", [{ kind: "skill", token: "$plan", source: ".codex/skills" }])).toBe(false);
  });

  it("finds Codex and namespaced skills by name without losing their invocation syntax", () => {
    const tokens = ["$lint", "/skill:lint", "/project:lint"];
    const entries: ComposerEntry[] = tokens.map(token => ({ kind: "skill", token, source: "当前会话" }));
    expect(slashChoices("/Li", [], entries).map(e => e.token)).toEqual(tokens);
    expect(slashChoices("/skill:l", [], entries)).toEqual([entries[1]]);
  });
});
