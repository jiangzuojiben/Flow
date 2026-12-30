// Some transports only expose a single text input. Keep a stable boundary
// between Flow's changing project / Bot instructions and the user's text.
// A literal boundary in the instructions must not end the preamble early.
export function nativePrompt({ prompt, systemPrompt }: { prompt: string; systemPrompt?: string }) {
  if (!systemPrompt) return prompt;
  let suffix = "";
  for (let i = 1; systemPrompt.includes(`[Flow User Request${suffix}]`); i++) suffix = " #" + i;
  return [`[Flow System Instructions${suffix}]`, systemPrompt, "", `[Flow User Request${suffix}]`, prompt].join("\n");
}

export function nativeUserText(text: string) {
  if (!text.startsWith("[Flow System Instructions")) return text;
  const user = text.replace(/^\[Flow System Instructions( #\d+)?\]\r?\n[\s\S]*?\r?\n\r?\n\[Flow User Request\1\]\r?\n/, "");
  return user.trim() || text;
}

// Older ACP/Gemini/Pi clients concatenated instructions and prompts without
// a delimiter. Only match a known Chat message, never truncate arbitrary CLI
// prose just because it contains a blank line or a quoted Flow heading.
export function legacyChatText(
  content: string, local: ReadonlyMap<string, number>, botPrompt?: string, codex = false,
) {
  const known = (s: string) => !!local.get("user::" + s);
  if (known(content)) return content;
  if (codex) {
    const prompt = content.replace(/^\[System Instructions\]\r?\n[\s\S]*?\r?\n\r?\n\[User Request\]\r?\n/, "").trim();
    return known(prompt) ? prompt : content;
  }
  const text = botPrompt && content.startsWith(botPrompt + "\n\n")
    ? content.slice(botPrompt.length + 2).trim() : content;
  if (text !== content && known(text)) return text;
  if (!/^\[(?:Flow (?:单子驱动工作流（软约束）|当前状态提示|单子执行上下文|本地临时单上下文|本地 Demo 单上下文)\]|项目共享记忆规则 · )/.test(text))
    return content;
  // Bound suffix comparisons on pasted logs or tickets with many paragraphs.
  let remaining = 16;
  for (const split of text.matchAll(/\r?\n\r?\n/g)) {
    const prompt = text.slice(split.index + split[0].length).trim();
    if (known(prompt)) return prompt;
    if (!--remaining) break;
  }
  return content;
}
