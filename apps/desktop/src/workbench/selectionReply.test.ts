import { afterEach, expect, it } from "vitest";
import { formatReply } from "@flow/shared";
import { appendQuote, blankPrompt, removeQuote, updatePrompt, useBuffers } from "./desk";
import { loadPromptTexts, savePromptTexts } from "./pastedText";

const quote = { messageId: "answer", author: "评审员", text: "保留这段原文" };
const drafts = () => useBuffers.getState().prompts;
afterEach(() => useBuffers.setState({ prompts: {} }));

it("retains a quote before typing, isolates drafts and removes only the quote on cancel", () => {
  appendQuote("left", quote);
  expect(drafts().left.quotes).toEqual([quote]);
  const saved = () => loadPromptTexts(savePromptTexts(Object.entries(drafts()), new Set(["left"])).serialized);
  expect(saved().left).toEqual({ text: "", quotes: [quote] });
  updatePrompt("right", { text: "另一窗格" });
  const draft = { text: "  已有草稿\n继续输入  ", attachments: [{ name: "note.md", text: "附件" }] };
  updatePrompt("left", draft);
  const second = { ...quote, text: "另一段\n同一消息" };
  appendQuote("left", second);
  expect(drafts().left).toEqual({ ...draft, quotes: [quote, second] });
  expect(formatReply(draft.text, saved().left.quotes)).toBe(
    "> 引用 评审员\n> 保留这段原文\n\n> 引用 评审员\n> 另一段\n> 同一消息\n\n" + draft.text);
  removeQuote("left", 0);
  expect(drafts().left.quotes).toEqual([second]);
  removeQuote("left", 0);
  expect(drafts().left).toEqual(draft);
  expect(drafts().right).toEqual({ ...blankPrompt, text: "另一窗格" });
  appendQuote("left", quote);
  useBuffers.getState().setPrompt("left", blankPrompt);
  expect(drafts().left).toBeUndefined();
  appendQuote("left", quote);
  removeQuote("left", 0);
  expect(drafts().left).toBeUndefined();
});

it("leaves old prompts untouched and keeps all selected lines inside a single attributed quote", () => {
  const body = "请继续\n解释一下";
  expect(formatReply(body)).toBe(body);
  expect(formatReply(body, { ...quote, author: "评审\n甲", text: "第一行\r\n\r\n  code\u2028下一行\u2029末行" }))
    .toBe("> 引用 评审 甲\n> 第一行\n>\n>   code\n> 下一行\n> 末行\n\n" + body);
});
