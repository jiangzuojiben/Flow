import assert from "node:assert/strict";
import { copyFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { withDesktopHarness } from "./desktop-check-harness.mjs";

async function sampleImages(page) {
  return page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 960;
    canvas.height = 540;
    const ctx = canvas.getContext("2d");
    function draw(n) {
      ctx.fillStyle = "#182028";
      ctx.fillRect(0, 0, 960, 540);
      ctx.fillStyle = "#f3f5f8";
      ctx.font = "bold 42px sans-serif";
      ctx.fillText("Flow  /  " + ["正常余额", "剩余 10%", "余额耗尽"][n % 3], 70, 122);
      ctx.fillStyle = "#35404a";
      ctx.beginPath();
      ctx.roundRect(70, 225, 820, 50, 25);
      ctx.fill();
      ctx.fillStyle = ["#6ac9ad", "#ffb633", "#f98880"][n % 3];
      ctx.beginPath();
      ctx.roundRect(70, 225, [680, 82, 8][n % 3], 50, 25);
      ctx.fill();
      ctx.font = "bold 68px sans-serif";
      ctx.fillText(["83%", "10%", "0%"][n % 3], 70, 412);
      return canvas.toDataURL("image/png").split(",")[1];
    }
    return [0, 1, 2].map(draw);
  });
}

export async function runChatExperienceSuite(failureName = "chat-experience-failure") {
  await withDesktopHarness({ failureName }, async ctx => {
    const { page, server, project, notes, shot, resize, press, button, dialog, composer, count, until } = ctx;
    // Hidden Electron windows may return the previous surface on their first
    // capture after a navigation. Wake the compositor before taking evidence.
    const requestFrame = () => ctx.app.evaluate(async ({ BrowserWindow }) => {
      const contents = BrowserWindow.getAllWindows()[0].webContents;
      contents.invalidate();
      await contents.capturePage(undefined, { stayHidden: true, stayAwake: true });
    });
    const stills = await sampleImages(page);
    const paths = ["正常 余额.png", "剩余.png", "耗尽.png"].map((name, i) => {
      const path = join(project, name);
      writeFileSync(path, Buffer.from(stills[i], "base64"));
      return path;
    });
    const movie = join(project, "预览 录屏.webm");
    const external = join(notes, "外部.webm");
    // Two solid colours with a bar, VP8, 960 x 540, 1.2s. No network/host encoders.
    for (const path of [movie, external]) copyFileSync(new URL("./fixtures/preview.webm", import.meta.url), path);
    await ctx.importProjectViaPath();
    await button("模型和推理强度").click();
    await button("Mock").click();
    await press("Escape");
    await page.getByText("开始与 Flow Mock 聊天").waitFor();

    const picker = page.getByLabel("选择附件", { exact: true });
    const files = page.locator(".attachment-list .attachment");
    const zoom = async () => {
      const img = dialog.locator("img.image-preview");
      await button("放大", dialog).waitFor();
      const imageWidth = () => img.evaluate(el => el.clientWidth);
      const width = await imageWidth();
      assert.equal(width, 960, "Initial preview size");
      await button("放大", dialog).click();
      assert.ok(await imageWidth() > width);
      await press("0");
      await until(async () => await imageWidth() === width, "Image did not fit again");
    };
    const play = async () => {
      const player = dialog.locator("video[controls]");
      await player.waitFor();
      await player.evaluate(video => { video.muted = true; return video.play(); });
      await until(() => player.evaluate(el => el.videoWidth === 960 && el.currentTime > 0), "No decoded movie frames");
      await player.evaluate(video => { video.pause(); video.currentTime = .8; });
      await until(() => player.evaluate(el => !el.seeking && Math.abs(el.currentTime - .8) < .05), "Couldn't seek in movie");
    };
    const close = async () => {
      await press("Escape");
      await dialog.waitFor({ state: "hidden" });
    };
    const prompt = "请检查余额提示，展示不同状态的画面和录屏。";
    await composer.fill(prompt);
    await picker.setInputFiles([paths[0], join(project, "README.md"), movie, external]);
    await count(files, 4);
    await page.locator(".attachment").filter({ hasText: "外部.webm" }).filter({ hasText: "暂存" }).waitFor();
    assert.ok(await button("发送").isEnabled());
    await button("预览附件 外部.webm").click();
    await play();
    await close();
    await button("移除附件 外部.webm").click();
    await count(files, 3);
    await composer.focus();
    await files.locator("img").evaluate(el => el.decode());
    await requestFrame();
    await shot("chat-attachments");
    await button("预览附件 正常 余额.png").click();
    await zoom();
    await shot("chat-zoom");
    const stage = dialog.locator(".media-stage");
    const image = stage.locator("img");
    await image.dblclick();
    await until(() => image.evaluate(el => el.clientWidth === 1920), "Double-click did not zoom in");
    const bounds = await stage.boundingBox();
    const x = bounds.x + bounds.width / 2, y = bounds.y + bounds.height / 2;
    const left = await stage.evaluate(el => el.scrollLeft);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - 70, y, { steps: 4 });
    await page.mouse.up();
    await until(async () => await stage.evaluate(el => el.scrollLeft) > left + 50, "Unable to pan image");
    await page.mouse.wheel(0, -100);
    await until(() => image.evaluate(el => el.clientWidth > 1920), "Wheel did not zoom in");
    await press("ArrowRight");
    await dialog.getByText("# Flow").waitFor();
    await press("ArrowRight");
    await play();
    await close();
    await count(files, 3);
    assert.equal(await composer.inputValue(), prompt);
    assert.ok(await composer.evaluate(el => el === document.activeElement));
    await button("移除附件 README.md").click();
    await count(files, 2);
    assert.ok(await button("发送").isEnabled());
    console.log("Attachment preview, playback, gallery, zoom, focus and separate removal passed");

    const reply = [
      "**余额预警界面对比**", "",
      "[正常余额](正常%20余额.png) · [剩余 10%](" + pathToFileURL(paths[1]).href + ") · [余额耗尽](耗尽.png)",
      "", "[预警录屏](预览%20录屏.webm)", "", "下一步可以补充窄窗口下的界面对比。",
    ].join("\n");
    const suggestion = "请补充窄窗口下的界面对比";
    const mock = server.sessions.adapters.get("mock");
    const original = mock.runTurn.bind(mock);
    let turns = 0;
    mock.runTurn = async (...args) => {
      const result = await original(...args);
      if (++turns === 1) return { ...result, outputText: reply };
      return { ...result, outputText: "![窄窗口](剩余.png)", outputImages: [args[0].images?.[0]].filter(Boolean),
        suggestion: "请验证窗口缩小时的输入焦点" };
    };
    await composer.focus();
    await press("Enter");
    const fromAgent = page.locator(".from-agent .message-body.completed");
    const inline = fromAgent.locator(".chat-media");
    await count(inline, 4);
    // The user upload is fetched lazily when its message enters view.
    await resize(1460, 1100);
    await page.locator(".from-user .message-images").scrollIntoViewIfNeeded();
    const pictures = page.locator(".from-agent .chat-media img, .from-user .message-images img");
    await count(pictures, 4);
    for (const pic of await pictures.all()) {
      await pic.scrollIntoViewIfNeeded();
      await pic.evaluate(img => img.decode());
      assert.equal(await pic.evaluate(img => img.naturalWidth), 960);
    }
    const clips = page.locator(".chat-media video");
    await count(clips, 1);
    for (const clip of await clips.all()) {
      await until(() => clip.evaluate(el => el.videoWidth === 960), "Missing video thumbnail");
    }
    const userVideoCard = page.locator(".from-user .user-attachment-card").filter({ hasText: "预览 录屏.webm" });
    await userVideoCard.waitFor();
    const prediction = page.locator(".prompt-suggestion");
    await prediction.getByText(suggestion).waitFor();
    assert.equal(await composer.inputValue(), "");
    await count(fromAgent.locator(".chat-gallery .chat-media"), 3);
    await fromAgent.scrollIntoViewIfNeeded();
    await shot("chat-previews");
    await page.locator(".from-user .message-images img").click();
    await dialog.locator(".image-preview").waitFor();
    await close();
    await userVideoCard.click();
    await dialog.locator("video[controls]").waitFor();
    await close();
    await inline.nth(1).click();
    await dialog.getByText("2 / 4").waitFor();
    await zoom();
    await press("ArrowRight");
    await dialog.getByText("3 / 4").waitFor();
    await press("ArrowRight");
    await play();
    await close();
    await resize(810, 780);
    assert.ok(await fromAgent.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await shot("chat-previews-compact");
    await resize(1460, 920);

    await composer.focus();
    await press("Tab");
    assert.equal(await composer.inputValue(), suggestion);
    assert.equal(turns, 1);
    await count(prediction, 0);
    await picker.setInputFiles(paths[2]);
    await count(files, 1);
    await composer.focus();
    await press("Enter");
    await prediction.getByText("请验证窗口缩小时的输入焦点").waitFor();
    await count(fromAgent, 2);
    await fromAgent.last().getByAltText("窄窗口").waitFor();
    await page.locator(".from-agent .message-images img").click();
    await zoom();
    await close();
    await button("Flow 设置").click();
    await button("聊天与输入").click();
    const toggle = page.getByRole("switch", { name: "显示预测消息" });
    await toggle.waitFor();
    assert.equal(await toggle.getAttribute("aria-checked"), "true");
    assert.equal(await page.getByRole("switch", { name: "使用 Codex 模型预测" }).getAttribute("aria-checked"), "false");
    await resize(1460, 960);
    await toggle.scrollIntoViewIfNeeded();
    await requestFrame();
    await shot("chat-prediction-settings");
    await toggle.click();
    await button("关闭设置").click();
    await count(prediction, 0);
    await button("Flow 设置").click();
    await button("聊天与输入").click();
    await toggle.click();
    await button("关闭设置").click();
    await prediction.waitFor();
    await composer.focus();
    await press("Escape");
    await count(prediction, 0);
    assert.equal(await composer.inputValue(), "");
    assert.equal(turns, 2);
    console.log("Inline media, agent images, local and native suggestions, Tab, Escape and preferences passed");

    await button("Flow 设置").click();
    await button("聊天与输入").click();
    await page.getByRole("switch", { name: "同时保留草稿附件" }).click();
    await button("关闭设置").click();
    await composer.fill("保留工作区引用");
    await picker.setInputFiles([movie, external]);
    await count(files, 2);
    await page.waitForFunction(() => window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
    const stored = await page.evaluate(() => localStorage.getItem("flow.prompt-attachments.v1"));
    assert.ok(stored.includes("预览 录屏.webm") && !stored.includes("外部.webm"));
    await page.reload();
    await composer.waitFor();
    await count(files, 1);
    await files.getByText("恢复中").waitFor({ state: "hidden" });
    await count(files.getByText("缺失"), 0);
    const restored = button("预览附件 预览 录屏.webm");
    assert.ok(await restored.isEnabled(), "Workspace video should be ready after draft restore");
    await requestFrame();
    await restored.click();
    await play();
    await close();
    assert.equal(await composer.inputValue(), "保留工作区引用");
    assert.ok(await button("发送").isEnabled());
    console.log("Restored workspace media after reload, kept external preview out of drafts");

    await press("Control+p");
    await ctx.search.fill("正常 余额.png");
    await page.getByRole("option").filter({ hasText: "正常 余额.png" }).first().click();
    const editorPreview = page.locator(".media-file .chat-media");
    await editorPreview.locator("img").evaluate(el => el.decode());
    await button("重新加载文件").click();
    await editorPreview.click();
    await zoom();
    await close();
    await press("Control+w");
    await composer.waitFor();
    assert.equal(await composer.inputValue(), "保留工作区引用");
    await count(files, 1);
    console.log("Quick-open, reload, zoom and returning to the chat draft passed");
  });
}
