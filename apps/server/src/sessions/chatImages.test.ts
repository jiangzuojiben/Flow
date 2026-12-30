import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentCliHealth, ChatImage } from "@flow/shared";
import {
  imageValidationForProvider,
  MAX_SESSION_VISUAL_HTML_BYTES,
  MAX_STAGED_ATTACHMENT_BYTES,
  readSessionVisualHtml,
  sessionScratchDir,
  stageSessionAttachment,
  validateImages,
} from "./chatImages.js";

const TINY_PNG: ChatImage = {
  name: "pixel.png",
  mime: "image/png",
  base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a+QAAAAASUVORK5CYII=",
};

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "flow-chat-images-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  }
});

describe("imageValidationForProvider", () => {
  it("returns provider-specific dynamic limits", () => {
    expect(imageValidationForProvider("antigravity")).toEqual({
      maxCount: 10,
      maxSingleBytes: 10 * 1024 * 1024,
      maxTotalBytes: 24 * 1024 * 1024,
    });
    expect(imageValidationForProvider("codex")).toEqual({
      maxCount: 10,
      maxSingleBytes: 16 * 1024 * 1024,
      maxTotalBytes: 32 * 1024 * 1024,
    });
    expect(imageValidationForProvider("claude")).toEqual({
      maxCount: 8,
      maxSingleBytes: 5 * 1024 * 1024,
      maxTotalBytes: 20 * 1024 * 1024,
    });
  });

  it("disables inline images when agent reports supportsImageInput = false", () => {
    const noImageAgent = {
      providerId: "claude",
      supportsImageInput: false,
    } as AgentCliHealth;
    const opts = imageValidationForProvider("claude", noImageAgent);
    expect(opts).toEqual({ maxCount: 0, maxSingleBytes: 0, maxTotalBytes: 0 });
    expect(() => validateImages([TINY_PNG], 0, opts)).toThrow(/不支持内联图片/);
    expect(() => validateImages([], 0, opts)).not.toThrow();
  });

  it("validates per-provider count limits dynamically", () => {
    const claudeOpts = imageValidationForProvider("claude");
    expect(() => validateImages(Array(8).fill(TINY_PNG), 0, claudeOpts)).not.toThrow();
    expect(() => validateImages(Array(9).fill(TINY_PNG), 0, claudeOpts)).toThrow(/最多支持 8 张/);

    const agyOpts = imageValidationForProvider("antigravity");
    expect(() => validateImages(Array(10).fill(TINY_PNG), 0, agyOpts)).not.toThrow();
    expect(() => validateImages(Array(11).fill(TINY_PNG), 0, agyOpts)).toThrow(/最多支持 10 张/);
  });
});

describe("sessionScratchDir", () => {
  it("resolves controlled scratch directories for sessions and draft scopes", () => {
    const dataDir = createTempDir();
    expect(sessionScratchDir(dataDir, "sess-123")).toBe(join(dataDir, "sessions", "sess-123", "scratch"));
    expect(sessionScratchDir(dataDir, "draft:abc-456")).toBe(join(dataDir, "sessions", "draft-abc-456", "scratch"));
  });

  it("rejects traversal and unsafe session identifiers", () => {
    const dataDir = createTempDir();
    for (const bad of ["", ".", "..", "../escape", "a/b", "a\\b", "sess..1", "C:\\evil", "bad:id"]) {
      expect(() => sessionScratchDir(dataDir, bad)).toThrow(/无效的会话标识/);
    }
  });
});

describe("stageSessionAttachment", () => {
  it("writes sanitized attachment inside scratch/attachments with safe naming", async () => {
    const dataDir = createTempDir();
    const payload = Buffer.from("solid mesh\nendsolid mesh\n", "utf8");
    const record = await stageSessionAttachment(
      dataDir,
      "draft:scope-1",
      "../../evil/..hero:mesh?.fbx",
      payload.toString("base64"),
    );

    expect(record.name).toBe("hero_mesh_.fbx");
    expect(record.relativePath).toMatch(/^attachments\/[0-9a-f]{8}-hero_mesh_\.fbx$/);
    expect(record.mime).toBe("model/vnd.autodesk.fbx");
    expect(record.sizeBytes).toBe(payload.length);
    expect(existsSync(record.path)).toBe(true);
    expect(readFileSync(record.path)).toEqual(payload);
  });

  it("guards against Windows reserved device filenames", async () => {
    const dataDir = createTempDir();
    const record = await stageSessionAttachment(
      dataDir,
      "sess-reserved",
      "CON.txt",
      Buffer.from("hello", "utf8").toString("base64"),
    );
    expect(record.name).toBe("_CON.txt");
    expect(readFileSync(record.path, "utf8")).toBe("hello");
  });

  it("rejects invalid base64 and files over 32 MB", async () => {
    const dataDir = createTempDir();
    await expect(
      stageSessionAttachment(dataDir, "sess-1", "bad.bin", "not valid base64!!!"),
    ).rejects.toThrow(/Base64/);

    const oversizedBase64 = "A".repeat(Math.ceil(((MAX_STAGED_ATTACHMENT_BYTES + 1024) * 4) / 3));
    await expect(
      stageSessionAttachment(dataDir, "sess-1", "huge.bin", oversizedBase64),
    ).rejects.toThrow(/32 MB/);
  });
});

describe("readSessionVisualHtml", () => {
  it("reads single-level html and htm files inside session scratch directory", async () => {
    const dataDir = createTempDir();
    const scratch = sessionScratchDir(dataDir, "sess-vis");
    mkdirSync(scratch, { recursive: true });
    writeFileSync(join(scratch, "report.html"), "<h1>Chart</h1>", "utf8");
    writeFileSync(join(scratch, "preview.HTM"), "<div>OK</div>", "utf8");

    const htmlArtifact = await readSessionVisualHtml(dataDir, "sess-vis", "report.html");
    expect(htmlArtifact.file).toBe("report.html");
    expect(htmlArtifact.html).toBe("<h1>Chart</h1>");
    expect(htmlArtifact.sizeBytes).toBe(Buffer.byteLength("<h1>Chart</h1>", "utf8"));
    expect(htmlArtifact.updatedAt).toBeTruthy();

    const htmArtifact = await readSessionVisualHtml(dataDir, "sess-vis", "preview.HTM");
    expect(htmArtifact.html).toBe("<div>OK</div>");
  });

  it("rejects traversal, nested paths, non-html files, oversized files, and NUL bytes", async () => {
    const dataDir = createTempDir();
    const scratch = sessionScratchDir(dataDir, "sess-sec");
    mkdirSync(join(scratch, "nested"), { recursive: true });
    writeFileSync(join(scratch, "nested", "a.html"), "<p>nested</p>", "utf8");
    writeFileSync(join(scratch, "script.js"), "alert(1)", "utf8");
    writeFileSync(join(scratch, "huge.html"), "a".repeat(MAX_SESSION_VISUAL_HTML_BYTES + 1), "utf8");
    writeFileSync(join(scratch, "nul.html"), Buffer.from([60, 112, 62, 0, 60, 47, 112, 62]));

    await expect(readSessionVisualHtml(dataDir, "sess-sec", "../escape.html")).rejects.toThrow();
    await expect(readSessionVisualHtml(dataDir, "sess-sec", "nested/a.html")).rejects.toThrow();
    await expect(readSessionVisualHtml(dataDir, "sess-sec", "script.js")).rejects.toThrow();
    await expect(readSessionVisualHtml(dataDir, "sess-sec", "huge.html")).rejects.toThrow(/512 KB/);
    await expect(readSessionVisualHtml(dataDir, "sess-sec", "nul.html")).rejects.toThrow(/无效字符/);
  });

  it("rejects symlinks when filesystem permits symlink creation", async () => {
    const dataDir = createTempDir();
    const scratch = sessionScratchDir(dataDir, "sess-link");
    mkdirSync(scratch, { recursive: true });
    const outside = join(dataDir, "outside.html");
    writeFileSync(outside, "<p>secret</p>", "utf8");
    const linkPath = join(scratch, "evil.html");
    let created = false;
    try {
      symlinkSync(outside, linkPath);
      created = true;
    } catch {
      // Windows without Developer Mode / admin privileges cannot create symlinks in tests
    }
    if (created) {
      await expect(readSessionVisualHtml(dataDir, "sess-link", "evil.html")).rejects.toThrow();
    }
  });
});
