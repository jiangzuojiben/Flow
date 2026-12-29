// Optional desktop regression for the shared quick-open / file-mention catalogue.
// Run after npm run build, with --large to exercise a 50,000-file Git repository.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withDesktopHarness } from "./desktop-check-harness.mjs";

const large = process.argv.includes("--large");
const total = large ? 50_000 : 5;
const first = "0000-needle.ts";
const last = "zz-late-needle.ts";
const warmup = 5;
const samples = 30;

await withDesktopHarness({ failureName: "catalogue-regression" }, async ctx => {
  const { project, git, page, press, search, dialog, importProjectViaPath, server, snapshot, composer } = ctx;
  for (let i = 0; i < total - 5; i++) {
    const dir = join(project, "batch-" + String(Math.floor(i / 250)).padStart(3, "0"));
    if (i % 250 === 0) mkdirSync(dir);
    writeFileSync(join(dir, "module-" + i + ".ts"), "");
  }
  for (const path of [first, last]) writeFileSync(join(project, path), "export const fixtureValue = 4242;\n");
  git("add", ".");
  git("commit", "-q", "-m", "Prepare catalogue fixtures");
  const tracked = execFileSync("git", ["ls-files", "-z"], {
    cwd: project, windowsHide: true, maxBuffer: 32 * 1024 * 1024, encoding: "utf8",
  }).split("\0").filter(Boolean);
  assert.equal(tracked.length, total);
  assert.equal(tracked.at(-1), last);
  await importProjectViaPath();
  const worktreeId = snapshot().worktrees[0].id;
  const { session } = await server.executeCommand({
    type: "session.create", worktreeId, providerId: "mock", surface: "chat", title: "文件目录验证",
  });
  const chat = page.getByRole("tab", { name: session.title, exact: true });
  await chat.click();
  const calls = {};
  page.on("request", req => {
    if (req.method() !== "POST" || !req.url().endsWith("/api/command")) return;
    const type = req.postDataJSON()?.type;
    if (type?.startsWith("files.") || type === "session.send") calls[type] = (calls[type] ?? 0) + 1;
  });

  // Measure in the renderer clock. Include DOM layout, not paint or Playwright roundtrips.
  await page.evaluate(target => {
    const trace = window.catalogueSamples = [];
    document.addEventListener("input", e => {
      if (e.target.getAttribute("aria-label") !== "搜索内容" || e.target.value !== target) return;
      const start = performance.now();
      const observer = new MutationObserver(check);
      function check() {
        const rows = document.querySelectorAll("#search-list [role=option]");
        if (rows.length !== 1 || !rows[0].innerText.includes(target) || !rows[0].getClientRects().length) return;
        observer.disconnect();
        trace.push(performance.now() - start);
      }
      observer.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
      queueMicrotask(check);
    }, true);
  }, first);
  let firstReadAt;
  for (let i = 0; i < samples + warmup; i++) {
    await press("Control+p");
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "搜索内容", null, { polling: 10 });
    await page.keyboard.insertText(first);
    await page.waitForFunction(i => window.catalogueSamples.length > i, i, { polling: 10, timeout: 30_000 });
    firstReadAt ??= performance.now();
    await press("Escape");
    await dialog.waitFor({ state: "hidden" });
  }
  const times = await page.evaluate(() => window.catalogueSamples);
  assert.equal(times.length, samples + warmup);
  const sorted = times.slice(warmup).sort((a, b) => a - b);
  const percentile = p => Math.round(sorted[Math.ceil(p * samples) - 1] * 10) / 10;
  console.log(JSON.stringify({ total, warmup, samples, calls, firstMs: Math.round(times[0]),
    p50Ms: percentile(0.50), p95Ms: percentile(0.95), maxMs: percentile(1) }));
  // The listing expires after 30 seconds. A deliberately slow machine can
  // cross that boundary even though its cache is behaving correctly.
  if (performance.now() - firstReadAt < 29_000) {
    assert.equal(calls["files.list"], 1, "Quick Open must reuse the list during its lifetime");
  }

  // The lexically last file lives outside the normal 20,000-row desktop list.
  await press("Control+p");
  await search.fill(last + ":1:14");
  await dialog.getByRole("option", { selected: true }).filter({ hasText: last }).waitFor({ timeout: 30_000 });
  await press("Enter");
  const editor = page.locator(".editor-content .cm-content:focus");
  await editor.waitFor({ timeout: 15_000 });
  assert.match(await editor.innerText(), /fixtureValue/);
  await ctx.until(async () => await editor.evaluate(el => el.cmTile.root.view.state.selection.main.head === 13),
    "The file outside the first page did not open at column 14");
  await chat.click();
  await composer.fill("核对 @zz-late-needle");
  const mentions = page.getByRole("listbox", { name: "引用工作区文件" });
  await mentions.getByRole("option").filter({ hasText: last }).first().waitFor({ timeout: 30_000 });
  await press("Enter");
  await mentions.waitFor({ state: "hidden" });
  assert.equal((await composer.evaluate(el => el.value ?? el.innerText)).trim(), "核对 @" + last);
  assert.equal(calls["session.send"] ?? 0, 0);
  assert.equal(server.store.listSessionMessages(session.id).filter(m => m.role === "user").length, 0);
  await composer.fill("");
  console.log("Quick-open location and non-sending mention passed for " + total + " tracked files");
});
