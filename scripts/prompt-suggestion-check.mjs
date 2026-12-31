import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { withDesktopHarness } from "./desktop-check-harness.mjs";

await withDesktopHarness({ failureName: "prediction-failure" }, async ctx => {
  const { server, page, press, composer, button, count, shot, until, resize } = ctx;
  const prediction = page.locator(".prompt-suggestion");
  const ghost = prediction.getByRole("status");
  const delayed = Promise.withResolvers();
  let turns = 0;
  const action = "补充窄窗口下输入框的回归测试，覆盖中文输入法切换和键盘快捷键";
  const hint = "请" + action;
  const longHint = "请在窄窗口下复测输入框，覆盖中文输入法候选、字体缩放、长消息截断、多行代码粘贴、切换会话后的草稿恢复，以及预测延迟返回时继续输入的场景，并逐项记录观察到的结果和仍需修正的问题";
  const replies = [
    ["测试失败已修复，重新验证全部通过。"],
    ["下一步可以" + action + "。"],
    ["边框颜色已更新。", action + "！"],
    ["下一步可以执行配置检查。", delayed.promise],
    ["文档已更新。", "检查不同字体下的输入光标。"],
    ["构建仍未通过。"],
    ["下一步可以修改发布配置。", "NO_PREDICTION"],
    ["已整理提交本地修改。"],
    ["入口文件的改动已完成，尚未运行测试。"],
    ["已更新复测清单。", longHint],
  ];
  server.sessions.adapters.get("mock").runTurn = async (_req, emit) => {
    const [outputText, suggestion] = replies[turns++];
    // No phase metadata. Even the last command may have a nonzero exit.
    if (turns === 9) {
      const path = join(ctx.project, "src", "index.ts");
      appendFileSync(path, "export const ready = true;\n");
      emit({ type: "tool_activity", tool: { id: "edit", name: "file_change", summary: "src/index.ts",
        status: "done", files: [{ path, action: "update" }] } });
    } else if (turns === 1 || turns === 8) {
      for (let i = 0; i < 21; i++) emit({ type: "tool_activity", tool: {
        id: "cmd-" + i, name: "shell", summary: "检查环境 " + i, status: "error",
      } });
    }
    emit({ type: "text_delta", text: outputText });
    emit({ type: "turn_done", outputText, durationMs: 456, exitCode: 0 });
    return { outputText, suggestion, durationMs: 456, exitCode: 0 };
  };

  const send = async prompt => {
    const index = turns;
    await composer.click();
    await composer.fill(prompt);
    await until(() => button("发送").isEnabled(), "composer not ready for turn " + (index + 1));
    await composer.press("Enter");
    await page.locator(".from-agent .message-body.completed").filter({ hasText: replies[index][0] }).waitFor();
    await until(async () => (await composer.inputValue()) === "", "composer not cleared");
    assert.equal(turns, index + 1);
  };
  try {
    await ctx.importProjectViaPath();
    await button("模型和推理强度").click();
    await button("Mock").click();
    await press("Escape");
    await send("验证聊天输入区");
    await count(prediction, 0);
    await shot("prediction-recovered");
    await send("修复聊天输入框在窄窗口下的位置");
    await ghost.getByText(hint).waitFor();
    await composer.hover();
    await shot("prediction-offer");
    await resize(860, 720);
    await until(() => prediction.evaluate(el => el.scrollWidth <= el.clientWidth + 1), "prediction overflow");
    await composer.hover();
    assert.ok(await ghost.evaluate(el => {
      const lines = el.getClientRects();
      const last = lines[lines.length - 1];
      const button = el.nextElementSibling.getBoundingClientRect();
      return lines.length === 2 && button.left - last.right < 10 && Math.abs(button.top - last.top) < 6;
    }), "Tab must follow the last word of a two-line suggestion");
    assert.ok(await prediction.evaluate(el => el.getBoundingClientRect().bottom <=
      el.closest(".composer-field").getBoundingClientRect().bottom + 1));
    await shot("prediction-narrow");
    await page.locator(".composer").screenshot({ path: join(ctx.output, "prediction-composer.png") });
    await composer.focus();
    await press("ArrowRight");
    assert.equal(await composer.inputValue(), hint);
    assert.equal(turns, 2);
    await composer.fill("");
    await count(prediction, 0);
    await send("调整边框颜色");
    await count(prediction, 0);
    await page.evaluate(() => {
      window.observedHints = [];
      window.hintObserver = new MutationObserver(() => {
        const hint = document.querySelector(".prediction-text");
        if (hint) window.observedHints.push(hint.textContent);
      });
      window.hintObserver.observe(document.querySelector(".composer-field"), { subtree: true, childList: true, characterData: true });
    });
    await send("检查配置文件");
    await count(prediction, 0);
    await composer.fill("我的草稿");
    delayed.resolve("请检查不同字体下的输入光标");
    await until(() => !!server.sessions.listMessages(ctx.snapshot().agentSessions[0].id).at(-1).promptSuggestion, "native sample");
    await count(prediction, 0);
    assert.equal(await composer.inputValue(), "我的草稿");
    assert.deepEqual(await page.evaluate(() => {
      window.hintObserver.disconnect();
      return window.observedHints;
    }), [], "A local guess must never flash while the provider is sampling");
    await composer.fill("");
    await ghost.getByText("请检查不同字体下的输入光标").waitFor();
    await composer.focus();
    await press("Escape");
    await count(prediction, 0);
    await page.waitForFunction(() => window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
    await page.reload();
    // Resume painting after a hidden Electron reload on Windows.
    await resize(1160, 800);
    await composer.waitFor();
    await page.locator(".from-agent .message-body.completed").filter({ hasText: replies[3][0] }).waitFor();
    await count(prediction, 0);
    await send("更新使用说明");
    await count(prediction, 0);
    await send("重新检查构建");
    await ghost.getByText(/构建/).waitFor();
    await composer.hover();
    await button("忽略预测消息").click();
    await count(prediction, 0);
    await send("检查发布配置");
    await count(prediction, 0);
    await send("整理提交本地修改");
    await count(prediction, 0);
    await send("修改入口文件");
    await ghost.getByText("请运行 index.ts 的相关测试").waitFor();
    await page.locator(".composer").screenshot({ path: join(ctx.output, "prediction-changes.png") });
    await send("更新复测清单");
    await ghost.getByText(longHint).waitFor();
    // This reply fits two full lines at desktop width. Verify that resizing
    // a visible prediction keeps the controls available after truncation.
    await resize(860, 720);
    await page.locator(".prompt-suggestion[data-clamp]").waitFor();
    const accept = button("接受预测消息 " + longHint);
    assert.ok(await accept.evaluate(button => {
      const field = button.closest(".composer-field").getBoundingClientRect();
      const key = button.getBoundingClientRect();
      return key.right <= field.right && key.bottom <= field.bottom + 1;
    }));
    await page.locator(".composer").screenshot({ path: join(ctx.output, "prediction-long.png") });
    await accept.click();
    assert.equal(turns, replies.length);
    assert.equal(await composer.inputValue(), longHint);
    console.log("Predictions passed: recovered errors, narrow layout, arrow, delayed sample, draft, dismissal, reload, duplicates, abstention and Git status");
  } finally {
    delayed.resolve();
  }
});
