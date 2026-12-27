import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Reuse the private Electron window and temporary project from editor-file-check.
export async function checkEditorHistory({ page, project, worktreeId, chat, editor, banner, modal, button, press }) {
  const saves = [];
  const onRequest = request => {
    if (request.method() !== "POST" || !request.url().endsWith("/api/command")) return;
    const command = request.postDataJSON();
    if (command.type === "files.save") saves.push(command);
  };
  page.on("request", onRequest);
  const hidden = { state: "hidden" };
  const dirty = page.locator(".tab[aria-selected=true] .modified");
  const focused = page.locator(".editor-content .cm-content:focus");
  const open = async path => {
    await press("Control+p");
    await page.getByLabel("搜索内容").fill(path);
    await page.getByRole("option").filter({ hasText: path }).first().click();
    await page.getByRole("tab", { name: path, selected: true }).waitFor();
    await focused.waitFor();
  };
  // CodeMirror virtualizes long documents. Check its complete buffer, including
  // off-screen lines and the final newline, without changing the selection.
  const buffer = () => editor.evaluate(el => el.cmTile.root.view.state.doc.toString());
  const lf = text => text.replaceAll("\r\n", "\n");
  const long = ("A".repeat(24) + "\n").repeat(460) + "A".repeat(14);
  for (const [path, initial, local, external] of [
    ["同步.md", "AAAA", "BBBB", "CCCC"],
    ["长文.md", long, "本地替换", "磁盘13字01234567"],
    ["换行.md", "旧行A\r\n旧行B\r\n", "草稿B\n", "新行C\r\n新行D\r\n"],
  ]) {
    console.log("Checking discard, undo, redo, save and reopen for", path);
    const file = join(project, path);
    const start = saves.length;
    const check = async (disk, text = lf(disk), writes = 0) => {
      assert.equal(await buffer(), text, "Unexpected editor contents in " + path);
      assert.equal(await dirty.count(), Number(text !== lf(disk)), "Wrong dirty flag in " + path);
      assert.equal(saves.length - start, writes, "Unexpected save count for " + path);
      assert.deepEqual(readFileSync(file), Buffer.from(disk));
    };
    writeFileSync(file, initial);
    await open(path);
    await check(initial);
    await press("Control+a");
    await page.keyboard.insertText(local);
    await dirty.waitFor();
    await check(initial, local);
    const tab = page.getByRole("tab", { name: path });
    if (initial === long) {
      await chat.click();
      await editor.waitFor(hidden);
      await tab.click();
      await focused.waitFor();
      await check(initial, local);
    }
    writeFileSync(file, external);
    await button("对照差异", banner).click();
    await button("放弃编辑并重载", modal).click();
    await modal.waitFor(hidden);
    await focused.waitFor();
    await check(external);
    for (const key of ["Control+z", "Control+s", "Control+y"]) {
      await press(key);
      await check(external);
    }

    const next = lf(external) + "后续";
    await press("Control+End");
    await page.keyboard.insertText("后续");
    await dirty.waitFor();
    await check(external, next);
    await press("Control+z");
    await check(external);
    await press("Control+z");
    await check(external);
    await press("Control+y");
    await check(external, next);
    await press("Control+s");
    await dirty.waitFor(hidden);
    const saved = external + "后续";
    await check(saved, next, 1);
    assert.deepEqual(saves[start], {
      type: "files.save", worktreeId, file: {
        path, text: next, version: createHash("sha256").update(external).digest("hex"),
      },
    });
    // A successful save preserves local history. Reopening must read the
    // saved bytes, without resurrecting any changes from before the reload.
    await press("Control+z");
    await check(saved, lf(external), 1);
    await press("Control+y");
    await check(saved, next, 1);
    await press("Control+w");
    await tab.waitFor(hidden);
    await open(path);
    await press("Control+z");
    await check(saved, next, 1);

    if (path !== "同步.md") continue;
    console.log("Checking history and focus after canceling and confirming a toolbar reload");
    await press("Control+a");
    await page.keyboard.insertText("临时编辑");
    await dirty.waitFor();
    await button("重新加载文件").click();
    await button("取消").click();
    await focused.waitFor();
    await press("Control+z");
    await check(saved, next, 1);
    await press("Control+y");
    await check(saved, "临时编辑", 1);
    await button("重新加载文件").click();
    await button("重新加载").click();
    await focused.waitFor();
    await press("Control+z");
    await check(saved, next, 1);
    await press("Control+y");
    await check(saved, next, 1);

    // A poll can match the draft while the confirmation dialog is open.
    // Confirming the discard must still clear history, even with an empty diff.
    await press("Control+a");
    await page.keyboard.insertText("内容相同");
    await dirty.waitFor();
    await button("重新加载文件").click();
    writeFileSync(file, "内容相同");
    await dirty.waitFor(hidden);
    await button("重新加载").click();
    await focused.waitFor();
    await press("Control+z");
    await check("内容相同", "内容相同", 1);
    await press("Control+s");
    await check("内容相同", "内容相同", 1);
  }
  page.off("request", onRequest);
}
