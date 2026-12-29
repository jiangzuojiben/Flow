import { afterAll, describe, expect, it } from "vitest";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexReplyImages, ReplyImages } from "../sessions/chatImages.js";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

describe("agent reply images", () => {
  const root = mkdtempSync(join(tmpdir(), "flow-agent-images-"));
  afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 10 }));

  it("imports only workspace or current-thread Codex images, including saved_path from exec", async () => {
    const home = join(root, "codex"), repo = join(root, "repo");
    const generated = join(home, "generated_images");
    const external = join(root, "external");
    mkdirSync(repo);
    mkdirSync(external);
    symlinkSync(external, join(repo, "external"), "junction");
    writeFileSync(join(repo, "截图 A.png"), Buffer.from(png, "base64"));
    writeFileSync(join(repo, "bad.png"), "<!doctype html>");
    writeFileSync(join(repo, "wrong.jpg"), Buffer.from(png, "base64"));
    writeFileSync(join(repo, "large.png"), Buffer.alloc(6 * 1024 * 1024 + 1));
    const data = Buffer.from(png, "base64");
    const file = (thread: string) => join(generated, thread, "sample.png");
    for (const thread of ["current", "other"]) {
      mkdirSync(join(generated, thread), { recursive: true });
      writeFileSync(file(thread), data);
    }
    for (const savedPath of ["截图 A.png", join(repo, "截图 A.png"), file("current")]) {
      const output = new CodexReplyImages();
      output.generated({ saved_path: savedPath, status: "completed" });
      await output.collect(repo, "current", home);
      expect(output.items[0]?.base64).toBe(png);
    }
    const outside = join(root, "external", "outside.png");
    writeFileSync(outside, data);
    symlinkSync(join(root, "external"), join(generated, "linked"), "junction");
    linkSync(outside, join(repo, "hard.png"));
    for (const savedPath of [file("other"), outside, join(repo, "hard.png"), join(repo, "external", "outside.png"),
      join(generated, "linked", "outside.png"), "bad.png", "wrong.jpg", "large.png"]) {
      const output = new CodexReplyImages();
      output.generated({ savedPath, status: "completed" });
      await output.collect(repo, "linked", home);
      expect(output.items, savedPath).toHaveLength(0);
    }
  });
});

it("bounds and validates inline images, without retaining invalid or duplicate blocks", () => {
  const images = new ReplyImages();
  images.add("not an image", "image/png");
  images.add(png, "image/jpeg");
  images.add("data:image/svg+xml;base64," + png);
  images.add(png.repeat(100000));
  expect(images.items).toHaveLength(0);
  images.add(png);
  images.add("data:image/png;base64," + png);
  expect(images.items).toEqual([{ mime: "image/png", base64: png, name: "图片 1.png" }]);
});
