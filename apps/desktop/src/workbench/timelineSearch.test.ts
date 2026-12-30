// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import type { SessionMessageRecord, SessionToolEvent } from "@flow/shared";
import { isMessageOrigin, messageOrigin, originalQuery } from "./messageOrigin";
import { hitRange, timelineSearch } from "./timelineSearch";

const reply = (content: string, id = "answer", toolEvents: SessionToolEvent[] = []): SessionMessageRecord => ({
  id, sessionId: "chat", createdAt: "", status: "completed", source: "chat", role: "assistant", content, toolEvents,
});

describe("in-conversation search", () => {
  it("locates local decisions on their original answer without indexing their data as a chat message", () => {
    const message = reply("支付流程");
    const local = new Map([["answer", { searchText: "已回答\n登录页面\n支付流程" }]]);
    const matches = timelineSearch("支付流程", local)([message]);
    expect(matches.total).toBe(2);
    expect(matches.at(0)?.part).toBe("body");
    expect(matches.at(1)).toMatchObject({ id: "answer", part: "decision", occurrence: 0 });
    expect(timelineSearch("登录页面")([message]).total).toBe(0);
    const search = timelineSearch("登录页面", local);
    expect(search([{ ...message, role: "user" }, reply("重试", "replacement")]).total).toBe(0);
    expect(message).toEqual(reply("支付流程"));
  });

  it("cycles through literal occurrences, including words split across inline Markdown", () => {
    const text = "**空队列**、空`队列`、[空队列](https://example.org/空队列)";
    const matches = timelineSearch("空队列")([reply(text)]);
    expect(matches.total).toBe(3);
    expect([0, 1, 2, 3, -1].map(index => matches.at(index)?.occurrence)).toEqual([0, 1, 2, 0, 2]);
    expect(timelineSearch("")([reply(text)]).total).toBe(0);
    expect(timelineSearch("a+b[1]")([reply("A+B[1] aab1 a+b[1]")]).total).toBe(2);
    expect(timelineSearch("**")([reply("```sh\n**\n```"), { ...reply("**x**"), role: "user" }]).total).toBe(3);
    expect(timelineSearch("空队列")([reply("[空**队列**](link) _空队列_")]).total).toBe(2);
    expect(timelineSearch("foo__bar__baz")([reply("foo__bar__baz")]).total).toBe(1);
    expect(timelineSearch("a * b * c")([reply("a * b * c")]).total).toBe(1);
  });

  it("maps the nth match to the right text nodes without changing the selection or DOM", () => {
    const body = document.createElement("div");
    body.innerHTML = "<p>İ🛠空队列 与 空<strong>队</strong>列</p><code>空队列</code>";
    const html = body.innerHTML;
    const ranges = [0, 1, 2].map(i => hitRange(body, "空队列", i)!);
    expect(ranges.map(range => range.toString())).toEqual(["空队列", "空队列", "空队列"]);
    expect(ranges[0].startOffset).toBe("İ🛠".length);
    expect(ranges[1].startContainer).not.toBe(ranges[1].endContainer);
    expect(ranges[2].startContainer).toBe(body.lastChild!.firstChild);
    expect(hitRange(body, "空队列", 3)).toBeUndefined();
    expect(body.innerHTML).toBe(html);
    expect(window.getSelection()?.rangeCount).toBe(0);
  });

  it("locates the selected repeat across Markdown and ignores attachment chips in body offsets", () => {
    const owner = { id: "chat", worktreeId: "work", projectId: "project" };
    const body = document.createElement("div");
    body.className = "message-body";
    body.innerHTML = "<p>先查空队列。再查空<strong>队列</strong>。</p>";
    const range = hitRange(body, "空队列", 1)!;
    const message = reply("先查空队列。再查空**队列**。");
    const origin = messageOrigin(owner, "session", message, range.toString(), range);
    expect(origin).toMatchObject({ occurrence: 1, from: 8, length: 3 });
    expect(originalQuery(origin, message)).toBe("空队列");
    expect(originalQuery({ ...origin, occurrence: 0 }, message)).toBeUndefined();
    expect(originalQuery({ ...origin, occurrence: 2 }, message)).toBeUndefined();
    expect(isMessageOrigin({ ...origin, occurrence: -1 })).toBe(false);
    expect(range.toString()).toBe("空队列");
    const user = { ...reply("空队列\n\n附件 memo.txt\n空队列"), role: "user" as const };
    expect(timelineSearch("空队列")([user]).total).toBe(1);
    expect(timelineSearch("memo.txt")([user]).total).toBe(0);
    const file = { ...user, content: "附件 memo.txt\n空队列" };
    expect(timelineSearch("空队列")([file]).total).toBe(0);
    expect(originalQuery(messageOrigin(owner, "session", file), file)).toBe("memo.txt");
  });

  it("finds Meshy actions by the displayed label for both MCP formats", () => {
    const messages = [reply("", "m", [
      { id: "claude", name: "mcp__flow_plugins__meshy__get_balance", summary: "opaque input", status: "done" },
      { id: "codex", name: "mcpToolCall", summary: "flow_plugins · meshy__get_balance", status: "done" },
      { id: "other", name: "mcp_tool_call", summary: "other · meshy__get_balance", status: "done" },
    ])];
    const hits = timelineSearch("Meshy 3D · 查询余额")(messages);
    expect(hits.total).toBe(2);
    expect(hits.at(0)).toMatchObject({ part: "summary", toolId: "claude" });
    expect(hits.at(1)).toMatchObject({ part: "summary", toolId: "codex" });
    expect(timelineSearch("opaque input")(messages).total).toBe(0);
    expect(timelineSearch("meshy__get_balance")(messages).at(0)?.toolId).toBe("other");
  });

  it("indexes only public fields in display order and keeps the active tool across regrouping", () => {
    const tools: SessionToolEvent[] = [
      { id: "running", name: "shell", summary: "run QFAIL-709", status: "running" },
      { id: "failed", name: "shell", summary: "run test", status: "error", outputPreview: "QFAIL-709 / qfail-709" },
      ...["t3", "t4", "t5"].map(id => ({ id, name: "shell", summary: "run", status: "done" as const })),
    ];
    const scan = timelineSearch("QFAIL-709");
    const message = { ...reply("QFAIL-709", "m", tools), thinking: "QFAIL-709", externalId: "QFAIL-709" };
    const original = scan([message]);
    expect(original.total).toBe(4);
    expect(original.at(1)).toEqual({ id: "m", part: "output", toolId: "failed", occurrence: 1 });
    expect(original.at(2)).toMatchObject({ toolId: "running", part: "summary" });
    expect(original.at(3)).toMatchObject({ part: "body" });
    const refreshed = scan([reply("QFAIL-709", "older"),
      { ...message, toolEvents: [{ ...tools[0], status: "done" }, ...tools.slice(1)] }]);
    expect(refreshed.indexOf(original.at(1)!)).toBe(3);
    expect(refreshed.indexOf(original.at(3)!)).toBe(4);
  });

  it("does not rescan unchanged bodies on a long streaming history", () => {
    const scan = timelineSearch("行");
    let reads = 0;
    const rows = Array.from({ length: 1000 }, (_, i) => ({
      ...reply("", String(i)), get content() { reads++; return "行".repeat(100); },
    }));
    const first = scan(rows);
    expect(first.total).toBe(100000);
    expect(first.at(-1)).toMatchObject({ id: "999", occurrence: 99 });
    for (let i = 0; i < 40; i++) {
      const next = scan([...rows, reply("行".repeat(i), "live")]);
      expect(next.total).toBe(100000 + i);
    }
    expect(reads).toBe(1000);
  });
});
