import { describe, expect, it } from "vitest";
import {
  FLOW_ASSET_PREFIX,
  inlineHtmlMedia,
  resolveCompanionMediaUrl,
  resolveMedia,
  sessionScratchMedia,
  workspaceMedia,
} from "./media";
import { buildSandboxedHtmlDoc } from "./viewers/htmlDoc";

const SERVER = "http://127.0.0.1:4317";
const WT = { id: "wt-1", path: "D:\\Dev\\GameProject" };

describe("workbench media resolution", () => {
  it("builds workspaceMedia items across all supported media kinds and excludes companions", () => {
    const cases: Array<[string, string, string]> = [
      ["ui/icon.ico", "image", "ico"],
      ["textures/albedo.tga", "texture", "tga"],
      ["env/sky.hdr", "texture", "hdr"],
      ["env/light.exr", "texture", "exr"],
      ["models/hero.fbx", "model3d", "fbx"],
      ["models/prop.obj", "model3d", "obj"],
      ["models/scene.glb", "model3d", "glb"],
      ["models/scene.gltf", "model3d", "gltf"],
      ["models/part.stl", "model3d", "stl"],
      ["models/scan.ply", "model3d", "ply"],
      ["reports/perf.html", "html", "html"],
      ["reports/perf.htm", "html", "htm"],
      ["docs/spec.pdf", "pdf", "pdf"],
      ["clips/demo.mp4", "video", "mp4"],
      ["sfx/hit.wav", "audio", "wav"],
    ];

    for (const [path, kind, ext] of cases) {
      const item = workspaceMedia(SERVER, WT.id, path);
      expect(item, path).toMatchObject({
        kind,
        ext,
        workspace: true,
        workspacePath: path,
        worktreeId: WT.id,
        name: path.split("/").at(-1),
      });
      expect(item?.src).toBe(`${SERVER}/api/media?${new URLSearchParams({ worktreeId: WT.id, path })}`);
    }

    // Companion-only files, non-media files and unsafe paths are excluded.
    for (const rejected of ["models/prop.mtl", "models/scene.bin", "src/main.ts", "../outside.glb", ".git/a.png", "C:/a.png"]) {
      expect(workspaceMedia(SERVER, WT.id, rejected), rejected).toBeUndefined();
    }
  });

  it("builds sessionScratchMedia items safely with optional custom title", () => {
    const html = sessionScratchMedia(SERVER, "sess-42", "charts/fps.html", "帧率对比");
    expect(html).toEqual({
      kind: "html",
      name: "帧率对比",
      ext: "html",
      workspace: true,
      workspacePath: "charts/fps.html",
      sessionId: "sess-42",
      src: `${SERVER}/api/media?${new URLSearchParams({ sessionId: "sess-42", path: "charts/fps.html" })}`,
    });

    const shot = sessionScratchMedia(SERVER, "sess-42", "shot.png");
    expect(shot?.name).toBe("shot.png");
    expect(shot?.kind).toBe("image");

    for (const bad of ["../escape.html", "/abs.html", "C:\\win.png", ".git/x.png", "notes.txt", "data.bin"]) {
      expect(sessionScratchMedia(SERVER, "sess-42", bad), bad).toBeUndefined();
    }
  });

  it("creates inlineHtmlMedia items", () => {
    const item = inlineHtmlMedia("<h1>Hello</h1>", "可视化卡片");
    expect(item).toEqual({
      kind: "html",
      src: "",
      name: "可视化卡片",
      ext: "html",
      inlineHtml: "<h1>Hello</h1>",
    });
  });

  it("resolves local workspace links, remote media and data URLs with security boundaries", () => {
    const fbx = resolveMedia("../models/hero.fbx", SERVER, WT, "docs/README.md");
    expect(fbx).toMatchObject({ kind: "model3d", ext: "fbx", workspacePath: "models/hero.fbx", worktreeId: WT.id });

    const htmlLocal = resolveMedia("reports/chart.html", SERVER, WT);
    expect(htmlLocal).toMatchObject({ kind: "html", ext: "html", workspacePath: "reports/chart.html" });

    const tgaLocal = resolveMedia("D:\\Dev\\GameProject\\tex\\normal.tga", SERVER, WT);
    expect(tgaLocal).toMatchObject({ kind: "texture", ext: "tga", workspacePath: "tex/normal.tga" });

    // External web .html links stay normal links rather than becoming media cards.
    expect(resolveMedia("https://example.com/guide/index.html", SERVER, WT)).toBeUndefined();

    // External 3D/texture/PDF/image URLs carry remoteHost for opt-in click-to-load.
    expect(resolveMedia("https://cdn.example.com/assets/knight.glb", SERVER, WT)).toMatchObject({
      kind: "model3d",
      ext: "glb",
      remoteHost: "cdn.example.com",
    });
    expect(resolveMedia("https://cdn.example.com/tex/sky.hdr", SERVER, WT)).toMatchObject({
      kind: "texture",
      ext: "hdr",
      remoteHost: "cdn.example.com",
    });
    expect(resolveMedia("https://cdn.example.com/manual.pdf", SERVER, WT)).toMatchObject({
      kind: "pdf",
      ext: "pdf",
      remoteHost: "cdn.example.com",
    });

    // Reject same-origin server URLs, credentialed URLs and unsafe data URLs.
    expect(resolveMedia(`${SERVER}/api/media?worktreeId=wt-1&path=a.png`, SERVER, WT)).toBeUndefined();
    expect(resolveMedia("https://user:pass@example.com/a.png", SERVER, WT)).toBeUndefined();
    expect(resolveMedia("data:text/html;base64,PGgxPkFOPC9oMT4=", SERVER, WT)).toBeUndefined();
    expect(resolveMedia("data:image/png;base64,AAAA", SERVER, WT)).toMatchObject({ kind: "image", ext: "png" });
  });

  it("rewrites 3D companion URLs into /api/media and blocks external hosts or traversal", () => {
    const model = workspaceMedia(SERVER, WT.id, "assets/characters/hero.gltf")!;

    // Relative textures, .bin and .mtl are mapped to /api/media.
    expect(resolveCompanionMediaUrl(model, `${FLOW_ASSET_PREFIX}hero.bin`)).toBe(
      `${SERVER}/api/media?${new URLSearchParams({ worktreeId: WT.id, path: "assets/characters/hero.bin" })}`,
    );
    expect(resolveCompanionMediaUrl(model, `${FLOW_ASSET_PREFIX}../textures/diffuse.tga`)).toBe(
      `${SERVER}/api/media?${new URLSearchParams({ worktreeId: WT.id, path: "assets/textures/diffuse.tga" })}`,
    );
    expect(resolveCompanionMediaUrl(model, `${FLOW_ASSET_PREFIX}hero.mtl`)).toBe(
      `${SERVER}/api/media?${new URLSearchParams({ worktreeId: WT.id, path: "assets/characters/hero.mtl" })}`,
    );
    // Hardcoded artist export path falls back to basename in the model's directory.
    expect(resolveCompanionMediaUrl(model, `${FLOW_ASSET_PREFIX}C:\\Users\\Artist\\Desktop\\albedo.png`)).toBe(
      `${SERVER}/api/media?${new URLSearchParams({ worktreeId: WT.id, path: "assets/characters/albedo.png" })}`,
    );

    // Embedded data/blob URLs pass through unchanged.
    expect(resolveCompanionMediaUrl(model, "blob:http://127.0.0.1:5173/abc")).toBe("blob:http://127.0.0.1:5173/abc");
    expect(resolveCompanionMediaUrl(model, "data:image/png;base64,AAAA")).toBe("data:image/png;base64,AAAA");

    // External URLs, traversal and non-media files are blocked.
    for (const blocked of [
      "https://evil.example/tracker.png",
      `${FLOW_ASSET_PREFIX}https://evil.example/tracker.png`,
      "//evil.example/a.png",
      `${FLOW_ASSET_PREFIX}../../../outside/secret.png`,
      `${FLOW_ASSET_PREFIX}../../.git/config.png`,
      `${FLOW_ASSET_PREFIX}../package.json`,
      "javascript:alert(1)",
    ]) {
      expect(resolveCompanionMediaUrl(model, blocked), blocked).toBe("");
    }

    // Session scratch models rewrite companions to sessionId.
    const scratchModel = sessionScratchMedia(SERVER, "sess-9", "preview/mesh.obj")!;
    expect(resolveCompanionMediaUrl(scratchModel, `${FLOW_ASSET_PREFIX}mesh.mtl`)).toBe(
      `${SERVER}/api/media?${new URLSearchParams({ sessionId: "sess-9", path: "preview/mesh.mtl" })}`,
    );
  });

  it("injects theme variables and resize bridge safely into sandboxed HTML documents", () => {
    const fullDoc = buildSandboxedHtmlDoc("<!doctype html><html><head><title>T</title></head><body>Hi</body></html>", "dark", "frame-1");
    expect(fullDoc).toContain("color-scheme:dark");
    expect(fullDoc).toContain("--flow-bg:#151515");
    expect(fullDoc).toContain("flow-visual-resize");
    expect(fullDoc).toContain("flow-visual-theme");

    const fragment = buildSandboxedHtmlDoc("<div id='app'>Chart</div>", "light", "frame-$&-2");
    expect(fragment).toContain("<!doctype html>");
    expect(fragment).toContain("color-scheme:light");
    expect(fragment).toContain("--flow-bg:#ffffff");
    expect(fragment).toContain("<div id='app'>Chart</div>");
    expect(fragment).toContain('var id="frame-$&-2"');
  });
});
