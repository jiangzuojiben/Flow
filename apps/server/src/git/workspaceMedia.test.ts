import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFlowServer, type FlowServerHandle } from "../server.js";
import { CodexReplyImages, ReplyImages } from "../sessions/chatImages.js";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const origin = "file://";
const bytes = Buffer.from("000000146674797069736f6d0000000169736f6d", "hex");

describe("workspace media", () => {
  let root: string, server: FlowServerHandle, id: string;
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "flow-media-"));
    const repo = join(root, "repo");
    const external = join(root, "external");
    mkdirSync(repo);
    mkdirSync(external);
    writeFileSync(join(repo, "截图 A.png"), Buffer.from(png, "base64"));
    writeFileSync(join(repo, "demo.mp4"), bytes);
    writeFileSync(join(repo, "bad.png"), "<!doctype html>");
    writeFileSync(join(repo, "secret.txt"), bytes);
    writeFileSync(join(repo, "vector.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    writeFileSync(join(external, "outside.mp4"), bytes);
    linkSync(join(external, "outside.mp4"), join(repo, "hard.mp4"));
    symlinkSync(external, join(repo, "external"), "junction");
    server = await createFlowServer({ port: 0, dataDir: join(root, "data") });
    id = (await server.executeCommand({ type: "project.import", repoPath: repo })).mainWorktree.id;
  }, 30000);
  afterAll(async () => {
    await server?.close();
    if (root) rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  });
  const read = (path: string, headers: Record<string, string> = { origin }, worktreeId = id, mode: "cors" | "no-cors" = "cors") =>
    fetch("http://127.0.0.1:" + server.port + "/api/media?" + new URLSearchParams({ path, worktreeId }), { headers, mode });

  it("preflights editor and media paths without returning content or following links", async () => {
    const check = (path: string) => server.executeCommand({ type: "files.checkOpen", worktreeId: id, path });
    for (const path of ["截图 A.png", "demo.mp4", "vector.svg"]) {
      await expect(check(path)).resolves.toEqual({ readable: true });
    }
    for (const path of ["missing.png", "bad.png", "secret.txt", "external/outside.mp4", "../external/outside.mp4", "hard.mp4"]) {
      await expect(check(path)).rejects.toThrow();
    }
  });

  it("returns a typed image and prevents document execution or stale caching", async () => {
    const response = await read("截图 A.png");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("access-control-allow-origin")).toBe(origin);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(Buffer.from(await response.arrayBuffer()).toString("base64")).toBe(png);
    const svg = await read("vector.svg");
    expect(svg.headers.get("content-security-policy")).toContain("sandbox");
    expect(svg.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("serves open, closed and suffix byte ranges for video seeking", async () => {
    for (const [range, start, end] of [["bytes=1-5", 1, 5], ["bytes=8-", 8, 19], ["bytes=-3", 17, 19], ["bytes=9-35", 9, 19]] as const) {
      const response = await read("demo.mp4", { origin, range });
      expect(response.status).toBe(206);
      expect(response.headers.get("content-range")).toBe("bytes " + start + "-" + end + "/20");
      expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes.subarray(start, end + 1));
    }
    for (const range of ["bytes=9-3", "bytes=99-", "bytes=1-2,4-6", "bytes=-0", "bytes=-"])
      expect((await read("demo.mp4", { origin, range })).status).toBe(416);
  });

  it("recognizes Electron media requests without allowing third-party embeds", async () => {
    const chromium = { "sec-fetch-dest": "video", range: "bytes=0-" };
    const playback = await read("demo.mp4", chromium);
    expect(playback.status).toBe(206);
    expect(Buffer.from(await playback.arrayBuffer())).toEqual(bytes);
    expect((await read("demo.mp4", chromium, id, "no-cors")).status).toBe(403);
    expect((await read("demo.mp4", { ...chromium, "sec-fetch-dest": "document" })).status).toBe(403);
    expect((await read("demo.mp4", { ...chromium, origin: "null" })).status).toBe(403);
    expect((await read("demo.mp4", { ...chromium, origin: "https://example.com" })).status).toBe(403);
  });

  it("rejects outside reads, hard links, forged types, navigation and foreign origins", async () => {
    for (const path of ["../external/outside.mp4", "external/outside.mp4", "hard.mp4", "bad.png", "secret.txt", ".git/key.png", "demo.mp4:stream"]) {
      expect((await read(path)).status, path).toBe(404);
    }
    expect((await read("demo.mp4", {})).status).toBe(403);
    expect((await read("demo.mp4", { origin: "https://example.com" })).status).toBe(403);
    expect((await read("demo.mp4", { origin }, "unknown")).status).toBe(404);
  });

  it("imports only workspace or current-thread Codex images, including saved_path from exec", async () => {
    const home = join(root, "codex"), repo = join(root, "repo");
    const generated = join(home, "generated_images");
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
      join(generated, "linked", "outside.png"), "bad.png"]) {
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
