import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFlowServer, type FlowServerHandle } from "../server.js";
import { CodexReplyImages, ReplyImages } from "../sessions/chatImages.js";
import {
  checkWorkspaceMedia,
  matchesMedia,
  maxMediaBytes,
  serveSessionScratchMedia,
} from "./workspaceMedia.js";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const origin = "file://";
const bytes = Buffer.from("000000146674797069736f6d0000000169736f6d", "hex");

function makeBinaryFbx(): Buffer {
  return Buffer.concat([Buffer.from("Kaydara FBX Binary  \0", "latin1"), Buffer.from([0x1a, 0x00, 0xe8, 0x1c, 0x00, 0x00])]);
}

function makeGlb(): Buffer {
  const buf = Buffer.alloc(20);
  buf.write("glTF", 0, "latin1");
  buf.writeUInt32LE(2, 4);
  buf.writeUInt32LE(20, 8);
  return buf;
}

function makeBinaryStl(triangles: number): Buffer {
  const buf = Buffer.alloc(84 + triangles * 50);
  buf.write("binary stl header", 0, "latin1");
  buf.writeUInt32LE(triangles, 80);
  return buf;
}

function makeTga(width = 4, height = 4, imageType = 2, pixelDepth = 32): Buffer {
  const header = Buffer.alloc(18);
  header[1] = 0; // no color map
  header[2] = imageType;
  header.writeUInt16LE(width, 12);
  header.writeUInt16LE(height, 14);
  header[16] = pixelDepth;
  return Buffer.concat([header, Buffer.alloc(width * height * (pixelDepth / 8))]);
}

function makeIco(): Buffer {
  return Buffer.from([0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x10, 0x10, 0x00, 0x00, 0x01, 0x00, 0x20, 0x00]);
}

describe("workspace media", () => {
  let root: string, repo: string, server: FlowServerHandle, id: string;
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "flow-media-"));
    repo = join(root, "repo");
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

    // 3D models & companions
    writeFileSync(join(repo, "hero.fbx"), makeBinaryFbx());
    writeFileSync(join(repo, "ascii.fbx"), "; FBX 7.4.0 project file\nFBXHeaderExtension:  {\n}\n");
    writeFileSync(join(repo, "bad.fbx"), "not an fbx model");
    writeFileSync(join(repo, "scene.glb"), makeGlb());
    writeFileSync(join(repo, "bad.glb"), "XXXX000011112222");
    writeFileSync(join(repo, "scene.gltf"), JSON.stringify({ asset: { version: "2.0" }, scenes: [] }));
    writeFileSync(join(repo, "large.gltf"), `{"buffers":[{"uri":"${"a".repeat(5000)}.bin"}],"asset":{"version":"2.0"}}`);
    writeFileSync(join(repo, "bad.gltf"), JSON.stringify({ hello: "world" }));
    writeFileSync(join(repo, "mesh.obj"), "v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n");
    writeFileSync(join(repo, "bad.obj"), Buffer.from([0x76, 0x20, 0x00, 0x01]));
    writeFileSync(join(repo, "mesh.mtl"), "newmtl default\nKd 0.8 0.8 0.8\n");
    writeFileSync(join(repo, "scene.bin"), Buffer.from([0x01, 0x02, 0x03, 0x04]));
    writeFileSync(join(repo, "part-ascii.stl"), "solid cube\nendsolid cube\n");
    writeFileSync(join(repo, "part-bin.stl"), makeBinaryStl(2));
    writeFileSync(join(repo, "bad.stl"), makeBinaryStl(2).subarray(0, 100));
    writeFileSync(join(repo, "cloud.ply"), "ply\nformat ascii 1.0\nelement vertex 1\nend_header\n0 0 0\n");
    writeFileSync(join(repo, "bad.ply"), "not a ply file");

    // Game textures & ICO
    writeFileSync(join(repo, "diffuse.tga"), makeTga(8, 8, 2, 32));
    writeFileSync(join(repo, "bad.tga"), Buffer.alloc(18));
    writeFileSync(join(repo, "sky.hdr"), "#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 1 +X 1\n\x00\x00\x00\x00");
    writeFileSync(join(repo, "rgbe.hdr"), "#?RGBE\n\n-Y 1 +X 1\n\x00\x00\x00\x00");
    writeFileSync(join(repo, "bad.hdr"), "not a radiance file");
    writeFileSync(join(repo, "env.exr"), Buffer.from([0x76, 0x2f, 0x31, 0x01, 0x02, 0x00, 0x00, 0x00]));
    writeFileSync(join(repo, "bad.exr"), "not an exr file");
    writeFileSync(join(repo, "app.ico"), makeIco());
    writeFileSync(join(repo, "bad.ico"), "not an ico");

    // Documents & HTML
    writeFileSync(join(repo, "doc.pdf"), "%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n");
    writeFileSync(join(repo, "bad.pdf"), "<html>not pdf</html>");
    writeFileSync(join(repo, "report.html"), "<!doctype html><html><body><h1>OK</h1></body></html>");
    writeFileSync(join(repo, "bad.html"), Buffer.from([0x3c, 0x68, 0x00, 0x3e]));
    writeFileSync(join(repo, "huge.html"), "a".repeat(2 * 1024 * 1024 + 16));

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

  it("validates and serves 3D models, game textures, PDFs and sandboxed HTML", async () => {
    const validAssets: Array<[string, string]> = [
      ["hero.fbx", "model/vnd.autodesk.fbx"],
      ["ascii.fbx", "model/vnd.autodesk.fbx"],
      ["scene.glb", "model/gltf-binary"],
      ["scene.gltf", "model/gltf+json"],
      ["large.gltf", "model/gltf+json"],
      ["mesh.obj", "model/obj"],
      ["mesh.mtl", "model/mtl"],
      ["scene.bin", "application/octet-stream"],
      ["part-ascii.stl", "model/stl"],
      ["part-bin.stl", "model/stl"],
      ["cloud.ply", "model/ply"],
      ["diffuse.tga", "image/x-tga"],
      ["sky.hdr", "image/vnd.radiance"],
      ["rgbe.hdr", "image/vnd.radiance"],
      ["env.exr", "image/x-exr"],
      ["app.ico", "image/x-icon"],
      ["doc.pdf", "application/pdf"],
      ["report.html", "text/html; charset=utf-8"],
    ];

    for (const [assetPath, expectedMime] of validAssets) {
      const res = await read(assetPath);
      expect(res.status, assetPath).toBe(200);
      expect(res.headers.get("content-type"), assetPath).toBe(expectedMime);
      expect(res.headers.get("content-security-policy"), assetPath).toContain("sandbox");
      expect(res.headers.get("x-content-type-options"), assetPath).toBe("nosniff");
    }

    // Companion .bin is rejected for direct preview check, while served for 3D companions.
    await expect(checkWorkspaceMedia(repo, "scene.bin")).rejects.toThrow();
    await expect(checkWorkspaceMedia(repo, "hero.fbx")).resolves.toBeUndefined();

    // Forged or oversized assets are rejected.
    for (const badPath of [
      "bad.fbx", "bad.glb", "bad.gltf", "bad.obj", "bad.stl", "bad.ply",
      "bad.tga", "bad.hdr", "bad.exr", "bad.ico", "bad.pdf", "bad.html", "huge.html",
    ]) {
      expect((await read(badPath)).status, badPath).toBe(404);
    }
  });

  it("enforces per-format size limits", () => {
    expect(maxMediaBytes("model/vnd.autodesk.fbx")).toBe(128 * 1024 * 1024);
    expect(maxMediaBytes("model/gltf-binary")).toBe(128 * 1024 * 1024);
    expect(maxMediaBytes("application/octet-stream")).toBe(128 * 1024 * 1024);
    expect(maxMediaBytes("image/x-tga")).toBe(64 * 1024 * 1024);
    expect(maxMediaBytes("image/vnd.radiance")).toBe(64 * 1024 * 1024);
    expect(maxMediaBytes("image/x-exr")).toBe(64 * 1024 * 1024);
    expect(maxMediaBytes("image/x-icon")).toBe(64 * 1024 * 1024);
    expect(maxMediaBytes("application/pdf")).toBe(64 * 1024 * 1024);
    expect(maxMediaBytes("text/html")).toBe(2 * 1024 * 1024);
    expect(maxMediaBytes("image/png")).toBe(32 * 1024 * 1024);
    expect(matchesMedia("application/octet-stream", Buffer.from([1, 2, 3]), 3)).toBe(false);
    expect(matchesMedia("application/octet-stream", Buffer.from([1, 2, 3]), 3, { allowCompanion: true })).toBe(true);
  });

  it("streams FLOW_CHAT_SCRATCH_DIR assets safely via serveSessionScratchMedia", async () => {
    const scratch = join(root, "scratch");
    mkdirSync(join(scratch, "nested"), { recursive: true });
    writeFileSync(join(scratch, "visual.html"), "<!doctype html><div>Chart</div>");
    writeFileSync(join(scratch, "nested", "shot.png"), Buffer.from(png, "base64"));
    writeFileSync(join(scratch, "bad.png"), "<html>nope</html>");
    symlinkSync(join(root, "external"), join(scratch, "ext"), "junction");

    const scratchServer: Server = createServer(async (req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      try {
        await serveSessionScratchMedia(scratch, url.searchParams.get("path") ?? "", res);
      } catch {
        if (!res.headersSent) {
          res.writeHead(404);
          res.end();
        }
      }
    });
    await new Promise<void>(resolve => scratchServer.listen(0, "127.0.0.1", resolve));
    const port = (scratchServer.address() as AddressInfo).port;
    try {
      const htmlRes = await fetch(`http://127.0.0.1:${port}/?path=visual.html`);
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(htmlRes.headers.get("content-security-policy")).toContain("sandbox");
      expect(await htmlRes.text()).toContain("Chart");

      const pngRes = await fetch(`http://127.0.0.1:${port}/?path=nested/shot.png`, {
        headers: { range: "bytes=0-7" },
      });
      expect(pngRes.status).toBe(206);
      expect(pngRes.headers.get("content-type")).toBe("image/png");

      for (const bad of ["../external/outside.mp4", "ext/outside.mp4", "bad.png", "missing.html"]) {
        expect((await fetch(`http://127.0.0.1:${port}/?path=${encodeURIComponent(bad)}`)).status, bad).toBe(404);
      }
    } finally {
      await new Promise<void>(resolve => scratchServer.close(() => resolve()));
    }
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
    const home = join(root, "codex");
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
