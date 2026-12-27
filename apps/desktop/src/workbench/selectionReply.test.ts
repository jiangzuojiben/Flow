import { afterEach, expect, it } from "vitest";
import { formatReply } from "@flow/shared";
import { blankPrompt, updatePrompt, useBuffers } from "./desk";

const quote = { messageId: "answer", author: "评审员", text: "保留这段原文" };
const drafts = () => useBuffers.getState().prompts;
afterEach(() => useBuffers.setState({ prompts: {} }));

it("retains a quote before typing, isolates drafts and removes only the quote on cancel", () => {
  updatePrompt("left", { quote });
  expect(drafts().left.quote).toEqual(quote);
  updatePrompt("right", { text: "另一窗格" });
  const draft = { text: "  已有草稿\n继续输入  ", attachments: [{ name: "note.md", text: "附件" }] };
  updatePrompt("left", draft);
  updatePrompt("left", { quote: { ...quote, text: "更换选区" } });
  expect(drafts().left).toEqual({ ...draft, quote: { ...quote, text: "更换选区" } });
  updatePrompt("left", { quote: undefined });
  expect(drafts().left).toEqual(draft);
  expect(drafts().right).toEqual({ ...blankPrompt, text: "另一窗格" });
  updatePrompt("left", { quote });
  useBuffers.getState().setPrompt("left", blankPrompt);
  expect(drafts().left).toBeUndefined();
});

it("leaves old prompts untouched and keeps all selected lines inside a single attributed quote", () => {
  const body = "请继续\n解释一下";
  expect(formatReply(body)).toBe(body);
  expect(formatReply(body, { ...quote, author: "评审\n甲", text: "第一行\r\n\r\n  code\u2028下一行\u2029末行" }))
    .toBe("> 引用 评审 甲\n> 第一行\n>\n>   code\n> 下一行\n> 末行\n\n" + body);
});
